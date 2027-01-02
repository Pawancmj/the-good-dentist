"use client";

/**
 * Lab Work tab (Phase C) — laboratory work orders for one patient.
 *
 *  - Compact patient-profile view of the SAME samples the Laboratory
 *    page manages: the list + status history live here, while create and
 *    edit delegate to the shared LabSampleForm (registry dropdown, inline
 *    "Add New Lab", received-date status rule) with the patient fixed.
 *  - Every mutation goes through the ADMIN-only API (requireRole
 *    re-checks) and is audited server-side with an append-only status
 *    history.
 *  - STAFF sees a locked placeholder — the API would 403 anyway, and the
 *    server never sends lab data to limited sessions.
 *
 * Data flow: ONE fetch key (patient id + reload token); stale responses
 * can never render for a newer query. The laboratory registry shares the
 * key so counts, list and dropdown options refresh together.
 */

import { FlaskConical, LoaderCircle, Lock, Plus, RefreshCw, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";

import { LabSampleForm } from "@/components/admin/laboratory/LabSampleForm";
import { Button } from "@/components/ui/button";
import { FieldLabel, Select, Textarea } from "@/components/ui/field";
import {
  ApiClientError,
  fetchLaboratories,
  fetchPatientLabWorks,
  updateLabWorkOrder,
  type AdminLabWorkItem,
  type AdminLaboratory,
  type LabSampleStatusKey,
  type LabWorkStatusKey,
} from "@/lib/client/admin";
import { formatClinicDate } from "@/lib/client/format";
import { cn } from "@/lib/utils";

type DataState =
  | { fetchKey: string; status: "loading" }
  | { fetchKey: string; status: "error"; message: string }
  | { fetchKey: string; status: "ready"; labWorks: AdminLabWorkItem[] };

type LaboratoriesState =
  | { fetchKey: string; status: "loading" }
  | { fetchKey: string; status: "error"; message: string }
  | { fetchKey: string; status: "ready"; laboratories: AdminLaboratory[] };

type PatientLabWorkTabProps = {
  patientId: string;
  /** IANA clinic timezone — all date rendering uses this, never the browser. */
  timezone: string;
  /** Server-derived role flag; the API re-checks every request. */
  canManage: boolean;
};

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

export function PatientLabWorkTab({ patientId, timezone, canManage }: PatientLabWorkTabProps) {
  const [reloadToken, setReloadToken] = useState(0);
  const [data, setData] = useState<DataState | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [dialog, setDialog] = useState<
    | null
    | { kind: "create" }
    | { kind: "edit"; item: AdminLabWorkItem }
    | { kind: "status"; item: AdminLabWorkItem }
  >(null);

  const fetchKey = useMemo(
    () => JSON.stringify({ patientId, reloadToken }),
    [patientId, reloadToken],
  );

  useEffect(() => {
    if (!canManage) return;
    const controller = new AbortController();
    fetchPatientLabWorks(patientId, controller.signal)
      .then((labWorks) => {
        if (controller.signal.aborted) return;
        setData({ fetchKey, status: "ready", labWorks });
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
              : "Could not load lab work orders. Please try again.",
        });
      });
    return () => controller.abort();
  }, [fetchKey, patientId, canManage]);

  const current = data && data.fetchKey === fetchKey ? data : null;
  const reload = useCallback(() => setReloadToken((token) => token + 1), []);

  /* ---------------- laboratory registry (for the shared form) ---------------- */

  const [labs, setLabs] = useState<LaboratoriesState | null>(null);

  useEffect(() => {
    if (!canManage) return;
    const controller = new AbortController();
    fetchLaboratories(controller.signal)
      .then((laboratories) => {
        if (controller.signal.aborted) return;
        setLabs({ fetchKey, status: "ready", laboratories });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        if (error instanceof DOMException && error.name === "AbortError") return;
        setLabs({
          fetchKey,
          status: "error",
          message:
            error instanceof ApiClientError
              ? error.message
              : "Could not load the laboratory registry.",
        });
      });
    return () => controller.abort();
  }, [fetchKey, canManage]);

  const currentLabs = labs && labs.fetchKey === fetchKey ? labs : null;
  const laboratoryList =
    currentLabs?.status === "ready" ? currentLabs.laboratories : null;
  const labsError = currentLabs?.status === "error" ? currentLabs.message : null;

  /** One handler for every dialog: close, acknowledge, refetch both lists. */
  const saved = useCallback((message: string) => {
    setDialog(null);
    setNotice(message);
    setReloadToken((token) => token + 1);
  }, []);

  /* ---------------- render ---------------- */

  if (!canManage) {
    return (
      <section className="rounded-2xl border border-line bg-card shadow-soft">
        <TabHeader count={null} action={null} />
        <div className="flex items-start gap-3 px-5 py-5 text-sm text-muted">
          <Lock aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          <p className="leading-relaxed">
            Lab work orders are restricted to administrators. Contact an ADMIN if
            you need them for this patient.
          </p>
        </div>
      </section>
    );
  }

  if (!current || current.status === "loading") {
    return (
      <section
        aria-busy="true"
        className="animate-pulse rounded-2xl border border-line bg-card p-5 shadow-soft"
      >
        <span className="sr-only">Loading lab work orders…</span>
        <div className="h-5 w-40 rounded bg-line-soft" />
        <div className="mt-4 space-y-3">
          <div className="h-20 rounded-xl bg-line-soft" />
          <div className="h-20 rounded-xl bg-line-soft" />
        </div>
      </section>
    );
  }

  if (current.status === "error") {
    return (
      <section className="rounded-2xl border border-line bg-card shadow-soft">
        <TabHeader count={null} action={null} />
        <div role="alert" className="flex flex-col items-center gap-3 px-5 py-8 text-center">
          <RefreshCw aria-hidden="true" className="size-7 text-muted" />
          <p className="text-sm text-muted">{current.message}</p>
          <Button variant="outline" size="sm" onClick={reload}>
            <RefreshCw aria-hidden="true" className="size-4" />
            Try again
          </Button>
        </div>
      </section>
    );
  }

  const { labWorks } = current;

  return (
    <section className="rounded-2xl border border-line bg-card shadow-soft">
      <TabHeader
        count={labWorks.length}
        action={
          <Button
            size="sm"
            onClick={() => setDialog({ kind: "create" })}
            disabled={laboratoryList === null}
            title={
              laboratoryList === null
                ? labsError
                  ? "Laboratory registry unavailable"
                  : "Loading laboratory registry…"
                : undefined
            }
          >
            <Plus aria-hidden="true" className="size-4" />
            Register sample
          </Button>
        }
      />

      {labsError ? (
        <div
          role="alert"
          className="mx-5 mt-4 flex items-center justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
        >
          <span>Could not load the laboratory registry — {labsError}</span>
          <Button variant="outline" size="sm" onClick={reload}>
            <RefreshCw aria-hidden="true" className="size-4" />
            Try again
          </Button>
        </div>
      ) : null}

      {notice ? (
        <div
          role="status"
          className="mx-5 mt-4 flex items-center justify-between gap-3 rounded-xl border border-primary/25 bg-mint px-4 py-3 text-sm text-ink"
        >
          <span>{notice}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            aria-label="Dismiss notification"
            className="text-xs font-medium text-primary hover:underline"
          >
            Dismiss
          </button>
        </div>
      ) : null}

      <div className="px-5 py-4">
        {labWorks.length === 0 ? (
          <p className="py-6 text-center text-sm leading-relaxed text-muted">
            No lab work yet — create an order when work is sent to the laboratory.
          </p>
        ) : (
          <ul className="space-y-3">
            {labWorks.map((item) => (
              <li key={item.id} className="rounded-xl border border-line bg-white p-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="flex flex-wrap items-center gap-2 text-sm font-semibold text-ink">
                      {item.labName}
                      <span className="rounded-full border border-line bg-surface px-2 py-0.5 text-[11px] font-semibold text-muted tabular-nums">
                        {item.sampleId}
                      </span>
                    </p>
                    <p className="mt-0.5 text-xs text-muted">
                      Sent {item.dateSent}
                      {item.expectedDate ? ` · expected ${item.expectedDate}` : ""}
                      {item.receivedOn ? ` · received ${item.receivedOn}` : ""}
                      {item.labContact ? ` · ${item.labContact}` : ""}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <span
                      className={cn(
                        "rounded-full border px-2.5 py-0.5 text-[11px] font-semibold",
                        STATUS_CLASSES[item.status],
                      )}
                    >
                      {STATUS_LABELS[item.status]}
                    </span>
                    <span className="text-xs font-semibold text-ink tabular-nums">
                      {formatPaise(item.costPaise)}
                    </span>
                  </div>
                </div>

                <p className="mt-2 whitespace-pre-wrap break-words text-sm leading-relaxed text-ink/80">
                  {item.instructions}
                </p>

                <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-line-soft pt-2.5">
                  <p className="text-xs text-muted">
                    {item.author ?? "Former staff member"} · updated{" "}
                    {formatClinicDate(item.updatedAt, timezone)}
                  </p>
                  <div className="flex items-center gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setDialog({ kind: "status", item })}
                    >
                      Update status
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setDialog({ kind: "edit", item })}
                    >
                      Edit
                    </Button>
                  </div>
                </div>

                {item.history.length > 0 ? (
                  <details className="mt-2">
                    <summary className="cursor-pointer text-xs font-medium text-primary">
                      Status history ({item.history.length})
                    </summary>
                    <ul className="mt-2 space-y-1.5">
                      {item.history.map((change) => (
                        <li key={change.id} className="text-xs text-muted">
                          <span className="font-medium text-ink">
                            {change.from ? `${STATUS_LABELS[change.from]} → ` : ""}
                            {STATUS_LABELS[change.to]}
                          </span>
                          {change.note ? ` — ${change.note}` : ""} ·{" "}
                          {change.actor ?? "Former staff member"} ·{" "}
                          {formatClinicDate(change.createdAt, timezone)}
                        </li>
                      ))}
                    </ul>
                  </details>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </div>

      {dialog?.kind === "create" ? (
        <LabSampleForm
          patientId={patientId}
          laboratories={laboratoryList ?? []}
          onClose={() => setDialog(null)}
          onSaved={saved}
        />
      ) : null}

      {dialog?.kind === "edit" ? (
        <LabSampleForm
          patientId={patientId}
          initial={dialog.item}
          laboratories={laboratoryList ?? []}
          onClose={() => setDialog(null)}
          onSaved={saved}
        />
      ) : null}

      {dialog?.kind === "status" ? (
        <StatusDialog
          item={dialog.item}
          onClose={() => setDialog(null)}
          onSaved={saved}
        />
      ) : null}
    </section>
  );
}

function TabHeader({ count, action }: { count: number | null; action: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 border-b border-line px-5 py-4">
      <h2 className="flex items-center gap-2 text-sm font-semibold text-ink">
        <FlaskConical aria-hidden="true" className="size-4 text-primary" />
        Lab work
        <span className="font-normal text-muted">· Newest sent first</span>
        {count !== null ? (
          <span className="rounded-full bg-mint px-2.5 py-0.5 text-xs font-semibold text-primary tabular-nums">
            {count}
          </span>
        ) : null}
      </h2>
      {action}
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Dialogs
 * ------------------------------------------------------------------ */

function StatusDialog({
  item,
  onClose,
  onSaved,
}: {
  item: AdminLabWorkItem;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const [status, setStatus] = useState<LabSampleStatusKey>(item.status);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Server invariant: while a received date is set the status IS RECEIVED
  // — manual changes are rejected (409) until the date is cleared in Edit.
  const statusLocked = item.receivedOn !== null;
  // RECEIVED is never posted directly (it is derived from `receivedOn`).
  const selectable = status !== "RECEIVED";
  const statusChanged = !statusLocked && selectable && status !== item.status;
  const canSubmit = statusChanged || note.trim().length > 0;

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !canSubmit) return;
    setBusy(true);
    setFormError(null);
    try {
      await updateLabWorkOrder(item.id, {
        ...(statusChanged ? { status: status as LabWorkStatusKey } : {}),
        ...(note.trim() ? { statusNote: note.trim() } : {}),
      });
      onSaved("Lab work status updated.");
    } catch (error) {
      setFormError(
        error instanceof ApiClientError
          ? error.message
          : "Could not update the status. Please try again.",
      );
      setBusy(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-[70] flex items-end justify-center bg-ink/50 backdrop-blur-sm sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Update lab work status"
      onClick={onClose}
    >
      <div
        className="flex w-full max-w-md flex-col overflow-hidden rounded-t-2xl bg-white shadow-lift sm:rounded-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3 border-b border-line px-5 py-4">
          <div>
            <h2 className="text-base font-semibold text-ink">Update status</h2>
            <p className="mt-0.5 text-sm text-muted">{item.labName}</p>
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

        <form onSubmit={handleSubmit} className="space-y-4 px-5 py-4">
          <div>
            <FieldLabel htmlFor="status-select" required>
              Status
            </FieldLabel>
            <Select
              id="status-select"
              value={status}
              disabled={statusLocked}
              onChange={(event) => setStatus(event.target.value as LabSampleStatusKey)}
            >
              <option value="PENDING">Pending</option>
              <option value="IN_PROGRESS">In progress</option>
              <option value="COMPLETED">Completed</option>
            </Select>
            {statusLocked ? (
              <p className="mt-1.5 text-xs text-muted">
                Received on {item.receivedOn} — the status follows the received date.
                Clear that date in Edit to change it manually.
              </p>
            ) : null}
          </div>

          <div>
            <FieldLabel htmlFor="status-note">Note (optional)</FieldLabel>
            <Textarea
              id="status-note"
              value={note}
              onChange={(event) => setNote(event.target.value)}
              placeholder="e.g. Impression collected, framework casting"
              maxLength={1000}
            />
          </div>

          {formError ? (
            <p role="alert" className="text-sm font-medium text-red-600">
              {formError}
            </p>
          ) : null}

          <div className="flex items-center justify-end gap-2 border-t border-line-soft pt-3">
            <Button type="button" variant="ghost" size="sm" onClick={onClose} disabled={busy}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={busy || !canSubmit} aria-busy={busy}>
              {busy ? (
                <LoaderCircle aria-hidden="true" className="size-4 animate-spin" />
              ) : null}
              Save
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}
