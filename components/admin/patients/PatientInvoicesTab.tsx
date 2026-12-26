"use client";

/**
 * Invoices & Payments tab (Phase D) — billing for one patient.
 *
 *  - List + create + payments + void all go through the ADMIN-only API
 *    (requireRole re-checks); every mutation is audited server-side and
 *    every total is computed SERVER-side from line items — this UI only
 *    ever sends lines and amounts, never a total.
 *  - Money is displayed from integer paise (never parsed back from a
 *    formatted string); dialogs convert ₹ input → paise once on submit.
 *  - Payments are immutable: "Correct" opens the payment dialog with
 *    `correctsId` set — the server voids the original row and appends a
 *    CORRECTION row; the history keeps both.
 *  - Void is refused by the server while money is recorded and is final;
 *    the confirm dialog says so before anything is sent.
 *  - STAFF sees a locked placeholder (the API would 403 anyway).
 *
 * Data flow: ONE fetch key (patient id + reload token); stale responses
 * can never render for a newer query.
 */

import {
  Ban,
  LoaderCircle,
  Lock,
  Plus,
  Receipt,
  RefreshCw,
  Wallet,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";

import { Button } from "@/components/ui/button";
import { FieldError, FieldLabel, Input, Select } from "@/components/ui/field";
import {
  ApiClientError,
  createPatientInvoice,
  fetchPatientInvoices,
  recordInvoicePayment,
  updateInvoice,
  type AdminInvoiceDetail,
  type AdminInvoicePayment,
  type InvoiceStatusKey,
  type PaymentMethodKey,
} from "@/lib/client/admin";
import { formatClinicDate, formatClinicDateKey } from "@/lib/client/format";
import { cn } from "@/lib/utils";

type DataState =
  | { fetchKey: string; status: "loading" }
  | { fetchKey: string; status: "error"; message: string }
  | { fetchKey: string; status: "ready"; invoices: AdminInvoiceDetail[] };

type PatientInvoicesTabProps = {
  patientId: string;
  /** IANA clinic timezone — all date rendering uses this, never the browser. */
  timezone: string;
  /** Server-derived role flag; the API re-checks every request. */
  canManage: boolean;
};

const STATUS_LABELS: Record<InvoiceStatusKey, string> = {
  UNPAID: "Unpaid",
  PARTIALLY_PAID: "Partially paid",
  PAID: "Paid",
  VOID: "Void",
};

const STATUS_CLASSES: Record<InvoiceStatusKey, string> = {
  UNPAID: "border-amber-200 bg-amber-50 text-amber-700",
  PARTIALLY_PAID: "border-primary/25 bg-mint text-primary-deep",
  PAID: "border-emerald-200 bg-emerald-50 text-emerald-700",
  VOID: "border-line bg-line-soft text-muted",
};

const METHOD_LABELS: Record<PaymentMethodKey, string> = {
  CASH: "Cash",
  UPI: "UPI",
  CARD: "Card",
  BANK_TRANSFER: "Bank transfer",
  OTHER: "Other",
};

/** Integer paise → `₹1,234.56` (Indian digit grouping). */
function formatPaise(paise: number): string {
  return `₹${(paise / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
}

/** ₹ input → integer paise (two decimals, rounded — never a float stored). */
function rupeesToPaise(value: string): number | null {
  const trimmed = value.trim();
  if (trimmed === "") return 0;
  const rupees = Number(trimmed);
  if (!Number.isFinite(rupees) || rupees < 0) return null;
  return Math.round(rupees * 100);
}

/** Clinic-local "today" for date inputs (UTC date is correct during clinic hours). */
function todayKey(): string {
  return new Date().toISOString().slice(0, 10);
}

export function PatientInvoicesTab({ patientId, timezone, canManage }: PatientInvoicesTabProps) {
  const [reloadToken, setReloadToken] = useState(0);
  const [data, setData] = useState<DataState | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [dialog, setDialog] = useState<
    | null
    | { kind: "create" }
    | { kind: "payment"; invoice: AdminInvoiceDetail; corrects?: AdminInvoicePayment }
    | { kind: "void"; invoice: AdminInvoiceDetail }
  >(null);

  const fetchKey = useMemo(
    () => JSON.stringify({ patientId, reloadToken }),
    [patientId, reloadToken],
  );

  useEffect(() => {
    if (!canManage) return;
    const controller = new AbortController();
    fetchPatientInvoices(patientId, controller.signal)
      .then((invoices) => {
        if (controller.signal.aborted) return;
        setData({ fetchKey, status: "ready", invoices });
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
  }, [fetchKey, patientId, canManage]);

  const current = data && data.fetchKey === fetchKey ? data : null;
  const reload = useCallback(() => setReloadToken((token) => token + 1), []);

  const saved = useCallback(
    (message: string) => {
      setDialog(null);
      setNotice(message);
      reload();
    },
    [reload],
  );

  /* ---------------- render ---------------- */

  if (!canManage) {
    return (
      <section className="rounded-2xl border border-line bg-card shadow-soft">
        <TabHeader count={null} action={null} />
        <div className="flex items-start gap-3 px-5 py-5 text-sm text-muted">
          <Lock aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          <p className="leading-relaxed">
            Invoices and payments are restricted to administrators. Contact an
            ADMIN if you need billing for this patient.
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
        <span className="sr-only">Loading invoices…</span>
        <div className="h-5 w-44 rounded bg-line-soft" />
        <div className="mt-4 space-y-3">
          <div className="h-24 rounded-xl bg-line-soft" />
          <div className="h-24 rounded-xl bg-line-soft" />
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

  const { invoices } = current;

  return (
    <section className="rounded-2xl border border-line bg-card shadow-soft">
      <TabHeader
        count={invoices.length}
        action={
          <Button size="sm" onClick={() => setDialog({ kind: "create" })}>
            <Plus aria-hidden="true" className="size-4" />
            New invoice
          </Button>
        }
      />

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
        {invoices.length === 0 ? (
          <p className="py-6 text-center text-sm leading-relaxed text-muted">
            No invoices yet — create one to bill treatment for this patient.
          </p>
        ) : (
          <ul className="space-y-3">
            {invoices.map((invoice) => (
              <li key={invoice.id} className="rounded-xl border border-line bg-white p-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="flex items-center gap-2 text-sm font-semibold text-ink">
                      <span className="font-mono tabular-nums">{invoice.invoiceNumber}</span>
                      <span
                        className={cn(
                          "rounded-full border px-2.5 py-0.5 text-[11px] font-semibold",
                          STATUS_CLASSES[invoice.status],
                        )}
                      >
                        {STATUS_LABELS[invoice.status]}
                      </span>
                    </p>
                    <p className="mt-0.5 text-xs text-muted">
                      Issued {formatClinicDateKey(invoice.invoiceDate)}
                      {invoice.author ? ` · ${invoice.author}` : ""}
                      {invoice.notes ? ` · ${invoice.notes}` : ""}
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-col items-end gap-0.5 text-xs">
                    <span className="text-muted">
                      Total <span className="font-semibold text-ink tabular-nums">{formatPaise(invoice.totalPaise)}</span>
                    </span>
                    <span className="text-muted">
                      Paid <span className="font-semibold text-ink tabular-nums">{formatPaise(invoice.paidPaise)}</span>
                    </span>
                    <span className={cn(invoice.balancePaise > 0 ? "text-amber-700" : "text-muted")}>
                      Balance{" "}
                      <span className="font-semibold tabular-nums">
                        {formatPaise(invoice.balancePaise)}
                      </span>
                    </span>
                  </div>
                </div>

                {/* Line items */}
                <details className="mt-3">
                  <summary className="cursor-pointer text-xs font-medium text-primary">
                    Line items ({invoice.items.length})
                  </summary>
                  <ul className="mt-2 divide-y divide-line-soft overflow-hidden rounded-lg border border-line">
                    {invoice.items.map((item) => (
                      <li
                        key={item.id}
                        className="flex items-center justify-between gap-3 bg-white px-3 py-2 text-xs"
                      >
                        <span className="min-w-0 flex-1 truncate text-ink" title={item.description}>
                          {item.description}
                        </span>
                        <span className="shrink-0 text-muted tabular-nums">
                          {item.quantity} × {formatPaise(item.unitPricePaise)}
                        </span>
                        <span className="w-24 shrink-0 text-right font-semibold text-ink tabular-nums">
                          {formatPaise(item.amountPaise)}
                        </span>
                      </li>
                    ))}
                  </ul>
                </details>

                {/* Payments */}
                {invoice.payments.length > 0 ? (
                  <details className="mt-2">
                    <summary className="cursor-pointer text-xs font-medium text-primary">
                      Payments ({invoice.payments.length})
                    </summary>
                    <ul className="mt-2 space-y-1.5">
                      {invoice.payments.map((payment) => (
                        <li
                          key={payment.id}
                          className={cn(
                            "flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line-soft bg-line-soft/40 px-3 py-2 text-xs",
                            payment.voidedAt && "opacity-60",
                          )}
                        >
                          <span className={cn("text-ink", payment.voidedAt && "line-through")}>
                            {formatClinicDateKey(payment.paidAt)} · {METHOD_LABELS[payment.method]} ·{" "}
                            <span className="font-semibold tabular-nums">
                              {formatPaise(payment.amountPaise)}
                            </span>
                          </span>
                          <span className="flex items-center gap-2 text-muted">
                            {payment.kind === "CORRECTION" ? (
                              <span className="rounded-full border border-primary/25 bg-mint px-2 py-0.5 text-[10px] font-semibold text-primary-deep">
                                Correction
                              </span>
                            ) : null}
                            {payment.voidedAt ? (
                              <span className="rounded-full border border-line bg-white px-2 py-0.5 text-[10px] font-semibold text-muted">
                                Corrected
                              </span>
                            ) : null}
                            {payment.note ? <span title={payment.note}>· {payment.note}</span> : null}
                            <span>{payment.actor ?? "Former staff member"}</span>
                            {invoice.status !== "VOID" && !payment.voidedAt ? (
                              <button
                                type="button"
                                className="font-medium text-primary hover:underline"
                                onClick={() =>
                                  setDialog({ kind: "payment", invoice, corrects: payment })
                                }
                              >
                                Correct
                              </button>
                            ) : null}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </details>
                ) : null}

                {/* Actions */}
                <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-line-soft pt-2.5">
                  <p className="text-xs text-muted">
                    {invoice.payments.length === 0
                      ? "No payments recorded"
                      : `Last updated ${formatClinicDate(invoice.updatedAt, timezone)}`}
                  </p>
                  <div className="flex items-center gap-2">
                    {invoice.status !== "VOID" && invoice.balancePaise > 0 ? (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => setDialog({ kind: "payment", invoice })}
                      >
                        <Wallet aria-hidden="true" className="size-4" />
                        Record payment
                      </Button>
                    ) : null}
                    {invoice.status !== "VOID" && invoice.paidPaise === 0 ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setDialog({ kind: "void", invoice })}
                      >
                        <Ban aria-hidden="true" className="size-4" />
                        Void
                      </Button>
                    ) : null}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      {dialog?.kind === "create" ? (
        <CreateInvoiceDialog
          patientId={patientId}
          onClose={() => setDialog(null)}
          onSaved={saved}
        />
      ) : null}

      {dialog?.kind === "payment" ? (
        <PaymentDialog
          invoice={dialog.invoice}
          corrects={dialog.corrects}
          onClose={() => setDialog(null)}
          onSaved={saved}
        />
      ) : null}

      {dialog?.kind === "void" ? (
        <VoidDialog
          invoice={dialog.invoice}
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
        <Receipt aria-hidden="true" className="size-4 text-primary" />
        Invoices &amp; payments
        <span className="font-normal text-muted">· Newest issued first</span>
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
 * Dialog shell
 * ------------------------------------------------------------------ */

function DialogFrame({
  title,
  subtitle,
  icon,
  onClose,
  children,
  footer,
  wide = false,
}: {
  title: string;
  subtitle: string;
  icon: React.ReactNode;
  onClose: () => void;
  children: React.ReactNode;
  footer: React.ReactNode;
  wide?: boolean;
}) {
  return (
    <div
      className="fixed inset-0 z-[70] flex items-end justify-center bg-ink/50 backdrop-blur-sm sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={onClose}
    >
      <div
        className={cn(
          "flex max-h-[92vh] w-full flex-col overflow-hidden rounded-t-2xl bg-white shadow-lift sm:rounded-2xl",
          wide ? "max-w-2xl" : "max-w-lg",
        )}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3 border-b border-line px-5 py-4">
          <div className="min-w-0">
            <h2 className="flex items-center gap-2 text-base font-semibold text-ink">
              {icon}
              {title}
            </h2>
            <p className="mt-0.5 truncate text-sm text-muted">{subtitle}</p>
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
        {children}
        <div className="flex items-center justify-end gap-2 border-t border-line px-5 py-4">{footer}</div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Create invoice
 * ------------------------------------------------------------------ */

type DraftLine = { key: number; description: string; quantity: string; unitRupees: string };

let lineSeq = 0;

function CreateInvoiceDialog({
  patientId,
  onClose,
  onSaved,
}: {
  patientId: string;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const [invoiceDate, setInvoiceDate] = useState(todayKey());
  const [notes, setNotes] = useState("");
  const [lines, setLines] = useState<DraftLine[]>([
    { key: lineSeq++, description: "", quantity: "1", unitRupees: "" },
  ]);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});

  const linePaise = (line: DraftLine): number | null => {
    const quantity = Number(line.quantity);
    const unit = rupeesToPaise(line.unitRupees);
    if (!Number.isInteger(quantity) || quantity < 1 || unit === null) return null;
    return quantity * unit;
  };

  const totalPaise = lines.reduce<number | null>((sum, line) => {
    const amount = linePaise(line);
    if (sum === null || amount === null) return null;
    return sum + amount;
  }, 0);

  const allValid =
    invoiceDate !== "" &&
    totalPaise !== null &&
    lines.every((line) => {
      const amount = linePaise(line);
      return line.description.trim() !== "" && amount !== null && amount > 0;
    });

  function updateLine(key: number, patch: Partial<DraftLine>) {
    setLines((previous) =>
      previous.map((line) => (line.key === key ? { ...line, ...patch } : line)),
    );
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !allValid || totalPaise === null) return;
    setBusy(true);
    setFormError(null);
    setFields({});
    try {
      await createPatientInvoice(patientId, {
        invoiceDate,
        ...(notes.trim() ? { notes: notes.trim() } : {}),
        items: lines.map((line) => ({
          description: line.description.trim(),
          quantity: Number(line.quantity),
          unitPricePaise: rupeesToPaise(line.unitRupees) ?? 0,
        })),
      });
      onSaved("Invoice created.");
    } catch (error) {
      if (error instanceof ApiClientError) {
        setFormError(error.fields ? null : error.message);
        setFields(error.fields ?? {});
      } else {
        setFormError("Could not create the invoice. Please try again.");
      }
      setBusy(false);
    }
  }

  return (
    <DialogFrame
      title="New invoice"
      subtitle="Line items only — the total is computed on the server."
      icon={<Receipt aria-hidden="true" className="size-5 text-primary" />}
      onClose={onClose}
      wide
      footer={
        <>
          <Button type="button" variant="ghost" size="sm" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            type="submit"
            size="sm"
            disabled={busy || !allValid}
            aria-busy={busy}
            form="create-invoice-form"
          >
            {busy ? <LoaderCircle aria-hidden="true" className="size-4 animate-spin" /> : null}
            Create invoice
          </Button>
        </>
      }
    >
      <form id="create-invoice-form" onSubmit={handleSubmit} className="flex-1 overflow-y-auto px-5 py-4">
        <div className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <FieldLabel htmlFor="invoice-date" required>
                Invoice date
              </FieldLabel>
              <Input
                id="invoice-date"
                type="date"
                value={invoiceDate}
                onChange={(event) => setInvoiceDate(event.target.value)}
              />
              {fields.invoiceDate ? (
                <FieldError id="invoice-date-error">{fields.invoiceDate}</FieldError>
              ) : null}
            </div>
            <div>
              <FieldLabel htmlFor="invoice-notes">Notes</FieldLabel>
              <Input
                id="invoice-notes"
                value={notes}
                onChange={(event) => setNotes(event.target.value)}
                placeholder="Optional note on the invoice"
                maxLength={5000}
              />
            </div>
          </div>

          <div>
            <div className="mb-2 flex items-center justify-between">
              <FieldLabel htmlFor={`line-desc-${lines[0]?.key ?? 0}`}>Line items</FieldLabel>
              <button
                type="button"
                className="flex items-center gap-1 text-xs font-medium text-primary hover:underline"
                onClick={() =>
                  setLines((previous) => [
                    ...previous,
                    { key: lineSeq++, description: "", quantity: "1", unitRupees: "" },
                  ])
                }
              >
                <Plus aria-hidden="true" className="size-3.5" />
                Add line
              </button>
            </div>

            <div className="space-y-3">
              {lines.map((line, index) => (
                <div
                  key={line.key}
                  className="rounded-xl border border-line bg-line-soft/40 p-3"
                >
                  <div className="flex items-start justify-between gap-2">
                    <span className="text-[11px] font-semibold uppercase tracking-wide text-muted">
                      Line {index + 1}
                    </span>
                    {lines.length > 1 ? (
                      <button
                        type="button"
                        aria-label={`Remove line ${index + 1}`}
                        className="text-muted hover:text-red-600"
                        onClick={() =>
                          setLines((previous) => previous.filter((item) => item.key !== line.key))
                        }
                      >
                        <X aria-hidden="true" className="size-3.5" />
                      </button>
                    ) : null}
                  </div>
                  <div className="mt-2 grid gap-3 sm:grid-cols-[1fr_5rem_7rem]">
                    <div>
                      <FieldLabel htmlFor={`line-desc-${line.key}`} required>
                        Description
                      </FieldLabel>
                      <Input
                        id={`line-desc-${line.key}`}
                        value={line.description}
                        onChange={(event) => updateLine(line.key, { description: event.target.value })}
                        placeholder="e.g. Zirconia crown 36"
                        maxLength={500}
                      />
                    </div>
                    <div>
                      <FieldLabel htmlFor={`line-qty-${line.key}`} required>
                        Qty
                      </FieldLabel>
                      <Input
                        id={`line-qty-${line.key}`}
                        type="number"
                        min={1}
                        step={1}
                        value={line.quantity}
                        onChange={(event) => updateLine(line.key, { quantity: event.target.value })}
                      />
                    </div>
                    <div>
                      <FieldLabel htmlFor={`line-price-${line.key}`} required>
                        Unit (₹)
                      </FieldLabel>
                      <Input
                        id={`line-price-${line.key}`}
                        type="number"
                        min={0}
                        step="0.01"
                        inputMode="decimal"
                        value={line.unitRupees}
                        onChange={(event) => updateLine(line.key, { unitRupees: event.target.value })}
                        placeholder="0"
                      />
                    </div>
                  </div>
                  <p className="mt-1.5 text-right text-xs text-muted tabular-nums">
                    Line total:{" "}
                    <span className="font-semibold text-ink">
                      {linePaise(line) === null ? "—" : formatPaise(linePaise(line) as number)}
                    </span>
                  </p>
                </div>
              ))}
            </div>

            <p className="mt-2 text-right text-sm text-ink">
              Invoice total:{" "}
              <span className="font-semibold tabular-nums">
                {totalPaise === null ? "—" : formatPaise(totalPaise)}
              </span>
            </p>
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
    </DialogFrame>
  );
}

/* ------------------------------------------------------------------ *
 * Record payment (also used for corrections)
 * ------------------------------------------------------------------ */

function PaymentDialog({
  invoice,
  corrects,
  onClose,
  onSaved,
}: {
  invoice: AdminInvoiceDetail;
  corrects?: AdminInvoicePayment;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const isCorrection = Boolean(corrects);
  const [amount, setAmount] = useState(
    corrects ? (corrects.amountPaise / 100).toString() : (invoice.balancePaise / 100).toString(),
  );
  const [paidAt, setPaidAt] = useState(corrects?.paidAt ?? todayKey());
  const [method, setMethod] = useState<PaymentMethodKey>(corrects?.method ?? "CASH");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const amountPaise = rupeesToPaise(amount);
  const canSubmit =
    amountPaise !== null &&
    amountPaise > 0 &&
    paidAt !== "" &&
    (!isCorrection || amountPaise <= invoice.totalPaise);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !canSubmit || amountPaise === null) return;
    setBusy(true);
    setFormError(null);
    try {
      await recordInvoicePayment(invoice.id, {
        amountPaise,
        paidAt,
        method,
        ...(note.trim() ? { note: note.trim() } : {}),
        ...(corrects ? { correctsId: corrects.id } : {}),
      });
      onSaved(
        isCorrection
          ? "Payment corrected — the original row is kept for the record."
          : "Payment recorded.",
      );
    } catch (error) {
      setFormError(
        error instanceof ApiClientError
          ? error.message
          : "Could not record the payment. Please try again.",
      );
      setBusy(false);
    }
  }

  return (
    <DialogFrame
      title={isCorrection ? "Correct payment" : "Record payment"}
      subtitle={`${invoice.invoiceNumber} · balance ${formatPaise(invoice.balancePaise)}`}
      icon={<Wallet aria-hidden="true" className="size-5 text-primary" />}
      onClose={onClose}
      footer={
        <>
          <Button type="button" variant="ghost" size="sm" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            type="submit"
            size="sm"
            disabled={busy || !canSubmit}
            aria-busy={busy}
            form="payment-form"
          >
            {busy ? <LoaderCircle aria-hidden="true" className="size-4 animate-spin" /> : null}
            {isCorrection ? "Save correction" : "Record payment"}
          </Button>
        </>
      }
    >
      <form id="payment-form" onSubmit={handleSubmit} className="space-y-4 px-5 py-4">
        {isCorrection ? (
          <p className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs leading-relaxed text-amber-700">
            This corrects the {formatPaise(corrects?.amountPaise ?? 0)} payment from{" "}
            {corrects ? formatClinicDateKey(corrects.paidAt) : ""}. The original row is
            marked voided and kept — the history is never rewritten.
          </p>
        ) : null}

        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <FieldLabel htmlFor="pay-amount" required>
              Amount (₹)
            </FieldLabel>
            <Input
              id="pay-amount"
              type="number"
              min="0.01"
              step="0.01"
              inputMode="decimal"
              value={amount}
              onChange={(event) => setAmount(event.target.value)}
            />
            {amountPaise !== null && amountPaise > invoice.balancePaise && !isCorrection ? (
              <FieldError id="pay-amount-error">
                Exceeds the balance due ({formatPaise(invoice.balancePaise)}).
              </FieldError>
            ) : null}
          </div>
          <div>
            <FieldLabel htmlFor="pay-date" required>
              Date received
            </FieldLabel>
            <Input
              id="pay-date"
              type="date"
              value={paidAt}
              onChange={(event) => setPaidAt(event.target.value)}
            />
          </div>
          <div>
            <FieldLabel htmlFor="pay-method" required>
              Method
            </FieldLabel>
            <Select
              id="pay-method"
              value={method}
              onChange={(event) => setMethod(event.target.value as PaymentMethodKey)}
            >
              <option value="CASH">Cash</option>
              <option value="UPI">UPI</option>
              <option value="CARD">Card</option>
              <option value="BANK_TRANSFER">Bank transfer</option>
              <option value="OTHER">Other</option>
            </Select>
          </div>
          <div>
            <FieldLabel htmlFor="pay-note">Note (optional)</FieldLabel>
            <Input
              id="pay-note"
              value={note}
              onChange={(event) => setNote(event.target.value)}
              placeholder="e.g. part payment"
              maxLength={1000}
            />
          </div>
        </div>

        {formError ? (
          <p role="alert" className="text-sm font-medium text-red-600">
            {formError}
          </p>
        ) : null}
      </form>
    </DialogFrame>
  );
}

/* ------------------------------------------------------------------ *
 * Void invoice (final — confirm explicitly)
 * ------------------------------------------------------------------ */

function VoidDialog({
  invoice,
  onClose,
  onSaved,
}: {
  invoice: AdminInvoiceDetail;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  async function handleVoid() {
    if (busy) return;
    setBusy(true);
    setFormError(null);
    try {
      await updateInvoice(invoice.id, { action: "void" });
      onSaved("Invoice voided.");
    } catch (error) {
      setFormError(
        error instanceof ApiClientError
          ? error.message
          : "Could not void the invoice. Please try again.",
      );
      setBusy(false);
    }
  }

  return (
    <DialogFrame
      title="Void invoice"
      subtitle={invoice.invoiceNumber}
      icon={<Ban aria-hidden="true" className="size-5 text-red-600" />}
      onClose={onClose}
      footer={
        <>
          <Button type="button" variant="ghost" size="sm" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            aria-busy={busy}
            className="border-red-200 text-red-600 hover:bg-red-50"
            onClick={() => void handleVoid()}
          >
            {busy ? <LoaderCircle aria-hidden="true" className="size-4 animate-spin" /> : null}
            Void invoice
          </Button>
        </>
      }
    >
      <div className="space-y-3 px-5 py-4 text-sm leading-relaxed text-ink">
        <p>
          Void <span className="font-mono font-semibold">{invoice.invoiceNumber}</span> (
          {formatPaise(invoice.totalPaise)})? This cannot be undone.
        </p>
        <p className="text-muted">
          The invoice stays in the list, marked Void, and is excluded from report
          totals. An invoice with payments recorded cannot be voided — correct the
          payments first.
        </p>
        {formError ? (
          <p role="alert" className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-red-700">
            {formError}
          </p>
        ) : null}
      </div>
    </DialogFrame>
  );
}
