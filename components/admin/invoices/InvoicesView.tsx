"use client";

/**
 * Invoices (Modules 2–6) — the invoice history registry plus the
 * 10-step billing wizard, detail/payment/void dialogs, PDF preview and
 * WhatsApp sharing.
 *
 * Data flow: the history table is fully server-driven (search on
 * invoice number + patient name, status/doctor/date filters, sort,
 * pagination). Every mutation bubbles an `onChanged` that refetches the
 * current page, and the detail dialog re-reads the invoice from the
 * server after each write — no client-cached financials are ever
 * trusted. Historical invoices keep their original numbers and totals.
 */

import {
  FileText,
  MessageCircle,
  Pencil,
  Plus,
  Receipt,
  RefreshCw,
  Search,
  Wallet,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { FieldLabel, Input, Select } from "@/components/ui/field";
import {
  ApiClientError,
  fetchInvoiceDoctors,
  fetchInvoiceHistory,
  type AdminInvoiceHistoryParams,
  type AdminInvoiceHistoryRow,
  type InvoiceDoctorOption,
  type InvoiceStatusKey,
} from "@/lib/client/admin";
import { cn } from "@/lib/utils";

import { InvoiceDetailDialog } from "./InvoiceDetailDialog";
import { InvoiceWizard } from "./InvoiceWizard";

type InvoicesViewProps = {
  /** Server-derived role flag; the API re-checks every request. */
  role: "ADMIN" | "STAFF";
};

type DataState =
  | { fetchKey: string; status: "loading" }
  | { fetchKey: string; status: "error"; message: string }
  | {
      fetchKey: string;
      status: "ready";
      rows: AdminInvoiceHistoryRow[];
      pagination: { page: number; pageSize: number; total: number; totalPages: number };
    };

type Filters = {
  q: string;
  status: "" | InvoiceStatusKey;
  doctorId: string;
  from: string;
  to: string;
};

const EMPTY_FILTERS: Filters = { q: "", status: "", doctorId: "", from: "", to: "" };
const PAGE_SIZE = 20;

const STATUS_LABELS: Record<InvoiceStatusKey, string> = {
  DRAFT: "Draft",
  UNPAID: "Unpaid",
  PARTIALLY_PAID: "Partially paid",
  PAID: "Paid",
  VOID: "Void",
};

const STATUS_CLASSES: Record<InvoiceStatusKey, string> = {
  DRAFT: "border-slate-200 bg-slate-50 text-slate-600",
  UNPAID: "border-amber-200 bg-amber-50 text-amber-700",
  PARTIALLY_PAID: "border-primary/25 bg-mint text-primary-deep",
  PAID: "border-emerald-200 bg-emerald-50 text-emerald-700",
  VOID: "border-line bg-line-soft text-muted",
};

type SortKey = NonNullable<AdminInvoiceHistoryParams["sort"]>;

/** Integer paise → `₹1,234.56` (Indian digit grouping). */
function formatPaise(paise: number): string {
  return `₹${(paise / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
}

export function InvoicesView({ role }: InvoicesViewProps) {
  const [reloadToken, setReloadToken] = useState(0);
  const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS);
  const [qInput, setQInput] = useState("");
  const [page, setPage] = useState(1);
  const [sort, setSort] = useState<SortKey>("invoiceDate");
  const [dir, setDir] = useState<"asc" | "desc">("desc");
  const [data, setData] = useState<DataState | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [dialog, setDialog] = useState<
    | null
    | { kind: "wizard"; draftId?: string }
    | { kind: "detail"; invoiceId: string; focusPayment?: boolean }
  >(null);
  const [doctors, setDoctors] = useState<InvoiceDoctorOption[]>([]);

  const refetch = useCallback(() => setReloadToken((token) => token + 1), []);

  // Debounced search box → filters.q.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setFilters((previous) => (previous.q === qInput ? previous : { ...previous, q: qInput }));
      setPage(1);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [qInput]);

  // Doctor options for the filter row (never blocks the table).
  useEffect(() => {
    const controller = new AbortController();
    fetchInvoiceDoctors(controller.signal)
      .then(setDoctors)
      .catch(() => setDoctors([]));
    return () => controller.abort();
  }, []);

  // One query key for the list (pattern: DentalRecordsView).
  const fetchKey = useMemo(
    () => JSON.stringify({ filters, page, sort, dir, reloadToken }),
    [filters, page, sort, dir, reloadToken],
  );

  // Server-driven history fetch — setState only in async callbacks.
  useEffect(() => {
    const controller = new AbortController();
    fetchInvoiceHistory(
      {
        page,
        pageSize: PAGE_SIZE,
        ...(filters.q ? { q: filters.q } : {}),
        ...(filters.status ? { status: filters.status } : {}),
        ...(filters.doctorId ? { doctorId: filters.doctorId } : {}),
        ...(filters.from ? { from: filters.from } : {}),
        ...(filters.to ? { to: filters.to } : {}),
        sort,
        dir,
      },
      controller.signal,
    )
      .then((result) => {
        if (controller.signal.aborted) return;
        setData({ fetchKey, status: "ready", rows: result.invoices, pagination: result.pagination });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        if (error instanceof DOMException && error.name === "AbortError") return;
        setData({
          fetchKey,
          status: "error",
          message:
            error instanceof ApiClientError
              ? error.message
              : "Could not load invoices. Please try again.",
        });
      });
    return () => controller.abort();
  }, [fetchKey, filters, page, sort, dir, reloadToken]);

  // Derived loading: any result tagged with a different key is stale.
  const current = data && data.fetchKey === fetchKey ? data : null;
  const isLoading = !current || current.status === "loading";
  const pagination = current && current.status === "ready" ? current.pagination : null;

  function toggleSort(key: SortKey) {
    if (sort === key) {
      setDir((previous) => (previous === "asc" ? "desc" : "asc"));
    } else {
      setSort(key);
      setDir(key === "invoiceDate" || key === "totalPaise" ? "desc" : "asc");
    }
    setPage(1);
  }

  function clearFilters() {
    setFilters(EMPTY_FILTERS);
    setQInput("");
    setPage(1);
  }

  const hasFilters =
    filters.q !== "" ||
    filters.status !== "" ||
    filters.doctorId !== "" ||
    filters.from !== "" ||
    filters.to !== "";

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="flex items-center gap-2 text-2xl font-bold text-ink">
            <Receipt aria-hidden="true" className="size-6 text-primary" />
            Invoices
          </h1>
          <p className="mt-1 text-sm text-muted">
            Billing history, the 10-step lab + dentist wizard, payments, PDF and WhatsApp
            sharing. Historical invoices keep their original numbers and totals.
          </p>
        </div>
        {role === "ADMIN" ? (
          <Button
            type="button"
            size="sm"
            onClick={() => setDialog({ kind: "wizard" })}
            aria-busy={false}
          >
            <Plus aria-hidden="true" className="size-4" />
            New invoice
          </Button>
        ) : null}
      </div>

      {notice ? (
        <div
          role="status"
          className="flex items-start justify-between gap-3 rounded-xl border border-primary/25 bg-mint px-4 py-3 text-sm text-primary-deep"
        >
          <span>{notice}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            aria-label="Dismiss notice"
            className="shrink-0 text-primary-deep/70 hover:text-primary-deep"
          >
            <X aria-hidden="true" className="size-4" />
          </button>
        </div>
      ) : null}

      {/* Filters */}
      <div className="rounded-2xl border border-line bg-card p-4 shadow-soft">
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-[1fr_11rem_13rem_10rem_10rem_auto]">
          <div>
            <FieldLabel htmlFor="inv-search">Search</FieldLabel>
            <div className="relative">
              <Search
                aria-hidden="true"
                className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted"
              />
              <Input
                id="inv-search"
                value={qInput}
                onChange={(event) => setQInput(event.target.value)}
                placeholder="Invoice no. or patient name…"
                autoComplete="off"
                className="pl-9"
              />
            </div>
          </div>
          <div>
            <FieldLabel htmlFor="inv-status">Status</FieldLabel>
            <Select
              id="inv-status"
              value={filters.status}
              onChange={(event) => {
                setFilters((previous) => ({
                  ...previous,
                  status: event.target.value as Filters["status"],
                }));
                setPage(1);
              }}
            >
              <option value="">All statuses</option>
              <option value="DRAFT">Draft</option>
              <option value="UNPAID">Unpaid</option>
              <option value="PARTIALLY_PAID">Partially paid</option>
              <option value="PAID">Paid</option>
              <option value="VOID">Void</option>
            </Select>
          </div>
          <div>
            <FieldLabel htmlFor="inv-doctor">Doctor</FieldLabel>
            <Select
              id="inv-doctor"
              value={filters.doctorId}
              onChange={(event) => {
                setFilters((previous) => ({ ...previous, doctorId: event.target.value }));
                setPage(1);
              }}
            >
              <option value="">All doctors</option>
              {doctors.map((doctor) => (
                <option key={doctor.id} value={doctor.id}>
                  {doctor.name}
                </option>
              ))}
            </Select>
          </div>
          <div>
            <FieldLabel htmlFor="inv-from">From date</FieldLabel>
            <Input
              id="inv-from"
              type="date"
              value={filters.from}
              onChange={(event) => {
                setFilters((previous) => ({ ...previous, from: event.target.value }));
                setPage(1);
              }}
            />
          </div>
          <div>
            <FieldLabel htmlFor="inv-to">To date</FieldLabel>
            <Input
              id="inv-to"
              type="date"
              value={filters.to}
              onChange={(event) => {
                setFilters((previous) => ({ ...previous, to: event.target.value }));
                setPage(1);
              }}
            />
          </div>
          <div className="flex items-end">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={clearFilters}
              disabled={!hasFilters}
              className="w-full md:w-auto"
            >
              Clear
            </Button>
          </div>
        </div>
      </div>

      {/* Table */}
      <div className="overflow-hidden rounded-2xl border border-line bg-card shadow-soft">
        {isLoading ? (
          <div aria-busy="true" className="space-y-2 p-4">
            {Array.from({ length: 6 }).map((_, index) => (
              <div key={index} className="h-11 animate-pulse rounded-lg bg-line-soft" />
            ))}
          </div>
        ) : current.status === "error" ? (
          <div role="alert" className="flex flex-col items-center gap-3 px-4 py-12 text-center">
            <RefreshCw aria-hidden="true" className="size-7 text-muted" />
            <p className="text-sm text-muted">{current.message}</p>
            <Button type="button" variant="outline" size="sm" onClick={refetch}>
              <RefreshCw aria-hidden="true" className="size-4" />
              Retry
            </Button>
          </div>
        ) : current.rows.length === 0 ? (
          <div className="px-4 py-12 text-center">
            <Receipt aria-hidden="true" className="mx-auto size-8 text-muted" />
            <p className="mt-3 text-sm text-muted">
              {hasFilters
                ? "No invoices match these filters."
                : "No invoices yet — create the first one with the lab + dentist wizard."}
            </p>
            {hasFilters ? (
              <div className="mt-3">
                <Button type="button" variant="outline" size="sm" onClick={clearFilters}>
                  Clear filters
                </Button>
              </div>
            ) : null}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[72rem] text-left text-sm">
              <thead>
                <tr className="border-b border-line bg-primary text-white">
                  <SortTh label="Invoice No." active={sort === "invoiceNumber"} dir={dir} onClick={() => toggleSort("invoiceNumber")} />
                  <SortTh label="Patient" active={sort === "patientName"} dir={dir} onClick={() => toggleSort("patientName")} />
                  <SortTh label="Date" active={sort === "invoiceDate"} dir={dir} onClick={() => toggleSort("invoiceDate")} />
                  <th className="px-3 py-2.5 font-semibold">Doctor</th>
                  <th className="px-3 py-2.5 text-right font-semibold">Subtotal</th>
                  <SortTh label="Grand Total" align="right" active={sort === "totalPaise"} dir={dir} onClick={() => toggleSort("totalPaise")} />
                  <th className="px-3 py-2.5 text-right font-semibold">Paid</th>
                  <th className="px-3 py-2.5 text-right font-semibold">Balance</th>
                  <th className="px-3 py-2.5 font-semibold">Status</th>
                  <th className="px-3 py-2.5 text-right font-semibold">Actions</th>
                </tr>
              </thead>
              <tbody>
                {current.rows.map((row) => (
                  <tr key={row.id} className="border-b border-line-soft transition-colors hover:bg-mint/30">
                    <td className="px-3 py-2.5 font-mono text-xs font-semibold text-ink">
                      {row.invoiceNumber || "—"}
                    </td>
                    <td className="max-w-[14rem] truncate px-3 py-2.5 text-ink" title={row.patientName}>
                      {row.patientName}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2.5 text-muted tabular-nums">
                      {row.invoiceDate}
                    </td>
                    <td className="max-w-[12rem] truncate px-3 py-2.5 text-muted">
                      {row.doctorName ?? "—"}
                    </td>
                    <td className="px-3 py-2.5 text-right tabular-nums text-muted">
                      {formatPaise(row.subtotalPaise)}
                    </td>
                    <td className="px-3 py-2.5 text-right font-semibold tabular-nums text-ink">
                      {formatPaise(row.totalPaise)}
                    </td>
                    <td className="px-3 py-2.5 text-right tabular-nums text-muted">
                      {formatPaise(row.paidPaise)}
                    </td>
                    <td
                      className={cn(
                        "px-3 py-2.5 text-right tabular-nums",
                        row.balancePaise > 0 ? "font-semibold text-ink" : "text-muted",
                      )}
                    >
                      {formatPaise(row.balancePaise)}
                    </td>
                    <td className="px-3 py-2.5">
                      <span
                        className={cn(
                          "inline-flex whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[11px] font-semibold",
                          STATUS_CLASSES[row.status],
                        )}
                      >
                        {STATUS_LABELS[row.status]}
                      </span>
                    </td>
                    <td className="px-3 py-2.5">
                      <div className="flex items-center justify-end gap-1.5">
                        <button
                          type="button"
                          onClick={() => setDialog({ kind: "detail", invoiceId: row.id })}
                          aria-label={`View invoice ${row.invoiceNumber}`}
                          title="View"
                          className="flex size-8 items-center justify-center rounded-lg border border-line bg-white text-ink transition-colors hover:bg-mint"
                        >
                          <Receipt aria-hidden="true" className="size-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setDialog({ kind: "detail", invoiceId: row.id, focusPayment: true })
                          }
                          aria-label={`Record payment for ${row.invoiceNumber}`}
                          title="Record payment"
                          disabled={row.status === "DRAFT" || row.status === "VOID" || row.balancePaise <= 0}
                          className="flex size-8 items-center justify-center rounded-lg border border-line bg-white text-ink transition-colors hover:bg-mint disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          <Wallet aria-hidden="true" className="size-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => setDialog({ kind: "detail", invoiceId: row.id })}
                          aria-label={`Open PDF for ${row.invoiceNumber}`}
                          title="PDF"
                          className="flex size-8 items-center justify-center rounded-lg border border-line bg-white text-ink transition-colors hover:bg-mint"
                        >
                          <FileText aria-hidden="true" className="size-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => setDialog({ kind: "detail", invoiceId: row.id })}
                          aria-label={`Share invoice ${row.invoiceNumber} on WhatsApp`}
                          title="WhatsApp"
                          disabled={row.status === "DRAFT" || row.status === "VOID"}
                          className="flex size-8 items-center justify-center rounded-lg border border-line bg-white text-ink transition-colors hover:bg-mint disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          <MessageCircle aria-hidden="true" className="size-3.5" />
                        </button>
                        {row.status === "DRAFT" && role === "ADMIN" ? (
                          <button
                            type="button"
                            onClick={() => setDialog({ kind: "wizard", draftId: row.id })}
                            aria-label={`Continue editing draft ${row.invoiceNumber}`}
                            title="Continue editing"
                            className="flex size-8 items-center justify-center rounded-lg border border-line bg-white text-ink transition-colors hover:bg-mint"
                          >
                            <Pencil aria-hidden="true" className="size-3.5" />
                          </button>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {/* Pagination */}
        {pagination && pagination.totalPages > 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line px-4 py-3">
            <p className="text-xs text-muted">
              Page {pagination.page} of {pagination.totalPages} · {pagination.total} invoice
              {pagination.total === 1 ? "" : "s"}
            </p>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setPage((previous) => Math.max(1, previous - 1))}
                disabled={pagination.page <= 1}
              >
                Previous
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() =>
                  setPage((previous) => Math.min(pagination.totalPages, previous + 1))
                }
                disabled={pagination.page >= pagination.totalPages}
              >
                Next
              </Button>
            </div>
          </div>
        ) : null}
      </div>

      {/* Wizard */}
      {dialog?.kind === "wizard" ? (
        <InvoiceWizard
          draftId={dialog.draftId}
          onClose={() => setDialog(null)}
          onSaved={(invoice, message) => {
            setDialog(null);
            setNotice(message);
            refetch();
            // Land the user on the invoice they just created/updated.
            window.setTimeout(() => {
              setDialog({ kind: "detail", invoiceId: invoice.id });
            }, 0);
          }}
        />
      ) : null}

      {/* Detail */}
      {dialog?.kind === "detail" ? (
        <InvoiceDetailDialog
          invoiceId={dialog.invoiceId}
          focusPayment={dialog.focusPayment}
          onClose={() => setDialog(null)}
          onChanged={refetch}
          onNotice={setNotice}
          onEditDraft={(invoiceId) =>
            setDialog({ kind: "wizard", draftId: invoiceId })
          }
        />
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Sortable header cell
 * ------------------------------------------------------------------ */

function SortTh({
  label,
  active,
  dir,
  onClick,
  align = "left",
}: {
  label: string;
  active: boolean;
  dir: "asc" | "desc";
  onClick: () => void;
  align?: "left" | "right";
}) {
  return (
    <th
      className={cn(
        "px-3 py-2.5 font-semibold",
        align === "right" ? "text-right" : "text-left",
      )}
    >
      <button
        type="button"
        onClick={onClick}
        className={cn(
          "inline-flex items-center gap-1 rounded transition-colors hover:text-white/80",
          align === "right" && "flex-row-reverse",
        )}
        aria-label={`Sort by ${label}`}
      >
        {label}
        <span aria-hidden="true" className={cn("text-[10px]", active ? "opacity-100" : "opacity-40")}>
          {active ? (dir === "asc" ? "▲" : "▼") : "◆"}
        </span>
      </button>
    </th>
  );
}
