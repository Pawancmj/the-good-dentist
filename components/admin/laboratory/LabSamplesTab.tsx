"use client";

/**
 * Samples tab — the laboratory sample registry (GET /api/admin/lab/samples).
 *
 * Server-side everything: search (patient name OR sample id, debounced),
 * laboratory / status / sent-range / received-range filters, sortable
 * headers and pagination all travel as query params. ONE fetch key is
 * derived from (search + filters + sort + page + reload token) so a stale
 * response can never render for a newer query; the parent bumps
 * `reloadToken` after every successful mutation. Editing happens through
 * the shared LabSampleForm dialog (create mode lives in the page header).
 * ADMIN only — the API re-checks with requireRole().
 */

import { ChevronDown, ChevronUp, FileText, Pencil, RefreshCw, Search } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { LabSampleForm } from "@/components/admin/laboratory/LabSampleForm";
import { Button } from "@/components/ui/button";
import { FieldLabel, Input, Select } from "@/components/ui/field";
import {
  ApiClientError,
  fetchLabSamples,
  type AdminLabSamplesResult,
  type AdminLabWorkItem,
  type AdminLaboratory,
  type LabSampleSortKey,
  type LabSampleStatusKey,
} from "@/lib/client/admin";
import { cn } from "@/lib/utils";

const PAGE_SIZE = 20;
const DEBOUNCE_MS = 350;

type DataState =
  | { fetchKey: string; status: "loading" }
  | { fetchKey: string; status: "error"; message: string }
  | { fetchKey: string; status: "ready"; result: AdminLabSamplesResult };

const STATUS_LABELS: Record<LabSampleStatusKey, string> = {
  PENDING: "Pending",
  IN_PROGRESS: "In progress",
  COMPLETED: "Completed",
  RECEIVED: "Received",
};

const STATUS_CLASSES: Record<LabSampleStatusKey, string> = {
  PENDING: "border-amber-200 bg-amber-50 text-amber-700",
  IN_PROGRESS: "border-primary/25 bg-mint text-primary-deep",
  COMPLETED: "border-line bg-line-soft text-muted",
  RECEIVED: "border-emerald-200 bg-emerald-50 text-emerald-700",
};

/** Integer paise → `₹1,234.56` (Indian digit grouping). */
function formatPaise(paise: number): string {
  return `₹${(paise / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
}

type LabSamplesTabProps = {
  /** Server-derived role flag; the API re-checks every request. */
  canManage: boolean;
  /** Bumped by the parent after any successful mutation. */
  reloadToken: number;
  /** Ready laboratory list for the filter select; null while loading/failed. */
  laboratories: AdminLaboratory[] | null;
  /** Registry load failure message, if any (the parent renders the strip). */
  laboratoriesError: string | null;
  onSaved: (message: string) => void;
};

export function LabSamplesTab({
  canManage,
  reloadToken,
  laboratories,
  laboratoriesError,
  onSaved,
}: LabSamplesTabProps) {
  const [qInput, setQInput] = useState("");
  const [q, setQ] = useState("");
  const [labId, setLabId] = useState("");
  const [status, setStatus] = useState<LabSampleStatusKey | "">("");
  const [sentFrom, setSentFrom] = useState("");
  const [sentTo, setSentTo] = useState("");
  const [receivedFrom, setReceivedFrom] = useState("");
  const [receivedTo, setReceivedTo] = useState("");
  const [sort, setSort] = useState<LabSampleSortKey>("dateSent");
  const [dir, setDir] = useState<"asc" | "desc">("desc");
  const [page, setPage] = useState(1);
  const [retryToken, setRetryToken] = useState(0);
  const [data, setData] = useState<DataState | null>(null);
  const [editItem, setEditItem] = useState<AdminLabWorkItem | null>(null);

  /* ---------------- search debounce ---------------- */

  useEffect(() => {
    const timer = setTimeout(() => {
      setQ(qInput.trim());
      setPage(1);
    }, DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [qInput]);

  /* ---------------- one query key for the registry ---------------- */

  const fetchKey = useMemo(
    () =>
      JSON.stringify({
        q,
        labId,
        status,
        sentFrom,
        sentTo,
        receivedFrom,
        receivedTo,
        sort,
        dir,
        page,
        reloadToken,
        retryToken,
      }),
    [q, labId, status, sentFrom, sentTo, receivedFrom, receivedTo, sort, dir, page, reloadToken, retryToken],
  );

  useEffect(() => {
    const controller = new AbortController();
    fetchLabSamples(
      {
        page,
        pageSize: PAGE_SIZE,
        q: q || undefined,
        labId: labId || undefined,
        status: status || undefined,
        sentFrom: sentFrom || undefined,
        sentTo: sentTo || undefined,
        receivedFrom: receivedFrom || undefined,
        receivedTo: receivedTo || undefined,
        sort,
        dir,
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
              : "Could not load lab samples. Please try again.",
        });
      });
    return () => controller.abort();
  }, [fetchKey, q, labId, status, sentFrom, sentTo, receivedFrom, receivedTo, sort, dir, page]);

  // Derived loading: any result tagged with a different key is stale.
  const current = data && data.fetchKey === fetchKey ? data : null;
  const isLoading = !current || current.status === "loading";

  /* ---------------- handlers ---------------- */

  const retry = useCallback(() => setRetryToken((token) => token + 1), []);

  const hasFilters =
    q.length > 0 ||
    labId.length > 0 ||
    status.length > 0 ||
    sentFrom.length > 0 ||
    sentTo.length > 0 ||
    receivedFrom.length > 0 ||
    receivedTo.length > 0;

  const clearFilters = () => {
    setQInput("");
    setQ("");
    setLabId("");
    setStatus("");
    setSentFrom("");
    setSentTo("");
    setReceivedFrom("");
    setReceivedTo("");
    setPage(1);
  };

  function toggleSort(key: LabSampleSortKey) {
    setPage(1);
    if (key === sort) {
      setDir((value) => (value === "asc" ? "desc" : "asc"));
    } else {
      setSort(key);
      setDir(key === "patientName" ? "asc" : "desc");
    }
  }

  /* ---------------- render ---------------- */

  const laboratoryOptions = laboratories ?? [];

  return (
    <section className="flex flex-col rounded-2xl border border-line bg-card shadow-soft">
      <div className="flex items-center justify-between gap-3 border-b border-line px-5 py-4">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-ink">
          Sample registry
          <span className="font-normal text-muted">· newest sent first</span>
          {current?.status === "ready" ? (
            <span className="rounded-full bg-mint px-2.5 py-0.5 text-xs font-semibold text-primary tabular-nums">
              {current.result.pagination.total}
            </span>
          ) : null}
        </h2>
      </div>

      {/* Filters */}
      <div className="border-b border-line px-5 py-4">
        <div className="flex flex-wrap items-end gap-4">
          <div className="min-w-56 flex-1">
            <FieldLabel htmlFor="lab-samples-search">Search</FieldLabel>
            <div className="relative">
              <Search
                aria-hidden="true"
                className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted"
              />
              <Input
                id="lab-samples-search"
                type="search"
                value={qInput}
                onChange={(event) => setQInput(event.target.value)}
                placeholder="Patient name or sample ID (LAB-2026-0001)…"
                className="pl-9"
              />
            </div>
          </div>

          <div className="w-48">
            <FieldLabel htmlFor="lab-samples-lab">Laboratory</FieldLabel>
            <Select
              id="lab-samples-lab"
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
              {laboratoryOptions.map((lab) => (
                <option key={lab.id} value={lab.id}>
                  {lab.name}
                  {lab.active ? "" : " (inactive)"}
                </option>
              ))}
            </Select>
          </div>

          <div className="w-44">
            <FieldLabel htmlFor="lab-samples-status">Status</FieldLabel>
            <Select
              id="lab-samples-status"
              value={status}
              onChange={(event) => {
                setStatus(event.target.value as LabSampleStatusKey | "");
                setPage(1);
              }}
            >
              <option value="">All statuses</option>
              {(Object.keys(STATUS_LABELS) as LabSampleStatusKey[]).map((key) => (
                <option key={key} value={key}>
                  {STATUS_LABELS[key]}
                </option>
              ))}
            </Select>
          </div>

          <div>
            <FieldLabel htmlFor="lab-samples-sent-from">Sent from</FieldLabel>
            <Input
              id="lab-samples-sent-from"
              type="date"
              value={sentFrom}
              onChange={(event) => {
                setSentFrom(event.target.value);
                setPage(1);
              }}
              className="w-40"
            />
          </div>
          <div>
            <FieldLabel htmlFor="lab-samples-sent-to">Sent to</FieldLabel>
            <Input
              id="lab-samples-sent-to"
              type="date"
              value={sentTo}
              onChange={(event) => {
                setSentTo(event.target.value);
                setPage(1);
              }}
              className="w-40"
            />
          </div>
          <div>
            <FieldLabel htmlFor="lab-samples-received-from">Received from</FieldLabel>
            <Input
              id="lab-samples-received-from"
              type="date"
              value={receivedFrom}
              onChange={(event) => {
                setReceivedFrom(event.target.value);
                setPage(1);
              }}
              className="w-40"
            />
          </div>
          <div>
            <FieldLabel htmlFor="lab-samples-received-to">Received to</FieldLabel>
            <Input
              id="lab-samples-received-to"
              type="date"
              value={receivedTo}
              onChange={(event) => {
                setReceivedTo(event.target.value);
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
        <SamplesSkeleton />
      ) : current.status === "error" ? (
        <div
          role="alert"
          className="flex flex-col items-center gap-3 px-5 py-10 text-center"
        >
          <RefreshCw aria-hidden="true" className="size-7 text-muted" />
          <p className="text-sm font-medium text-ink">Could not load lab samples</p>
          <p className="max-w-md text-sm leading-relaxed text-muted">{current.message}</p>
          <Button variant="outline" size="sm" onClick={retry}>
            <RefreshCw aria-hidden="true" className="size-4" />
            Try again
          </Button>
        </div>
      ) : (
        <SamplesTable
          result={current.result}
          sort={sort}
          dir={dir}
          onToggleSort={toggleSort}
          onPage={setPage}
          canManage={canManage}
          onEdit={setEditItem}
          emptyTitle={hasFilters ? "No samples match your filters" : "No samples yet"}
          emptyHint={
            hasFilters
              ? "Try a different search term, laboratory or date range."
              : "Register the first sample when work is sent to a lab."
          }
        />
      )}

      {/* Edit dialog */}
      {editItem ? (
        <LabSampleForm
          initial={editItem}
          laboratories={laboratoryOptions}
          onClose={() => setEditItem(null)}
          onSaved={onSaved}
        />
      ) : null}
    </section>
  );
}

/* ------------------------------------------------------------------ *
 * Table
 * ------------------------------------------------------------------ */

type SortableHeaderProps = {
  label: string;
  sortKey: LabSampleSortKey;
  sort: LabSampleSortKey;
  dir: "asc" | "desc";
  onToggle: (key: LabSampleSortKey) => void;
  align?: "left" | "right";
};

function SortableHeader({ label, sortKey, sort, dir, onToggle, align = "left" }: SortableHeaderProps) {
  const active = sort === sortKey;
  return (
    <th
      scope="col"
      className={cn("px-5 py-3 font-semibold", align === "right" ? "text-right" : "text-left")}
    >
      <button
        type="button"
        onClick={() => onToggle(sortKey)}
        className={cn(
          "inline-flex items-center gap-1 uppercase tracking-wide transition-colors hover:text-ink",
          active ? "text-primary" : "text-muted",
        )}
        aria-label={`Sort by ${label}${active ? (dir === "asc" ? ", currently ascending" : ", currently descending") : ""}`}
      >
        {label}
        {active ? (
          dir === "asc" ? (
            <ChevronUp aria-hidden="true" className="size-3.5" />
          ) : (
            <ChevronDown aria-hidden="true" className="size-3.5" />
          )
        ) : (
          <ChevronDown aria-hidden="true" className="size-3.5 opacity-40" />
        )}
      </button>
    </th>
  );
}

type SamplesTableProps = {
  result: AdminLabSamplesResult;
  sort: LabSampleSortKey;
  dir: "asc" | "desc";
  onToggleSort: (key: LabSampleSortKey) => void;
  onPage: (page: number) => void;
  canManage: boolean;
  onEdit: (item: AdminLabWorkItem) => void;
  emptyTitle: string;
  emptyHint: string;
};

function SamplesTable({
  result,
  sort,
  dir,
  onToggleSort,
  onPage,
  canManage,
  onEdit,
  emptyTitle,
  emptyHint,
}: SamplesTableProps) {
  const { samples, pagination } = result;

  if (samples.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center gap-2 px-6 py-14 text-center">
        <FileText aria-hidden="true" className="size-9 text-muted/60" />
        <p className="text-sm font-medium text-ink">{emptyTitle}</p>
        <p className="max-w-sm text-sm leading-relaxed text-muted">{emptyHint}</p>
      </div>
    );
  }

  return (
    <>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[64rem] text-left text-sm">
          <thead>
            <tr className="border-b border-line text-xs uppercase tracking-wide text-muted">
              <SortableHeader
                label="Work sent on"
                sortKey="dateSent"
                sort={sort}
                dir={dir}
                onToggle={onToggleSort}
              />
              <SortableHeader
                label="Patient name"
                sortKey="patientName"
                sort={sort}
                dir={dir}
                onToggle={onToggleSort}
              />
              <th scope="col" className="px-5 py-3 font-semibold">Tooth number</th>
              <th scope="col" className="px-5 py-3 font-semibold">Laboratory name</th>
              <SortableHeader
                label="Received on"
                sortKey="receivedOn"
                sort={sort}
                dir={dir}
                onToggle={onToggleSort}
              />
              <SortableHeader
                label="Amount"
                sortKey="amount"
                sort={sort}
                dir={dir}
                onToggle={onToggleSort}
                align="right"
              />
              <th scope="col" className="px-5 py-3 font-semibold">Status</th>
              <th scope="col" className="px-5 py-3 text-right font-semibold">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line-soft">
            {samples.map((sample) => (
              <tr key={sample.id} className="transition-colors hover:bg-mint/50">
                <td className="whitespace-nowrap px-5 py-3.5 text-ink/80 tabular-nums">
                  {sample.dateSent}
                </td>
                <td className="px-5 py-3.5">
                  <p className="font-medium text-ink">{sample.patientName}</p>
                  <p className="mt-0.5 text-[11px] font-semibold text-muted tabular-nums">
                    {sample.sampleId}
                  </p>
                </td>
                <td className="whitespace-nowrap px-5 py-3.5 text-ink/80">
                  {sample.toothNumber ?? "—"}
                </td>
                <td className="px-5 py-3.5 text-ink/80">
                  {sample.labName}
                  {sample.labActive === false ? (
                    <span className="ml-1.5 text-[11px] text-muted">inactive</span>
                  ) : null}
                </td>
                <td className="whitespace-nowrap px-5 py-3.5 text-ink/80 tabular-nums">
                  {sample.receivedOn ?? "—"}
                </td>
                <td className="whitespace-nowrap px-5 py-3.5 text-right font-medium text-ink tabular-nums">
                  {formatPaise(sample.costPaise)}
                </td>
                <td className="whitespace-nowrap px-5 py-3.5">
                  <span
                    className={cn(
                      "rounded-full border px-2.5 py-0.5 text-[11px] font-semibold",
                      STATUS_CLASSES[sample.status],
                    )}
                  >
                    {STATUS_LABELS[sample.status]}
                  </span>
                </td>
                <td className="whitespace-nowrap px-5 py-3.5 text-right">
                  {canManage ? (
                    <Button variant="ghost" size="sm" onClick={() => onEdit(sample)}>
                      <Pencil aria-hidden="true" className="size-3.5" />
                      Edit
                    </Button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line px-5 py-3.5">
        <p className="text-xs text-muted">
          <span className="font-semibold text-ink tabular-nums">{pagination.total}</span>{" "}
          sample{pagination.total === 1 ? "" : "s"} · page{" "}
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

/** Loading placeholder for the registry list. */
function SamplesSkeleton() {
  return (
    <div
      aria-busy="true"
      aria-live="polite"
      className="animate-pulse px-5 py-4"
    >
      <span className="sr-only">Loading lab samples…</span>
      <div className="space-y-3">
        {Array.from({ length: 8 }, (_, i) => (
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
