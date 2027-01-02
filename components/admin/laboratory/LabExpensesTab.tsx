"use client";

/**
 * Expenses tab — the immutable payment ledger toward external
 * laboratories (GET/POST /api/admin/lab/payments).
 *
 * ONE fetch key derived from (laboratory + method + date range + page +
 * reload token): filters and pagination are server-side and a stale
 * response can never render for a newer query. Rows are append-only —
 * there is no edit/delete affordance anywhere in this tab; corrections
 * are new entries. The footer shows `totalPaise`, the sum of the
 * FILTERED set. ADMIN only — the API re-checks with requireRole().
 */

import { LoaderCircle, Plus, RefreshCw, Search, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";

import { Button } from "@/components/ui/button";
import { FieldError, FieldLabel, Input, Select, Textarea } from "@/components/ui/field";
import {
  ApiClientError,
  createLabPayment,
  fetchLabPayments,
  type AdminLabPaymentsResult,
  type AdminLaboratory,
  type PaymentMethodKey,
} from "@/lib/client/admin";

const PAGE_SIZE = 20;

const METHOD_LABELS: Record<PaymentMethodKey, string> = {
  CASH: "Cash",
  UPI: "UPI",
  CARD: "Card",
  BANK_TRANSFER: "Bank transfer",
  OTHER: "Other",
};

type DataState =
  | { fetchKey: string; status: "loading" }
  | { fetchKey: string; status: "error"; message: string }
  | { fetchKey: string; status: "ready"; result: AdminLabPaymentsResult };

type LabExpensesTabProps = {
  /** Server-derived role flag; the API re-checks every request. */
  canManage: boolean;
  /** Bumped by the parent after any successful mutation. */
  reloadToken: number;
  /** Full laboratory list from the parent; null while loading/failed. */
  laboratories: AdminLaboratory[] | null;
  /** Registry load failure message, if any (the parent renders the strip). */
  laboratoriesError: string | null;
  onSaved: (message: string) => void;
};

/** Integer paise → `₹1,234.56` (Indian digit grouping). */
function formatPaise(paise: number): string {
  return `₹${(paise / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
}

/** ₹ input → integer paise (two decimals, rounded — never a float stored). */
function rupeesToPaise(value: string): number | null {
  const trimmed = value.trim();
  if (trimmed === "") return null;
  const rupees = Number(trimmed);
  if (!Number.isFinite(rupees) || rupees < 0) return null;
  return Math.round(rupees * 100);
}

export function LabExpensesTab({
  canManage,
  reloadToken,
  laboratories,
  laboratoriesError,
  onSaved,
}: LabExpensesTabProps) {
  const [labId, setLabId] = useState("");
  const [method, setMethod] = useState<PaymentMethodKey | "">("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [page, setPage] = useState(1);
  const [retryToken, setRetryToken] = useState(0);
  const [data, setData] = useState<DataState | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);

  /* ---------------- one query key for the ledger ---------------- */

  const fetchKey = useMemo(
    () => JSON.stringify({ labId, method, from, to, page, reloadToken, retryToken }),
    [labId, method, from, to, page, reloadToken, retryToken],
  );

  useEffect(() => {
    const controller = new AbortController();
    fetchLabPayments(
      {
        page,
        pageSize: PAGE_SIZE,
        laboratoryId: labId || undefined,
        method: method || undefined,
        from: from || undefined,
        to: to || undefined,
      },
      controller.signal,
    )
      .then((result) => {
        if (controller.signal.aborted) return;
        setData({ fetchKey, status: "ready", result });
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
              : "Could not load lab expenses. Please try again.",
        });
      });
    return () => controller.abort();
  }, [fetchKey, labId, method, from, to, page]);

  const current = data && data.fetchKey === fetchKey ? data : null;
  const isLoading = !current || current.status === "loading";

  /* ---------------- handlers ---------------- */

  const retry = useCallback(() => setRetryToken((token) => token + 1), []);

  const hasFilters = labId.length > 0 || method.length > 0 || from.length > 0 || to.length > 0;

  const clearFilters = () => {
    setLabId("");
    setMethod("");
    setFrom("");
    setTo("");
    setPage(1);
  };

  const laboratoryList = laboratories ?? [];
  const activeLaboratories = laboratoryList.filter((lab) => lab.active);

  /* ---------------- render ---------------- */

  return (
    <section className="flex flex-col rounded-2xl border border-line bg-card shadow-soft">
      <div className="flex items-center justify-between gap-3 border-b border-line px-5 py-4">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-ink">
          Expense ledger
          <span className="font-normal text-muted">· money paid to labs</span>
          {current?.status === "ready" ? (
            <span className="rounded-full bg-mint px-2.5 py-0.5 text-xs font-semibold text-primary tabular-nums">
              {current.result.pagination.total}
            </span>
          ) : null}
        </h2>
        {canManage ? (
          <Button
            size="sm"
            onClick={() => setDialogOpen(true)}
            disabled={activeLaboratories.length === 0}
            title={
              activeLaboratories.length === 0
                ? "Add an active laboratory first"
                : undefined
            }
          >
            <Plus aria-hidden="true" className="size-4" />
            Record expense
          </Button>
        ) : null}
      </div>

      <p className="border-b border-line px-5 py-2.5 text-xs text-muted">
        Expense entries are final — corrections are recorded as new entries.
      </p>

      {/* Filters */}
      <div className="border-b border-line px-5 py-4">
        <div className="flex flex-wrap items-end gap-4">
          <div className="w-52">
            <FieldLabel htmlFor="lab-expenses-lab">Laboratory</FieldLabel>
            <Select
              id="lab-expenses-lab"
              value={labId}
              disabled={laboratories === null}
              onChange={(event) => {
                setLabId(event.target.value);
                setPage(1);
              }}
            >
              <option value="">
                {laboratoriesError
                  ? "Laboratories unavailable"
                  : laboratories === null
                    ? "Loading laboratories…"
                    : "All laboratories"}
              </option>
              {laboratoryList.map((lab) => (
                <option key={lab.id} value={lab.id}>
                  {lab.name}
                  {lab.active ? "" : " (inactive)"}
                </option>
              ))}
            </Select>
          </div>

          <div className="w-44">
            <FieldLabel htmlFor="lab-expenses-method">Method</FieldLabel>
            <Select
              id="lab-expenses-method"
              value={method}
              onChange={(event) => {
                setMethod(event.target.value as PaymentMethodKey | "");
                setPage(1);
              }}
            >
              <option value="">All methods</option>
              {(Object.keys(METHOD_LABELS) as PaymentMethodKey[]).map((key) => (
                <option key={key} value={key}>
                  {METHOD_LABELS[key]}
                </option>
              ))}
            </Select>
          </div>

          <div>
            <FieldLabel htmlFor="lab-expenses-from">From</FieldLabel>
            <Input
              id="lab-expenses-from"
              type="date"
              value={from}
              onChange={(event) => {
                setFrom(event.target.value);
                setPage(1);
              }}
              className="w-40"
            />
          </div>
          <div>
            <FieldLabel htmlFor="lab-expenses-to">To</FieldLabel>
            <Input
              id="lab-expenses-to"
              type="date"
              value={to}
              onChange={(event) => {
                setTo(event.target.value);
                setPage(1);
              }}
              className="w-40"
            />
          </div>

          {hasFilters ? (
            <Button variant="ghost" size="sm" onClick={clearFilters}>
              Clear
            </Button>
          ) : null}
        </div>
      </div>

      {/* Content */}
      {isLoading ? (
        <PaymentsSkeleton />
      ) : current.status === "error" ? (
        <div role="alert" className="flex flex-col items-center gap-3 px-5 py-10 text-center">
          <RefreshCw aria-hidden="true" className="size-7 text-muted" />
          <p className="text-sm font-medium text-ink">Could not load lab expenses</p>
          <p className="max-w-md text-sm leading-relaxed text-muted">{current.message}</p>
          <Button variant="outline" size="sm" onClick={retry}>
            <RefreshCw aria-hidden="true" className="size-4" />
            Try again
          </Button>
        </div>
      ) : (
        <PaymentsTable
          result={current.result}
          onPage={setPage}
          emptyTitle={hasFilters ? "No expenses match your filters" : "No expenses recorded yet"}
          emptyHint={
            hasFilters
              ? "Try a different laboratory, method or date range."
              : "Log a payment when the clinic pays a laboratory."
          }
        />
      )}

      {/* Record expense dialog */}
      {dialogOpen ? (
        <LabPaymentForm
          laboratories={activeLaboratories}
          onClose={() => setDialogOpen(false)}
          onSaved={onSaved}
        />
      ) : null}
    </section>
  );
}

/* ------------------------------------------------------------------ *
 * Table
 * ------------------------------------------------------------------ */

type PaymentsTableProps = {
  result: AdminLabPaymentsResult;
  onPage: (page: number) => void;
  emptyTitle: string;
  emptyHint: string;
};

function PaymentsTable({ result, onPage, emptyTitle, emptyHint }: PaymentsTableProps) {
  const { payments, totalPaise, pagination } = result;

  if (payments.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center gap-2 px-6 py-14 text-center">
        <Search aria-hidden="true" className="size-9 text-muted/60" />
        <p className="text-sm font-medium text-ink">{emptyTitle}</p>
        <p className="max-w-sm text-sm leading-relaxed text-muted">{emptyHint}</p>
      </div>
    );
  }

  return (
    <>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[56rem] text-left text-sm">
          <thead>
            <tr className="border-b border-line text-xs uppercase tracking-wide text-muted">
              <th scope="col" className="px-5 py-3 font-semibold">Date paid</th>
              <th scope="col" className="px-5 py-3 font-semibold">Laboratory</th>
              <th scope="col" className="px-5 py-3 font-semibold">Method</th>
              <th scope="col" className="px-5 py-3 font-semibold">Reference</th>
              <th scope="col" className="px-5 py-3 text-right font-semibold">Amount</th>
              <th scope="col" className="px-5 py-3 font-semibold">Note</th>
              <th scope="col" className="px-5 py-3 font-semibold">Recorded by</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line-soft">
            {payments.map((payment) => (
              <tr key={payment.id} className="transition-colors hover:bg-mint/50">
                <td className="whitespace-nowrap px-5 py-3.5 text-ink/80 tabular-nums">
                  {payment.paidOn}
                </td>
                <td className="px-5 py-3.5 font-medium text-ink">{payment.laboratoryName}</td>
                <td className="whitespace-nowrap px-5 py-3.5 text-ink/80">
                  {METHOD_LABELS[payment.method]}
                </td>
                <td className="px-5 py-3.5 text-ink/80">{payment.reference ?? "—"}</td>
                <td className="whitespace-nowrap px-5 py-3.5 text-right font-medium text-ink tabular-nums">
                  {formatPaise(payment.amountPaise)}
                </td>
                <td className="max-w-56 truncate px-5 py-3.5 text-ink/80" title={payment.note ?? undefined}>
                  {payment.note ?? "—"}
                </td>
                <td className="px-5 py-3.5 text-ink/80">{payment.actor ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line px-5 py-3.5">
        <p className="text-xs text-muted">
          Filtered total{" "}
          <span className="font-semibold text-ink tabular-nums">{formatPaise(totalPaise)}</span>{" "}
          · <span className="font-semibold text-ink tabular-nums">{pagination.total}</span>{" "}
          entr{pagination.total === 1 ? "y" : "ies"} · page{" "}
          <span className="font-semibold text-ink tabular-nums">{pagination.page}</span> of{" "}
          <span className="font-semibold text-ink tabular-nums">{pagination.totalPages}</span>
        </p>
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={pagination.page <= 1}
            onClick={() => onPage(pagination.page - 1)}
            aria-label="Previous page"
          >
            Previous
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={pagination.page >= pagination.totalPages}
            onClick={() => onPage(pagination.page + 1)}
            aria-label="Next page"
          >
            Next
          </Button>
        </div>
      </div>
    </>
  );
}

/** Loading placeholder for the ledger list. */
function PaymentsSkeleton() {
  return (
    <div aria-busy="true" aria-live="polite" className="animate-pulse px-5 py-4">
      <span className="sr-only">Loading lab expenses…</span>
      <div className="space-y-3">
        {Array.from({ length: 6 }, (_, i) => (
          <div key={i} className="flex items-center gap-4">
            <div className="h-4 w-24 rounded bg-line-soft" />
            <div className="h-4 w-40 rounded bg-line-soft" />
            <div className="h-4 w-28 rounded bg-line-soft" />
            <div className="ml-auto h-6 w-24 rounded-full bg-line-soft" />
          </div>
        ))}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Record-expense dialog
 * ------------------------------------------------------------------ */

function LabPaymentForm({
  laboratories,
  onClose,
  onSaved,
}: {
  laboratories: AdminLaboratory[];
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const [laboratoryId, setLaboratoryId] = useState(laboratories[0]?.id ?? "");
  // Only a form DEFAULT — the stored value is always what the input posts.
  const [paidOn, setPaidOn] = useState(() => new Date().toISOString().slice(0, 10));
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState<PaymentMethodKey>("CASH");
  const [reference, setReference] = useState("");
  const [note, setNote] = useState("");

  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;

    const amountPaise = rupeesToPaise(amount);
    if (amountPaise === null || amountPaise <= 0) {
      setFormError("Enter an amount greater than zero.");
      return;
    }

    setBusy(true);
    setFormError(null);
    setFields({});
    try {
      await createLabPayment({
        laboratoryId,
        paidOn,
        amountPaise,
        method,
        ...(reference.trim() ? { reference: reference.trim() } : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      onSaved("Expense recorded.");
      onClose();
    } catch (error) {
      if (error instanceof ApiClientError) {
        setFormError(error.fields ? null : error.message);
        setFields(error.fields ?? {});
      } else {
        setFormError("Could not record the expense. Please try again.");
      }
      setBusy(false);
    }
  }

  const amountPaise = rupeesToPaise(amount);
  const canSubmit =
    Boolean(laboratoryId) && Boolean(paidOn) && amountPaise !== null && amountPaise > 0;

  return (
    <div
      className="fixed inset-0 z-[70] flex items-end justify-center bg-ink/50 backdrop-blur-sm sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Record lab expense"
      onClick={onClose}
    >
      <div
        className="flex max-h-[92vh] w-full max-w-md flex-col overflow-hidden rounded-t-2xl bg-white shadow-lift sm:rounded-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3 border-b border-line px-5 py-4">
          <div>
            <h2 className="text-base font-semibold text-ink">Record expense</h2>
            <p className="mt-0.5 text-sm text-muted">Money paid out to a laboratory.</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close dialog"
            className="flex size-9 items-center justify-center rounded-xl border border-line text-ink transition-colors hover:bg-line-soft"
          >
            <X aria-hidden="true" className="size-4" />
          </button>
        </div>

        <form id="lab-payment-form" onSubmit={handleSubmit} className="flex-1 overflow-y-auto px-5 py-4">
          <div className="space-y-4">
            <div>
              <FieldLabel htmlFor="lab-payment-lab" required>
                Laboratory
              </FieldLabel>
              <Select
                id="lab-payment-lab"
                value={laboratoryId}
                onChange={(event) => setLaboratoryId(event.target.value)}
              >
                <option value="" disabled>
                  Choose a laboratory…
                </option>
                {laboratories.map((lab) => (
                  <option key={lab.id} value={lab.id}>
                    {lab.name}
                  </option>
                ))}
              </Select>
              {fields.laboratoryId ? (
                <FieldError id="lab-payment-lab-error">{fields.laboratoryId}</FieldError>
              ) : null}
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <FieldLabel htmlFor="lab-payment-date" required>
                  Date paid
                </FieldLabel>
                <Input
                  id="lab-payment-date"
                  type="date"
                  value={paidOn}
                  onChange={(event) => setPaidOn(event.target.value)}
                />
                {fields.paidOn ? (
                  <FieldError id="lab-payment-date-error">{fields.paidOn}</FieldError>
                ) : null}
              </div>

              <div>
                <FieldLabel htmlFor="lab-payment-amount" required>
                  Amount (₹)
                </FieldLabel>
                <Input
                  id="lab-payment-amount"
                  type="number"
                  min="0"
                  step="0.01"
                  inputMode="decimal"
                  value={amount}
                  onChange={(event) => setAmount(event.target.value)}
                  placeholder="0"
                />
                {fields.amountPaise ? (
                  <FieldError id="lab-payment-amount-error">{fields.amountPaise}</FieldError>
                ) : null}
              </div>
            </div>

            <div>
              <FieldLabel htmlFor="lab-payment-method" required>
                Method
              </FieldLabel>
              <Select
                id="lab-payment-method"
                value={method}
                onChange={(event) => setMethod(event.target.value as PaymentMethodKey)}
              >
                {(Object.keys(METHOD_LABELS) as PaymentMethodKey[]).map((key) => (
                  <option key={key} value={key}>
                    {METHOD_LABELS[key]}
                  </option>
                ))}
              </Select>
              {fields.method ? (
                <FieldError id="lab-payment-method-error">{fields.method}</FieldError>
              ) : null}
            </div>

            <div>
              <FieldLabel htmlFor="lab-payment-reference">Reference</FieldLabel>
              <Input
                id="lab-payment-reference"
                value={reference}
                onChange={(event) => setReference(event.target.value)}
                placeholder="e.g. UPI txn id / cheque number"
                maxLength={100}
                autoComplete="off"
              />
              {fields.reference ? (
                <FieldError id="lab-payment-reference-error">{fields.reference}</FieldError>
              ) : null}
            </div>

            <div>
              <FieldLabel htmlFor="lab-payment-note">Note</FieldLabel>
              <Textarea
                id="lab-payment-note"
                value={note}
                onChange={(event) => setNote(event.target.value)}
                placeholder="What this payment was for…"
                maxLength={1000}
              />
              {fields.note ? <FieldError id="lab-payment-note-error">{fields.note}</FieldError> : null}
            </div>
          </div>

          {formError ? (
            <p
              role="alert"
              className="mt-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
            >
              {formError}
            </p>
          ) : null}
        </form>

        <div className="flex items-center justify-end gap-2 border-t border-line px-5 py-4">
          <Button type="button" variant="ghost" size="sm" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            type="submit"
            size="sm"
            disabled={busy || !canSubmit}
            aria-busy={busy}
            form="lab-payment-form"
          >
            {busy ? (
              <LoaderCircle aria-hidden="true" className="size-4 animate-spin" />
            ) : (
              <Plus aria-hidden="true" className="size-4" />
            )}
            Record expense
          </Button>
        </div>
      </div>
    </div>
  );
}
