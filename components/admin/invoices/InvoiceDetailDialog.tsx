"use client";

/**
 * Invoice detail (Modules 2–6) — the authoritative server view of ONE
 * invoice: both charge sections, the full summary (subtotal → balance),
 * the immutable payment history with corrections, plus the actions:
 * record payment, void, PDF preview, WhatsApp share and (for drafts)
 * continue editing.
 *
 * Every mutation refetches the invoice from the server — nothing is
 * trusted from local state — and bubbles `onChanged` so the history
 * list refreshes behind the dialog.
 */

import {
  Ban,
  FileText,
  LoaderCircle,
  MessageCircle,
  Pencil,
  RefreshCw,
  Wallet,
  X,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { FieldError, FieldLabel, Input, Select } from "@/components/ui/field";
import {
  ApiClientError,
  fetchAdminInvoice,
  recordInvoicePayment,
  updateInvoice,
  type AdminInvoiceDetail,
  type AdminInvoicePayment,
  type InvoiceStatusKey,
  type PaymentMethodKey,
} from "@/lib/client/admin";
import { formatClinicDateKey } from "@/lib/client/format";
import { cn } from "@/lib/utils";

import { InvoicePdfDialog } from "./InvoicePdfDialog";
import { InvoiceShareDialog } from "./InvoiceShareDialog";

type InvoiceDetailDialogProps = {
  invoiceId: string;
  /** Open the record-payment sub-dialog immediately (history "Pay"). */
  focusPayment?: boolean;
  onClose: () => void;
  /** The history list behind this dialog should refetch. */
  onChanged: () => void;
  onNotice: (message: string) => void;
  /** Draft → reopen the wizard prefilled. */
  onEditDraft: (invoiceId: string) => void;
};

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

function todayKey(): string {
  return new Date().toISOString().slice(0, 10);
}

export function InvoiceDetailDialog({
  invoiceId,
  focusPayment = false,
  onClose,
  onChanged,
  onNotice,
  onEditDraft,
}: InvoiceDetailDialogProps) {
  const [invoice, setInvoice] = useState<AdminInvoiceDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sub, setSub] = useState<
    | null
    | { kind: "payment"; corrects?: AdminInvoicePayment }
    | { kind: "void" }
    | { kind: "pdf" }
    | { kind: "share" }
  >(focusPayment ? { kind: "payment" } : null);

  const reload = useCallback(() => {
    setError(null);
    fetchAdminInvoice(invoiceId)
      .then(setInvoice)
      .catch((err: unknown) =>
        setError(
          err instanceof ApiClientError
            ? err.message
            : "Could not load the invoice. Please try again.",
        ),
      );
  }, [invoiceId]);

  useEffect(() => {
    const controller = new AbortController();
    fetchAdminInvoice(invoiceId, controller.signal)
      .then(setInvoice)
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        if (err instanceof DOMException && err.name === "AbortError") return;
        setError(
          err instanceof ApiClientError
            ? err.message
            : "Could not load the invoice. Please try again.",
        );
      });
    return () => controller.abort();
  }, [invoiceId]);

  const afterMutation = useCallback(
    (message: string) => {
      setSub(null);
      onNotice(message);
      onChanged();
      reload();
    },
    [onNotice, onChanged, reload],
  );

  return (
    <div
      className="fixed inset-0 z-[70] flex items-end justify-center bg-ink/50 backdrop-blur-sm sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Invoice detail"
      onClick={onClose}
    >
      <div
        className="flex max-h-[92vh] w-full max-w-3xl flex-col overflow-hidden rounded-t-2xl bg-white shadow-lift sm:rounded-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3 border-b border-line px-5 py-4">
          <div className="min-w-0">
            <h2 className="flex flex-wrap items-center gap-2 text-base font-semibold text-ink">
              <FileText aria-hidden="true" className="size-5 text-primary" />
              <span className="font-mono">{invoice?.invoiceNumber || "Invoice"}</span>
              {invoice ? (
                <span
                  className={cn(
                    "rounded-full border px-2.5 py-0.5 text-[11px] font-semibold",
                    STATUS_CLASSES[invoice.status],
                  )}
                >
                  {STATUS_LABELS[invoice.status]}
                </span>
              ) : null}
            </h2>
            <p className="mt-0.5 text-sm text-muted">
              {invoice
                ? `${invoice.patientName} · issued ${formatClinicDateKey(invoice.invoiceDate)}`
                : "Loading…"}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close invoice detail"
            className="flex size-9 items-center justify-center rounded-xl border border-line text-ink transition-colors hover:bg-line-soft"
          >
            <X aria-hidden="true" className="size-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4">
          {error ? (
            <div role="alert" className="flex flex-col items-center gap-3 py-10 text-center">
              <RefreshCw aria-hidden="true" className="size-7 text-muted" />
              <p className="text-sm text-muted">{error}</p>
              <Button variant="outline" size="sm" onClick={reload}>
                <RefreshCw aria-hidden="true" className="size-4" />
                Try again
              </Button>
            </div>
          ) : !invoice ? (
            <div aria-busy="true" className="animate-pulse space-y-3 py-4">
              <div className="h-5 w-48 rounded bg-line-soft" />
              <div className="h-32 rounded-xl bg-line-soft" />
              <div className="h-24 rounded-xl bg-line-soft" />
            </div>
          ) : (
            <InvoiceBody invoice={invoice} />
          )}
        </div>

        {invoice ? (
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line px-5 py-4">
            <Button type="button" variant="ghost" size="sm" onClick={onClose}>
              Close
            </Button>
            {invoice.status === "DRAFT" ? (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => onEditDraft(invoice.id)}
                >
                  <Pencil aria-hidden="true" className="size-4" />
                  Continue editing
                </Button>
                {invoice.paidPaise === 0 ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="text-red-600 hover:bg-red-50"
                    onClick={() => setSub({ kind: "void" })}
                  >
                    <Ban aria-hidden="true" className="size-4" />
                    Void draft
                  </Button>
                ) : null}
              </>
            ) : null}
            {invoice.status !== "DRAFT" && invoice.status !== "VOID" ? (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setSub({ kind: "share" })}
                >
                  <MessageCircle aria-hidden="true" className="size-4" />
                  WhatsApp
                </Button>
                {invoice.balancePaise > 0 ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setSub({ kind: "payment" })}
                  >
                    <Wallet aria-hidden="true" className="size-4" />
                    Record payment
                  </Button>
                ) : null}
                {invoice.paidPaise === 0 ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="text-red-600 hover:bg-red-50"
                    onClick={() => setSub({ kind: "void" })}
                  >
                    <Ban aria-hidden="true" className="size-4" />
                    Void
                  </Button>
                ) : null}
              </>
            ) : null}
            <Button
              type="button"
              size="sm"
              onClick={() => setSub({ kind: "pdf" })}
              disabled={!invoice}
            >
              <FileText aria-hidden="true" className="size-4" />
              PDF
            </Button>
          </div>
        ) : null}

        {sub?.kind === "payment" && invoice ? (
          <PaymentDialog
            invoice={invoice}
            corrects={sub.corrects}
            onClose={() => setSub(null)}
            onSaved={afterMutation}
          />
        ) : null}
        {sub?.kind === "void" && invoice ? (
          <VoidDialog
            invoice={invoice}
            onClose={() => setSub(null)}
            onSaved={afterMutation}
          />
        ) : null}
        {sub?.kind === "pdf" && invoice ? (
          <InvoicePdfDialog
            invoiceId={invoice.id}
            invoiceNumber={invoice.invoiceNumber}
            onClose={() => setSub(null)}
          />
        ) : null}
        {sub?.kind === "share" && invoice ? (
          <InvoiceShareDialog
            invoiceId={invoice.id}
            invoiceNumber={invoice.invoiceNumber}
            onClose={() => setSub(null)}
          />
        ) : null}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Body — sections + summary + payment history
 * ------------------------------------------------------------------ */

function InvoiceBody({ invoice }: { invoice: AdminInvoiceDetail }) {
  const labLines = invoice.items.filter((item) => item.kind === "LAB");
  const dentistLines = invoice.items.filter((item) => item.kind === "DENTIST");
  const discountLabel =
    invoice.discountType === "PERCENT"
      ? `Discount (${(invoice.discountValue / 100).toFixed(2).replace(/\.00$/, "")}%)`
      : "Discount";
  const paymentsReceived = invoice.payments
    .filter((payment) => !payment.voidedAt)
    .reduce((sum, payment) => sum + payment.amountPaise, 0);

  return (
    <div className="space-y-4">
      {/* Patient / doctor */}
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="rounded-xl bg-surface p-3.5">
          <p className="text-[11px] uppercase tracking-wide text-muted">Patient</p>
          <p className="mt-1 text-sm font-semibold text-ink">{invoice.patientName}</p>
          <p className="text-xs text-muted">{invoice.patientPhone}</p>
        </div>
        <div className="rounded-xl bg-surface p-3.5">
          <p className="text-[11px] uppercase tracking-wide text-muted">Treating doctor</p>
          <p className="mt-1 text-sm font-semibold text-ink">
            {invoice.doctorName ?? "—"}
            {invoice.doctorQualifications ? (
              <span className="font-normal text-muted">, {invoice.doctorQualifications}</span>
            ) : null}
          </p>
          {invoice.author ? (
            <p className="text-xs text-muted">Created by {invoice.author}</p>
          ) : null}
        </div>
      </div>

      {/* Laboratory charges */}
      {labLines.length > 0 ? (
        <div>
          <h3 className="rounded-t-xl border-y border-primary-soft bg-mint px-4 py-2 text-sm font-bold text-primary-deep">
            Laboratory Charges
          </h3>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[560px] text-left text-sm">
              <thead>
                <tr className="bg-primary text-white">
                  <th className="px-3 py-2 font-semibold">Description</th>
                  <th className="px-3 py-2 font-semibold">Tooth No.</th>
                  <th className="px-3 py-2 font-semibold">Lab Name</th>
                  <th className="px-3 py-2 text-right font-semibold">Qty</th>
                  <th className="px-3 py-2 text-right font-semibold">Rate</th>
                  <th className="px-3 py-2 text-right font-semibold">Amount</th>
                </tr>
              </thead>
              <tbody>
                {labLines.map((line) => (
                  <tr key={line.id} className="border-b border-line">
                    <td className="px-3 py-2 text-ink">{line.description}</td>
                    <td className="px-3 py-2 text-muted">{line.toothNumber ?? "—"}</td>
                    <td className="px-3 py-2 text-muted">{line.labName ?? "—"}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{line.quantity}</td>
                    <td className="px-3 py-2 text-right tabular-nums">
                      {formatPaise(line.unitPricePaise)}
                    </td>
                    <td className="px-3 py-2 text-right font-medium tabular-nums">
                      {formatPaise(line.amountPaise)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}

      {/* Dentist / hospital charges */}
      {dentistLines.length > 0 ? (
        <div>
          <h3 className="rounded-t-xl border-y border-primary-soft bg-mint px-4 py-2 text-sm font-bold text-primary-deep">
            Dentist / Hospital Charges
          </h3>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[480px] text-left text-sm">
              <thead>
                <tr className="bg-primary text-white">
                  <th className="px-3 py-2 font-semibold">Description</th>
                  <th className="px-3 py-2 text-right font-semibold">Qty</th>
                  <th className="px-3 py-2 text-right font-semibold">Rate</th>
                  <th className="px-3 py-2 text-right font-semibold">Amount</th>
                </tr>
              </thead>
              <tbody>
                {dentistLines.map((line) => (
                  <tr key={line.id} className="border-b border-line">
                    <td className="px-3 py-2 text-ink">{line.description}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{line.quantity}</td>
                    <td className="px-3 py-2 text-right tabular-nums">
                      {formatPaise(line.unitPricePaise)}
                    </td>
                    <td className="px-3 py-2 text-right font-medium tabular-nums">
                      {formatPaise(line.amountPaise)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}

      {invoice.notes ? (
        <p className="rounded-xl border border-line bg-surface px-4 py-3 text-sm leading-relaxed text-ink">
          <span className="font-medium">Notes:</span> {invoice.notes}
        </p>
      ) : null}

      {/* Summary — server-computed values, never re-derived here */}
      <div className="flex justify-end">
        <div className="w-full max-w-sm overflow-hidden rounded-xl border border-line text-sm">
          <SummaryRow label="Subtotal" value={formatPaise(invoice.subtotalPaise)} />
          {invoice.discountPaise > 0 ? (
            <SummaryRow
              label={discountLabel}
              value={`− ${formatPaise(invoice.discountPaise)}`}
              tinted
            />
          ) : null}
          {invoice.previousOutstandingPaise > 0 ? (
            <SummaryRow
              label="Previous Outstanding"
              value={formatPaise(invoice.previousOutstandingPaise)}
            />
          ) : null}
          <SummaryRow
            label="Grand Total"
            value={formatPaise(invoice.totalPaise)}
            strong
          />
          <SummaryRow
            label="Advance Payment"
            value={`− ${formatPaise(invoice.advancePaise)}`}
            tinted
          />
          {paymentsReceived > 0 ? (
            <SummaryRow label="Payments Received" value={`− ${formatPaise(paymentsReceived)}`} />
          ) : null}
          <SummaryRow
            label="Balance Due"
            value={formatPaise(invoice.balancePaise)}
            strong
            deep
          />
        </div>
      </div>

      {/* Payment history — immutable rows */}
      <div>
        <h3 className="text-sm font-bold text-ink">Payments ({invoice.payments.length})</h3>
        {invoice.payments.length === 0 ? (
          <p className="mt-2 text-sm text-muted">No payments recorded yet.</p>
        ) : (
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
                <span className="flex flex-wrap items-center gap-2 text-muted">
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
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function SummaryRow({
  label,
  value,
  tinted,
  strong,
  deep,
}: {
  label: string;
  value: string;
  tinted?: boolean;
  strong?: boolean;
  deep?: boolean;
}) {
  if (strong) {
    return (
      <div
        className={cn(
          "flex justify-between px-4 py-2.5 font-bold text-white",
          deep ? "bg-primary-deep" : "bg-primary",
        )}
      >
        <span>{label}</span>
        <span className="tabular-nums">{value}</span>
      </div>
    );
  }
  return (
    <div
      className={cn(
        "flex justify-between px-4 py-2",
        tinted ? "bg-mint" : "bg-white",
        strong ? "font-semibold" : "",
      )}
    >
      <span className={tinted ? "text-ink" : "text-muted"}>{label}</span>
      <span className="font-medium tabular-nums text-ink">{value}</span>
    </div>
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
  const canSubmit = amountPaise !== null && amountPaise > 0 && paidAt !== "";

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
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

  const payable = Math.max(0, invoice.totalPaise - invoice.advancePaise - invoice.paidPaise);

  return (
    <div
      className="fixed inset-0 z-[80] flex items-end justify-center bg-ink/50 backdrop-blur-sm sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label={isCorrection ? "Correct payment" : "Record payment"}
      onClick={onClose}
    >
      <div
        className="flex w-full max-w-md flex-col overflow-hidden rounded-t-2xl bg-white shadow-lift sm:rounded-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3 border-b border-line px-5 py-4">
          <div>
            <h2 className="text-base font-semibold text-ink">
              {isCorrection ? "Correct payment" : "Record payment"}
            </h2>
            <p className="mt-0.5 text-sm text-muted">
              {invoice.invoiceNumber} · balance {formatPaise(invoice.balancePaise)}
            </p>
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
          {isCorrection ? (
            <p className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs leading-relaxed text-amber-700">
              This corrects the {formatPaise(corrects?.amountPaise ?? 0)} payment from{" "}
              {corrects ? formatClinicDateKey(corrects.paidAt) : ""}. The original row is
              marked voided and kept — the money history is never rewritten.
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
              {amountPaise !== null && amountPaise > payable ? (
                <FieldError id="pay-amount-error">
                  Exceeds the payable balance ({formatPaise(payable)}).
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

          <div className="flex items-center justify-end gap-2 border-t border-line-soft pt-3">
            <Button type="button" variant="ghost" size="sm" onClick={onClose} disabled={busy}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={busy || !canSubmit} aria-busy={busy}>
              {busy ? <LoaderCircle aria-hidden="true" className="size-4 animate-spin" /> : null}
              {isCorrection ? "Save correction" : "Record payment"}
            </Button>
          </div>
        </form>
      </div>
    </div>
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
      onSaved("Invoice voided — lab samples on it are billable again.");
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
    <div
      className="fixed inset-0 z-[80] flex items-end justify-center bg-ink/50 backdrop-blur-sm sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Void invoice"
      onClick={onClose}
    >
      <div
        className="flex w-full max-w-md flex-col overflow-hidden rounded-t-2xl bg-white shadow-lift sm:rounded-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3 border-b border-line px-5 py-4">
          <div>
            <h2 className="text-base font-semibold text-ink">Void invoice</h2>
            <p className="mt-0.5 font-mono text-sm text-muted">{invoice.invoiceNumber}</p>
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

        <div className="space-y-3 px-5 py-4 text-sm leading-relaxed text-ink">
          <p>
            Void <span className="font-mono font-semibold">{invoice.invoiceNumber}</span> (
            {formatPaise(invoice.totalPaise)})? This cannot be undone.
          </p>
          <p className="text-muted">
            The invoice stays in the list, marked Void, and leaves report totals. Lab
            samples billed on it become billable again (their snapshots are kept). An
            invoice with payments recorded cannot be voided — correct the payments first.
          </p>
          {formError ? (
            <p role="alert" className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-red-700">
              {formError}
            </p>
          ) : null}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-line px-5 py-4">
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
        </div>
      </div>
    </div>
  );
}
