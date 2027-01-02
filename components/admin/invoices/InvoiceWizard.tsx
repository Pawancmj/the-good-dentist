"use client";

/**
 * Invoice wizard (Modules 2–4) — the 10-step billing workflow in six
 * screens: patient → details → lab charges → dentist charges → adjust →
 * review/generate.
 *
 * Design rules:
 *  - Every TOTAL shown here is an ESTIMATE computed from the same rules
 *    as the server; the server recomputes all of them on save/generate
 *    and its response is the source of truth (no client-sent totals).
 *  - Lab charges are picked from the patient's UNBILLED samples only;
 *    already-billed samples are listed read-only (one invoice per
 *    sample). The per-invoice rate is editable and NEVER written back
 *    to the original lab cost.
 *  - `previousOutstanding` in the estimate mirrors the server rule:
 *    Σ max(0, total − advance − paid) over the patient's other
 *    finalised invoices (drafts and voids excluded, this draft's own
 *    draft excluded).
 *  - Save as draft reserves the TGD-YYYY-NNNN number and keeps the
 *    invoice out of reports/payments; Generate finalises DRAFT → UNPAID.
 *  - A new invoice generates by saving a draft first (two calls) so the
 *    number is allocated exactly once, in a transaction, as designed.
 */

import {
  ArrowLeft,
  ArrowRight,
  Check,
  LoaderCircle,
  Plus,
  Receipt,
  Save,
  Search,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { FieldError, FieldLabel, Input, Select, Textarea } from "@/components/ui/field";
import {
  ApiClientError,
  createDraftInvoice,
  fetchAdminInvoice,
  fetchAdminPatient,
  fetchAdminPatients,
  fetchEligibleLabWork,
  fetchInvoiceDoctors,
  fetchPatientInvoices,
  generateDraftInvoice,
  saveDraftInvoice,
  type AdminInvoiceDetail,
  type AdminPatientListItem,
  type AdminPatientProfile,
  type AlreadyInvoicedLabSample,
  type EligibleLabSample,
  type InvoiceDiscountTypeKey,
  type InvoiceDoctorOption,
  type InvoiceWizardPayload,
} from "@/lib/client/admin";
import { cn } from "@/lib/utils";

type InvoiceWizardProps = {
  /** Editing an existing draft — prefilled, stays a draft on save. */
  draftId?: string;
  /** Patient preselected (patient-profile tab reuse) — fetches their
   *  info, outstanding and billable lab work on open. */
  initialPatientId?: string;
  onClose: () => void;
  onSaved: (invoice: AdminInvoiceDetail, message: string) => void;
};

const STEPS = [
  "Patient",
  "Details",
  "Lab charges",
  "Dentist charges",
  "Adjust",
  "Review",
] as const;

type DentistLine = { key: number; description: string; qty: string; rate: string };

let lineSeq = 0;

/** ₹ input → integer paise (two decimals, rounded — never a float stored). */
function rupeesToPaise(value: string): number | null {
  const trimmed = value.trim();
  if (trimmed === "") return 0;
  const rupees = Number(trimmed);
  if (!Number.isFinite(rupees) || rupees < 0) return null;
  return Math.round(rupees * 100);
}

function formatPaise(paise: number): string {
  return `₹${(paise / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
}

function todayKey(): string {
  return new Date().toISOString().slice(0, 10);
}

/** One lab line's state in the selection table. */
type LabSelection = { checked: boolean; qty: string; rate: string };

export function InvoiceWizard({
  draftId,
  initialPatientId,
  onClose,
  onSaved,
}: InvoiceWizardProps) {
  const isDraftEdit = Boolean(draftId);

  const [step, setStep] = useState(1);
  const [maxStep, setMaxStep] = useState(1);

  /* Patient */
  const [patientId, setPatientId] = useState(initialPatientId ?? "");
  const [patientQuery, setPatientQuery] = useState("");
  /** Search results keyed to the query they answered — no sync resets. */
  const [results, setResults] = useState<{
    query: string;
    patients: AdminPatientListItem[];
  } | null>(null);
  /** Profile + invoices keyed to the patient they describe, so a stale
   *  fetch can never render under the wrong patient. */
  const [profile, setProfile] = useState<{
    patientId: string;
    info: AdminPatientProfile | null;
    invoices: AdminInvoiceDetail[];
  } | null>(null);
  /** Billable lab work keyed to its patient (null = still loading). */
  const [labWork, setLabWork] = useState<{
    patientId: string;
    eligible: EligibleLabSample[];
    invoiced: AlreadyInvoicedLabSample[];
  } | null>(null);

  /* Details */
  const [doctors, setDoctors] = useState<InvoiceDoctorOption[] | null>(null);
  const [invoiceDate, setInvoiceDate] = useState(todayKey());
  const [doctorId, setDoctorId] = useState("");
  const [notes, setNotes] = useState("");

  /* Lab charges */
  const [labSel, setLabSel] = useState<Record<string, LabSelection>>({});

  /* Dentist charges */
  const [dentistLines, setDentistLines] = useState<DentistLine[]>([
    { key: lineSeq++, description: "", qty: "1", rate: "" },
  ]);

  /* Adjust */
  const [discountType, setDiscountType] = useState<InvoiceDiscountTypeKey>("NONE");
  const [discountInput, setDiscountInput] = useState("");
  const [advance, setAdvance] = useState("");

  /* Submission */
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});

  /* ---------------- data loading ---------------- */

  // Active doctors once per open.
  useEffect(() => {
    const controller = new AbortController();
    fetchInvoiceDoctors(controller.signal)
      .then(setDoctors)
      .catch(() => setDoctors([]));
    return () => controller.abort();
  }, []);

  // Debounced patient search (create flow only). Every setState lives in
  // a timer/async callback — never sync in the effect body.
  useEffect(() => {
    if (isDraftEdit || patientId) return;
    const query = patientQuery.trim();
    if (query.length === 0 || results?.query === query) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      fetchAdminPatients({ q: query, pageSize: 8 }, controller.signal)
        .then((result) => {
          if (controller.signal.aborted) return;
          setResults({ query, patients: result.patients });
        })
        .catch(() => {
          if (controller.signal.aborted) return;
          setResults({ query, patients: [] });
        });
    }, 300);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [patientQuery, patientId, isDraftEdit, results]);

  // When a NEW patient is chosen: auto-fetch their info, outstanding
  // invoices (estimate + last-doctor preselect) and billable lab work.
  // Results are keyed by patientId; loading states are DERIVED from the
  // key mismatch, so nothing resets synchronously here.
  useEffect(() => {
    if (!patientId || isDraftEdit) return;
    const controller = new AbortController();
    Promise.all([
      fetchAdminPatient(patientId, controller.signal),
      fetchPatientInvoices(patientId, controller.signal),
      fetchEligibleLabWork(patientId, undefined, controller.signal),
    ])
      .then(([info, invoices, lab]) => {
        if (controller.signal.aborted) return;
        setProfile({ patientId, info, invoices });
        setLabWork({ patientId, eligible: lab.eligible, invoiced: lab.invoiced });
        setLabSel({});
        // Auto-fetch doctor: the treating doctor of the newest finalised
        // invoice, so follow-up bills keep the same clinician.
        const prior = invoices.find(
          (invoice) => invoice.doctorId && invoice.status !== "DRAFT" && invoice.status !== "VOID",
        );
        if (prior?.doctorId) setDoctorId(prior.doctorId);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setProfile({ patientId, info: null, invoices: [] });
        setLabWork({ patientId, eligible: [], invoiced: [] });
        setLabSel({});
      });
    return () => controller.abort();
  }, [patientId, isDraftEdit]);

  // Draft edit: prefill EVERYTHING from the stored draft.
  useEffect(() => {
    if (!draftId) return;
    const controller = new AbortController();
    Promise.all([
      fetchAdminInvoice(draftId, controller.signal),
      fetchInvoiceDoctors(controller.signal).catch(() => [] as InvoiceDoctorOption[]),
    ])
      .then(([invoice, doctorList]) => {
        if (controller.signal.aborted) return;
        setDoctors(doctorList);
        setPatientId(invoice.patientId);
        setInvoiceDate(invoice.invoiceDate);
        setDoctorId(invoice.doctorId ?? "");
        setNotes(invoice.notes ?? "");
        setDiscountType(invoice.discountType);
        setDiscountInput(
          invoice.discountType === "NONE"
            ? ""
            : invoice.discountType === "PERCENT"
              ? (invoice.discountValue / 100).toString()
              : (invoice.discountValue / 100).toString(),
        );
        setAdvance((invoice.advancePaise / 100).toString());

        const selection: Record<string, LabSelection> = {};
        const dentist: DentistLine[] = [];
        for (const item of invoice.items) {
          if (item.kind === "LAB" && item.labWorkId) {
            selection[item.labWorkId] = {
              checked: true,
              qty: String(item.quantity),
              rate: (item.unitPricePaise / 100).toString(),
            };
          } else if (item.kind === "DENTIST") {
            dentist.push({
              key: lineSeq++,
              description: item.description,
              qty: String(item.quantity),
              rate: (item.unitPricePaise / 100).toString(),
            });
          }
        }
        setLabSel(selection);
        setDentistLines(
          dentist.length > 0
            ? dentist
            : [{ key: lineSeq++, description: "", qty: "1", rate: "" }],
        );

        return Promise.all([
          fetchAdminPatient(invoice.patientId, controller.signal),
          fetchPatientInvoices(invoice.patientId, controller.signal),
          fetchEligibleLabWork(invoice.patientId, invoice.id, controller.signal),
        ]);
      })
      .then((more) => {
        if (controller.signal.aborted || !more) return;
        const [info, invoices, lab] = more;
        const pid = info.patient.id;
        setProfile({ patientId: pid, info, invoices });
        setLabWork({ patientId: pid, eligible: lab.eligible, invoiced: lab.invoiced });
      })
      .catch(() => {
        if (!controller.signal.aborted) setFormError("Could not load this draft — close and retry.");
      });
    return () => controller.abort();
  }, [draftId]);

  /* ---------------- derived views (keyed state) ---------------- */

  const trimmedQuery = patientQuery.trim();
  /** Results only when they answer the CURRENT query — otherwise null,
   *  which both drives the skeleton and prevents stale-list flashes. */
  const patientResults = results && results.query === trimmedQuery ? results.patients : null;
  const searching = trimmedQuery.length > 0 && patientResults === null;
  /** Profile/invoices only while they belong to the chosen patient. */
  const activeProfile = profile && profile.patientId === patientId ? profile : null;
  const patientInfo = activeProfile?.info ?? null;
  const patientInvoices = activeProfile?.invoices ?? [];
  /** Lab step shows a skeleton until THIS patient's work arrives. */
  const eligible = labWork && labWork.patientId === patientId ? labWork.eligible : null;
  const invoiced = labWork && labWork.patientId === patientId ? labWork.invoiced : [];

  /* ---------------- derived (estimate) ---------------- */

  const labLines = Object.entries(labSel)
    .filter(([, sel]) => sel.checked)
    .map(([labWorkId, sel]) => ({
      labWorkId,
      quantity: Number(sel.qty),
      unitPricePaise: rupeesToPaise(sel.rate) ?? 0,
      valid:
        Number.isInteger(Number(sel.qty)) &&
        Number(sel.qty) >= 1 &&
        rupeesToPaise(sel.rate) !== null,
    }));

  const filledDentist = dentistLines.filter(
    (line) => line.description.trim() !== "" || line.rate.trim() !== "",
  );

  const dentistPayload = filledDentist.map((line) => ({
    description: line.description.trim(),
    quantity: Number(line.qty),
    unitPricePaise: rupeesToPaise(line.rate) ?? 0,
    valid:
      line.description.trim() !== "" &&
      Number.isInteger(Number(line.qty)) &&
      Number(line.qty) >= 1 &&
      (rupeesToPaise(line.rate) ?? null) !== null,
  }));

  const labSubtotalPaise = labLines.reduce(
    (sum, line) => sum + (line.valid ? line.quantity * line.unitPricePaise : 0),
    0,
  );
  const dentistSubtotalPaise = dentistPayload.reduce(
    (sum, line) => sum + (line.valid ? line.quantity * line.unitPricePaise : 0),
    0,
  );
  const subtotalPaise = labSubtotalPaise + dentistSubtotalPaise;

  // Discount estimate — identical rules to the server's computeInvoiceTotals.
  let discountPaise = 0;
  if (discountType === "PERCENT") {
    const bps = Math.round((Number(discountInput) || 0) * 100);
    discountPaise = Math.round((subtotalPaise * Math.max(0, Math.min(bps, 10_000))) / 10_000);
  } else if (discountType === "FIXED") {
    discountPaise = rupeesToPaise(discountInput) ?? 0;
  }
  discountPaise = Math.max(0, Math.min(discountPaise, subtotalPaise));

  // Previous outstanding — mirrors computePreviousOutstanding (server).
  const outstandingPaise = patientInvoices
    .filter(
      (invoice) =>
        invoice.status !== "DRAFT" &&
        invoice.status !== "VOID" &&
        invoice.id !== draftId,
    )
    .reduce(
      (sum, invoice) =>
        sum + Math.max(0, invoice.totalPaise - invoice.advancePaise - invoice.paidPaise),
      0,
    );

  const advancePaise = rupeesToPaise(advance) ?? 0;
  const grandTotalPaise =
    Math.max(0, subtotalPaise - discountPaise) + Math.max(0, outstandingPaise);
  const remainingPaise = Math.max(0, grandTotalPaise - advancePaise);

  const selectedLabCount = labLines.length;
  const validLineCount =
    labLines.filter((line) => line.valid).length + dentistPayload.filter((l) => l.valid).length;

  /* ---------------- validation + payload ---------------- */

  function buildPayload(): InvoiceWizardPayload | { error: string } {
    if (!patientId) return { error: "Choose a patient first." };
    if (!invoiceDate) return { error: "Choose an invoice date." };

    const badLab = labLines.find((line) => !line.valid);
    if (badLab) return { error: "Every selected lab line needs a whole quantity and a valid rate." };

    const partial = filledDentist.findIndex((_, index) => !dentistPayload[index].valid);
    if (partial >= 0) {
      return {
        error: `Dentist charge ${partial + 1} is incomplete — fill in its description, quantity and rate, or remove it.`,
      };
    }

    if (discountType === "PERCENT") {
      const bps = Math.round((Number(discountInput) || 0) * 100);
      if (!Number.isFinite(bps) || bps < 0 || bps > 10_000) {
        return { error: "A percentage discount must be between 0% and 100%." };
      }
    }
    if (discountType === "FIXED" && (rupeesToPaise(discountInput) ?? null) === null) {
      return { error: "Enter a valid discount amount." };
    }
    if ((rupeesToPaise(advance) ?? null) === null) {
      return { error: "Enter a valid advance amount." };
    }
    if (validLineCount < 1) return { error: "Add at least one line item (lab or dentist)." };

    const discountValue =
      discountType === "PERCENT"
        ? Math.round((Number(discountInput) || 0) * 100)
        : discountType === "FIXED"
          ? (rupeesToPaise(discountInput) ?? 0)
          : 0;

    return {
      patientId,
      invoiceDate,
      ...(doctorId ? { doctorId } : {}),
      notes: notes.trim() || null,
      discountType,
      discountValue,
      advancePaise: advancePaise,
      labItems: labLines
        .filter((line) => line.valid)
        .map((line) => ({
          labWorkId: line.labWorkId,
          quantity: line.quantity,
          unitPricePaise: line.unitPricePaise,
        })),
      dentistItems: dentistPayload
        .filter((line) => line.valid)
        .map(({ description, quantity, unitPricePaise }) => ({
          description,
          quantity,
          unitPricePaise,
        })),
    };
  }

  function goTo(next: number) {
    setStep(next);
    setMaxStep((previous) => Math.max(previous, next));
    setFormError(null);
    setFields({});
  }

  function handleNext() {
    if (step === 1 && !patientId) {
      setFormError("Choose a patient to continue.");
      return;
    }
    if (step === 2 && !invoiceDate) {
      setFormError("Choose an invoice date to continue.");
      return;
    }
    if (step === 5) {
      const check = buildPayload();
      if ("error" in check) {
        setFormError(check.error);
        return;
      }
    }
    goTo(Math.min(step + 1, STEPS.length));
  }

  async function persist(mode: "draft" | "generate") {
    if (busy) return;
    const payload = buildPayload();
    if ("error" in payload) {
      setFormError(payload.error);
      return;
    }
    setBusy(true);
    setFormError(null);
    setFields({});
    try {
      if (mode === "draft") {
        const invoice = draftId
          ? await saveDraftInvoice(draftId, payload)
          : await createDraftInvoice(payload);
        onSaved(invoice, draftId ? "Draft changes saved." : `Draft saved as ${invoice.invoiceNumber}.`);
        return;
      }
      // Generate: an existing draft finalises directly; a new invoice
      // saves its draft first (number allocated once) and then finalises.
      const source = draftId
        ? await saveDraftInvoice(draftId, payload)
        : await createDraftInvoice(payload);
      const invoice = await generateDraftInvoice(source.id, payload);
      onSaved(invoice, `Invoice ${invoice.invoiceNumber} generated.`);
    } catch (error) {
      if (error instanceof ApiClientError) {
        setFormError(error.fields ? null : error.message);
        setFields(error.fields ?? {});
      } else {
        setFormError(
          mode === "draft"
            ? "Could not save the draft. Please try again."
            : "Could not generate the invoice. Please try again.",
        );
      }
      setBusy(false);
    }
  }

  const canGenerate = validLineCount >= 1 && labLines.every((line) => line.valid);

  /* ---------------- render ---------------- */

  return (
    <div
      className="fixed inset-0 z-[70] flex items-end justify-center bg-ink/50 backdrop-blur-sm sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label={isDraftEdit ? "Edit draft invoice" : "New invoice"}
      onClick={onClose}
    >
      <div
        className="flex max-h-[94vh] w-full max-w-3xl flex-col overflow-hidden rounded-t-2xl bg-white shadow-lift sm:rounded-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-line px-5 py-4">
          <div className="min-w-0">
            <h2 className="flex items-center gap-2 text-base font-semibold text-ink">
              <Receipt aria-hidden="true" className="size-5 text-primary" />
              {isDraftEdit ? "Edit draft invoice" : "New invoice"}
            </h2>
            <p className="mt-0.5 truncate text-sm text-muted">
              {isDraftEdit
                ? "Editing a draft — every total is recomputed when you save."
                : "10-step billing · lab + dentist charges · totals computed on the server"}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close wizard"
            className="flex size-9 shrink-0 items-center justify-center rounded-xl border border-line text-ink transition-colors hover:bg-line-soft"
          >
            <X aria-hidden="true" className="size-4" />
          </button>
        </div>

        {/* Stepper */}
        <ol
          aria-label="Invoice steps"
          className="flex gap-1.5 overflow-x-auto border-b border-line px-5 py-3"
        >
          {STEPS.map((label, index) => {
            const number = index + 1;
            const state = number === step ? "current" : number < step ? "done" : "todo";
            return (
              <li key={label} className="shrink-0">
                <button
                  type="button"
                  onClick={() => number <= maxStep && number !== step && goTo(number)}
                  disabled={number > maxStep || number === step}
                  aria-current={state === "current" ? "step" : undefined}
                  className={cn(
                    "flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-semibold transition-colors",
                    state === "current" &&
                      "border-primary bg-primary text-white shadow-soft",
                    state === "done" &&
                      "border-primary/25 bg-mint text-primary hover:bg-mint/70",
                    state === "todo" && "border-line bg-white text-muted",
                    number <= maxStep && number !== step && "cursor-pointer",
                  )}
                >
                  <span
                    className={cn(
                      "flex size-4 items-center justify-center rounded-full text-[10px] tabular-nums",
                      state === "current" ? "bg-white/25 text-white" : "bg-white/70 text-primary-deep",
                    )}
                  >
                    {state === "done" ? <Check aria-hidden="true" className="size-3" /> : number}
                  </span>
                  <span className="hidden sm:inline">{label}</span>
                </button>
              </li>
            );
          })}
        </ol>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-5 py-4">
          {formError ? (
            <p
              role="alert"
              className="mb-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
            >
              {formError}
            </p>
          ) : null}

          {step === 1 ? (
            <StepPatient
              patientId={patientId}
              patientQuery={patientQuery}
              setPatientQuery={setPatientQuery}
              patientResults={patientResults}
              searching={searching}
              patientInfo={patientInfo}
              outstandingPaise={outstandingPaise}
              locked={isDraftEdit}
              onSelect={(id) => {
                setPatientId(id);
                setPatientQuery("");
                setFormError(null);
              }}
              onClear={() => {
                setPatientId("");
                setProfile(null);
                setLabWork(null);
                setLabSel({});
                setDoctorId("");
              }}
            />
          ) : null}

          {step === 2 ? (
            <StepDetails
              patientName={patientInfo?.patient.fullName ?? ""}
              invoiceDate={invoiceDate}
              setInvoiceDate={setInvoiceDate}
              doctors={doctors}
              doctorId={doctorId}
              setDoctorId={setDoctorId}
              notes={notes}
              setNotes={setNotes}
              fields={fields}
            />
          ) : null}

          {step === 3 ? (
            <StepLabCharges
              eligible={eligible}
              invoiced={invoiced}
              labSel={labSel}
              setLabSel={setLabSel}
            />
          ) : null}

          {step === 4 ? (
            <StepDentistCharges lines={dentistLines} setLines={setDentistLines} />
          ) : null}

          {step === 5 ? (
            <StepAdjust
              discountType={discountType}
              setDiscountType={setDiscountType}
              discountInput={discountInput}
              setDiscountInput={setDiscountInput}
              advance={advance}
              setAdvance={setAdvance}
              estimate={{
                labSubtotalPaise,
                dentistSubtotalPaise,
                subtotalPaise,
                discountPaise,
                outstandingPaise,
                grandTotalPaise,
                advancePaise,
                remainingPaise,
              }}
            />
          ) : null}

          {step === 6 ? (
            <StepReview
              patientName={patientInfo?.patient.fullName ?? ""}
              invoiceDate={invoiceDate}
              doctorName={
                doctors?.find((doctor) => doctor.id === doctorId)?.name ?? "— not selected —"
              }
              selectedLabCount={selectedLabCount}
              labSubtotalPaise={labSubtotalPaise}
              dentistLineCount={dentistPayload.filter((line) => line.valid).length}
              dentistSubtotalPaise={dentistSubtotalPaise}
              discountType={discountType}
              discountPaise={discountPaise}
              outstandingPaise={outstandingPaise}
              grandTotalPaise={grandTotalPaise}
              advancePaise={advancePaise}
              remainingPaise={remainingPaise}
              isDraftEdit={isDraftEdit}
            />
          ) : null}
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line px-5 py-4">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => (step === 1 ? onClose() : goTo(step - 1))}
            disabled={busy}
          >
            <ArrowLeft aria-hidden="true" className="size-4" />
            {step === 1 ? "Cancel" : "Back"}
          </Button>

          <div className="flex flex-wrap items-center justify-end gap-2">
            {step < STEPS.length ? (
              <Button type="button" size="sm" onClick={handleNext}>
                Next
                <ArrowRight aria-hidden="true" className="size-4" />
              </Button>
            ) : (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void persist("draft")}
                  disabled={busy || !canGenerate}
                  aria-busy={busy}
                >
                  {busy ? <LoaderCircle aria-hidden="true" className="size-4 animate-spin" /> : <Save aria-hidden="true" className="size-4" />}
                  {isDraftEdit ? "Save draft changes" : "Save as draft"}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  onClick={() => void persist("generate")}
                  disabled={busy || !canGenerate}
                  aria-busy={busy}
                >
                  {busy ? (
                    <LoaderCircle aria-hidden="true" className="size-4 animate-spin" />
                  ) : (
                    <Check aria-hidden="true" className="size-4" />
                  )}
                  Generate invoice
                </Button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Step 1 — patient
 * ------------------------------------------------------------------ */

function StepPatient({
  patientId,
  patientQuery,
  setPatientQuery,
  patientResults,
  searching,
  patientInfo,
  outstandingPaise,
  locked,
  onSelect,
  onClear,
}: {
  patientId: string;
  patientQuery: string;
  setPatientQuery: (value: string) => void;
  patientResults: AdminPatientListItem[] | null;
  searching: boolean;
  patientInfo: AdminPatientProfile | null;
  outstandingPaise: number;
  locked: boolean;
  onSelect: (id: string) => void;
  onClear: () => void;
}) {
  if (patientId) {
    return (
      <div className="space-y-4">
        <div className="rounded-xl border border-primary/25 bg-mint p-4">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-xs font-semibold uppercase tracking-wide text-primary-deep">
                Patient selected
              </p>
              <p className="mt-1 text-base font-semibold text-ink">
                {patientInfo?.patient.fullName ?? "Loading…"}
              </p>
              <p className="text-sm text-muted">
                {patientInfo?.patient.phone ?? ""}
                {patientInfo?.patient.email ? ` · ${patientInfo.patient.email}` : ""}
              </p>
              {patientInfo?.patient.address ? (
                <p className="mt-0.5 text-xs text-muted">{patientInfo.patient.address}</p>
              ) : null}
            </div>
            {!locked ? (
              <Button type="button" variant="outline" size="sm" onClick={onClear}>
                Change
              </Button>
            ) : null}
          </div>
        </div>

        <div className="rounded-xl border border-line bg-surface px-4 py-3 text-sm">
          <p className="text-muted">
            Previous outstanding:{" "}
            <span className="font-semibold tabular-nums text-ink">
              {formatPaise(outstandingPaise)}
            </span>
          </p>
          <p className="mt-1 text-xs text-muted">
            Added to this invoice&apos;s grand total by the server when you save.
          </p>
        </div>

        {locked ? (
          <p className="text-xs text-muted">
            A draft is tied to the patient it was created for.
          </p>
        ) : null}
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div>
        <FieldLabel htmlFor="wizard-patient-search" required>
          Search patient
        </FieldLabel>
        <div className="relative">
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted"
          />
          <Input
            id="wizard-patient-search"
            value={patientQuery}
            onChange={(event) => setPatientQuery(event.target.value)}
            placeholder="Name or phone…"
            autoComplete="off"
            className="pl-9"
          />
        </div>
      </div>

      {searching ? (
        <p className="flex items-center gap-2 text-sm text-muted">
          <LoaderCircle aria-hidden="true" className="size-4 animate-spin" />
          Searching…
        </p>
      ) : null}

      {patientResults && !searching ? (
        patientResults.length === 0 ? (
          <p className="rounded-xl border border-line bg-surface px-4 py-3 text-sm text-muted">
            No patients match “{patientQuery}”. Register them from the Patients page first.
          </p>
        ) : (
          <ul className="divide-y divide-line-soft overflow-hidden rounded-xl border border-line">
            {patientResults.map((patient) => (
              <li key={patient.id}>
                <button
                  type="button"
                  onClick={() => onSelect(patient.id)}
                  className="flex w-full items-center justify-between gap-3 bg-white px-4 py-3 text-left transition-colors hover:bg-mint/50"
                >
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-semibold text-ink">
                      {patient.fullName}
                    </span>
                    <span className="block text-xs text-muted">{patient.phone}</span>
                  </span>
                  <ArrowRight aria-hidden="true" className="size-4 shrink-0 text-primary" />
                </button>
              </li>
            ))}
          </ul>
        )
      ) : null}

      {!patientResults && !searching ? (
        <p className="text-sm text-muted">
          Pick the patient to bill — their lab samples and previous invoices load
          automatically.
        </p>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Step 2 — invoice details
 * ------------------------------------------------------------------ */

function StepDetails({
  patientName,
  invoiceDate,
  setInvoiceDate,
  doctors,
  doctorId,
  setDoctorId,
  notes,
  setNotes,
  fields,
}: {
  patientName: string;
  invoiceDate: string;
  setInvoiceDate: (value: string) => void;
  doctors: InvoiceDoctorOption[] | null;
  doctorId: string;
  setDoctorId: (value: string) => void;
  notes: string;
  setNotes: (value: string) => void;
  fields: Record<string, string>;
}) {
  return (
    <div className="space-y-4">
      {patientName ? (
        <p className="rounded-xl border border-line bg-surface px-4 py-3 text-sm text-muted">
          Billing <span className="font-semibold text-ink">{patientName}</span> — patient
          details were fetched automatically.
        </p>
      ) : null}

      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <FieldLabel htmlFor="wizard-date" required>
            Invoice date
          </FieldLabel>
          <Input
            id="wizard-date"
            type="date"
            value={invoiceDate}
            onChange={(event) => setInvoiceDate(event.target.value)}
          />
          {fields.invoiceDate ? (
            <FieldError id="wizard-date-error">{fields.invoiceDate}</FieldError>
          ) : null}
        </div>
        <div>
          <FieldLabel htmlFor="wizard-doctor">Treating doctor</FieldLabel>
          <Select
            id="wizard-doctor"
            value={doctorId}
            onChange={(event) => setDoctorId(event.target.value)}
          >
            <option value="">— Not selected —</option>
            {(doctors ?? []).map((doctor) => (
              <option key={doctor.id} value={doctor.id}>
                {doctor.name}
                {doctor.qualifications.length > 0 ? ` (${doctor.qualifications.join(", ")})` : ""}
              </option>
            ))}
          </Select>
          <p className="mt-1 text-xs text-muted">
            The doctor&apos;s name and qualifications are snapshotted onto the invoice.
          </p>
        </div>
      </div>

      <div>
        <FieldLabel htmlFor="wizard-notes">Notes (optional)</FieldLabel>
        <Textarea
          id="wizard-notes"
          value={notes}
          onChange={(event) => setNotes(event.target.value)}
          placeholder="Anything the patient should see on the invoice…"
          maxLength={5000}
        />
        {fields.notes ? <FieldError id="wizard-notes-error">{fields.notes}</FieldError> : null}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Step 3 — lab charges (select + invoice-specific amounts)
 * ------------------------------------------------------------------ */

function StepLabCharges({
  eligible,
  invoiced,
  labSel,
  setLabSel,
}: {
  eligible: EligibleLabSample[] | null;
  invoiced: AlreadyInvoicedLabSample[];
  labSel: Record<string, LabSelection>;
  setLabSel: React.Dispatch<React.SetStateAction<Record<string, LabSelection>>>;
}) {
  if (eligible === null) {
    return (
      <div aria-busy="true" className="animate-pulse space-y-3">
        <div className="h-5 w-56 rounded bg-line-soft" />
        <div className="h-32 rounded-xl bg-line-soft" />
      </div>
    );
  }

  function toggle(sample: EligibleLabSample) {
    setLabSel((previous) => {
      const existing = previous[sample.labWorkId];
      if (existing?.checked) {
        return { ...previous, [sample.labWorkId]: { ...existing, checked: false } };
      }
      return {
        ...previous,
        [sample.labWorkId]: {
          checked: true,
          qty: existing?.qty ?? "1",
          // Default this invoice's charge to the original lab cost —
          // editable below, never written back to the sample.
          rate: existing?.rate ?? (sample.costPaise / 100).toString(),
        },
      };
    });
  }

  function update(labWorkId: string, patch: Partial<LabSelection>) {
    setLabSel((previous) => {
      const base: LabSelection = previous[labWorkId] ?? { checked: true, qty: "1", rate: "" };
      return { ...previous, [labWorkId]: { ...base, ...patch } };
    });
  }

  return (
    <div className="space-y-4">
      <div>
        <h3 className="text-sm font-bold text-ink">
          Unbilled lab samples{" "}
          <span className="font-normal text-muted">({eligible.length})</span>
        </h3>
        <p className="mt-0.5 text-xs text-muted">
          Tick the samples to bill on this invoice. The rate is this invoice&apos;s lab
          charge — editing it never changes the original lab cost. A sample can appear on
          only one invoice.
        </p>
      </div>

      {eligible.length === 0 ? (
        <p className="rounded-xl border border-line bg-surface px-4 py-3 text-sm text-muted">
          No unbilled lab samples for this patient — register one from the Laboratory page.
        </p>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-line">
          <table className="w-full min-w-[640px] text-left text-sm">
            <thead>
              <tr className="bg-primary text-white">
                <th className="w-10 px-3 py-2">
                  <span className="sr-only">Select</span>
                </th>
                <th className="px-3 py-2 font-semibold">Description</th>
                <th className="px-3 py-2 font-semibold">Tooth No.</th>
                <th className="px-3 py-2 font-semibold">Lab Name</th>
                <th className="px-3 py-2 text-right font-semibold">Lab cost</th>
                <th className="w-20 px-3 py-2 text-right font-semibold">Qty</th>
                <th className="w-28 px-3 py-2 text-right font-semibold">Rate (₹)</th>
                <th className="w-28 px-3 py-2 text-right font-semibold">Amount</th>
              </tr>
            </thead>
            <tbody>
              {eligible.map((sample) => {
                const sel = labSel[sample.labWorkId];
                const checked = Boolean(sel?.checked);
                const quantity = Number(sel?.qty ?? 1);
                const ratePaise = rupeesToPaise(sel?.rate ?? "");
                const amount =
                  checked && Number.isInteger(quantity) && quantity >= 1 && ratePaise !== null
                    ? quantity * ratePaise
                    : null;
                return (
                  <tr
                    key={sample.labWorkId}
                    className={cn("border-b border-line", checked && "bg-mint/40")}
                  >
                    <td className="px-3 py-2">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggle(sample)}
                        aria-label={`Bill sample ${sample.sampleId}`}
                        className="size-4 accent-[var(--color-primary)]"
                      />
                    </td>
                    <td className="px-3 py-2 text-ink">
                      <span className="block max-w-[16rem] truncate" title={sample.instructions}>
                        {sample.instructions}
                      </span>
                      <span className="text-[11px] text-muted tabular-nums">
                        {sample.sampleId} · sent {sample.dateSent}
                        {sample.receivedOn ? ` · received ${sample.receivedOn}` : ""}
                      </span>
                    </td>
                    <td className="px-3 py-2 text-muted">{sample.toothNumber ?? "—"}</td>
                    <td className="px-3 py-2 text-muted">{sample.labName}</td>
                    <td className="px-3 py-2 text-right text-muted tabular-nums">
                      {formatPaise(sample.costPaise)}
                    </td>
                    <td className="px-3 py-2 text-right">
                      <Input
                        type="number"
                        min={1}
                        step={1}
                        disabled={!checked}
                        value={sel?.qty ?? "1"}
                        aria-label={`Quantity for ${sample.sampleId}`}
                        onChange={(event) => update(sample.labWorkId, { qty: event.target.value })}
                        className="text-right"
                      />
                    </td>
                    <td className="px-3 py-2 text-right">
                      <Input
                        type="number"
                        min={0}
                        step="0.01"
                        inputMode="decimal"
                        disabled={!checked}
                        value={sel?.rate ?? ""}
                        placeholder={checked ? "0" : (sample.costPaise / 100).toString()}
                        aria-label={`Rate for ${sample.sampleId}`}
                        onChange={(event) => update(sample.labWorkId, { rate: event.target.value })}
                        className="text-right"
                      />
                    </td>
                    <td className="px-3 py-2 text-right font-medium tabular-nums text-ink">
                      {amount === null ? "—" : formatPaise(amount)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {invoiced.length > 0 ? (
        <div>
          <h3 className="text-sm font-bold text-ink">
            Already invoiced{" "}
            <span className="font-normal text-muted">({invoiced.length})</span>
          </h3>
          <p className="mt-0.5 text-xs text-muted">
            These samples are billed on another invoice — one sample, one invoice.
          </p>
          <ul className="mt-2 space-y-1.5">
            {invoiced.map((sample) => (
              <li
                key={sample.labWorkId}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-line-soft/40 px-3 py-2 text-xs"
              >
                <span className="min-w-0 text-ink">
                  <span className="font-semibold tabular-nums">{sample.sampleId}</span>
                  <span className="mx-1.5 text-muted">·</span>
                  <span className="text-muted">{sample.labName}</span>
                  <span className="mx-1.5 text-muted">·</span>
                  <span className="tabular-nums text-muted">
                    billed {formatPaise(sample.amountPaise)}
                  </span>
                </span>
                <span className="shrink-0 rounded-full border border-line bg-white px-2 py-0.5 text-[10px] font-semibold text-muted">
                  On {sample.invoiceNumber || "another invoice"} ({sample.invoiceStatus})
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Step 4 — dentist / hospital charges
 * ------------------------------------------------------------------ */

function StepDentistCharges({
  lines,
  setLines,
}: {
  lines: DentistLine[];
  setLines: React.Dispatch<React.SetStateAction<DentistLine[]>>;
}) {
  function update(key: number, patch: Partial<DentistLine>) {
    setLines((previous) =>
      previous.map((line) => (line.key === key ? { ...line, ...patch } : line)),
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-bold text-ink">Dentist / hospital charges</h3>
          <p className="mt-0.5 text-xs text-muted">
            Consultation, procedures, materials — anything the clinic charges directly.
          </p>
        </div>
        <button
          type="button"
          className="flex items-center gap-1 text-xs font-medium text-primary hover:underline"
          onClick={() =>
            setLines((previous) => [
              ...previous,
              { key: lineSeq++, description: "", qty: "1", rate: "" },
            ])
          }
        >
          <Plus aria-hidden="true" className="size-3.5" />
          Add charge
        </button>
      </div>

      <div className="space-y-3">
        {lines.map((line, index) => {
          const ratePaise = rupeesToPaise(line.rate);
          const quantity = Number(line.qty);
          const amount =
            ratePaise !== null && Number.isInteger(quantity) && quantity >= 1
              ? quantity * ratePaise
              : null;
          return (
            <div key={line.key} className="rounded-xl border border-line bg-line-soft/40 p-3">
              <div className="flex items-start justify-between gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-wide text-muted">
                  Charge {index + 1}
                </span>
                <button
                  type="button"
                  aria-label={`Remove charge ${index + 1}`}
                  className="text-muted hover:text-red-600"
                  onClick={() =>
                    setLines((previous) =>
                      previous.length > 1
                        ? previous.filter((item) => item.key !== line.key)
                        : previous.map((item) =>
                            item.key === line.key
                              ? { ...item, description: "", qty: "1", rate: "" }
                              : item,
                          ),
                    )
                  }
                >
                  <X aria-hidden="true" className="size-3.5" />
                </button>
              </div>
              <div className="mt-2 grid gap-3 sm:grid-cols-[1fr_5rem_7rem]">
                <div>
                  <FieldLabel htmlFor={`dent-desc-${line.key}`}>Description</FieldLabel>
                  <Input
                    id={`dent-desc-${line.key}`}
                    value={line.description}
                    onChange={(event) => update(line.key, { description: event.target.value })}
                    placeholder="e.g. Consultation and treatment planning"
                    maxLength={500}
                  />
                </div>
                <div>
                  <FieldLabel htmlFor={`dent-qty-${line.key}`}>Qty</FieldLabel>
                  <Input
                    id={`dent-qty-${line.key}`}
                    type="number"
                    min={1}
                    step={1}
                    value={line.qty}
                    onChange={(event) => update(line.key, { qty: event.target.value })}
                  />
                </div>
                <div>
                  <FieldLabel htmlFor={`dent-rate-${line.key}`}>Rate (₹)</FieldLabel>
                  <Input
                    id={`dent-rate-${line.key}`}
                    type="number"
                    min={0}
                    step="0.01"
                    inputMode="decimal"
                    value={line.rate}
                    onChange={(event) => update(line.key, { rate: event.target.value })}
                    placeholder="0"
                  />
                </div>
              </div>
              <p className="mt-1.5 text-right text-xs text-muted tabular-nums">
                Line total:{" "}
                <span className="font-semibold text-ink">
                  {amount === null ? "—" : formatPaise(amount)}
                </span>
              </p>
            </div>
          );
        })}
      </div>

      <p className="text-xs text-muted">
        Leave a row blank to ignore it — blank rows are dropped when you save.
      </p>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Step 5 — discount, advance & live estimate
 * ------------------------------------------------------------------ */

function StepAdjust({
  discountType,
  setDiscountType,
  discountInput,
  setDiscountInput,
  advance,
  setAdvance,
  estimate,
}: {
  discountType: InvoiceDiscountTypeKey;
  setDiscountType: (value: InvoiceDiscountTypeKey) => void;
  discountInput: string;
  setDiscountInput: (value: string) => void;
  advance: string;
  setAdvance: (value: string) => void;
  estimate: {
    labSubtotalPaise: number;
    dentistSubtotalPaise: number;
    subtotalPaise: number;
    discountPaise: number;
    outstandingPaise: number;
    grandTotalPaise: number;
    advancePaise: number;
    remainingPaise: number;
  };
}) {
  return (
    <div className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-3">
        <div>
          <FieldLabel htmlFor="wizard-discount-type">Discount</FieldLabel>
          <Select
            id="wizard-discount-type"
            value={discountType}
            onChange={(event) => {
              setDiscountType(event.target.value as InvoiceDiscountTypeKey);
              setDiscountInput("");
            }}
          >
            <option value="NONE">None</option>
            <option value="PERCENT">Percentage</option>
            <option value="FIXED">Fixed amount</option>
          </Select>
        </div>
        {discountType !== "NONE" ? (
          <div>
            <FieldLabel htmlFor="wizard-discount-value" required>
              {discountType === "PERCENT" ? "Discount %" : "Discount (₹)"}
            </FieldLabel>
            <Input
              id="wizard-discount-value"
              type="number"
              min={0}
              max={discountType === "PERCENT" ? 100 : undefined}
              step={discountType === "PERCENT" ? "0.01" : "0.01"}
              inputMode="decimal"
              value={discountInput}
              onChange={(event) => setDiscountInput(event.target.value)}
              placeholder={discountType === "PERCENT" ? "e.g. 10" : "e.g. 500"}
            />
            {discountType === "PERCENT" &&
            (Math.round((Number(discountInput) || 0) * 100) > 10_000) ? (
              <FieldError id="wizard-discount-error">Cannot exceed 100%.</FieldError>
            ) : null}
          </div>
        ) : null}
        <div>
          <FieldLabel htmlFor="wizard-advance">Advance received (₹)</FieldLabel>
          <Input
            id="wizard-advance"
            type="number"
            min={0}
            step="0.01"
            inputMode="decimal"
            value={advance}
            onChange={(event) => setAdvance(event.target.value)}
            placeholder="0"
          />
          <p className="mt-1 text-xs text-muted">
            Money already taken before/independent of recorded payments.
          </p>
        </div>
      </div>

      {/* Live estimate — the server recomputes all of it on save */}
      <div className="rounded-xl border border-primary/25 bg-mint/60 p-4">
        <p className="text-xs font-semibold uppercase tracking-wide text-primary-deep">
          Estimated totals
        </p>
        <dl className="mt-2 space-y-1.5 text-sm">
          <EstimateRow label="Laboratory charges" value={formatPaise(estimate.labSubtotalPaise)} />
          <EstimateRow
            label="Dentist / hospital charges"
            value={formatPaise(estimate.dentistSubtotalPaise)}
          />
          <EstimateRow
            label="Subtotal"
            value={formatPaise(estimate.subtotalPaise)}
            strong
          />
          {estimate.discountPaise > 0 ? (
            <EstimateRow
              label="Discount"
              value={`− ${formatPaise(estimate.discountPaise)}`}
            />
          ) : null}
          {estimate.outstandingPaise > 0 ? (
            <EstimateRow
              label="Previous outstanding"
              value={formatPaise(estimate.outstandingPaise)}
            />
          ) : null}
          <EstimateRow
            label="Grand total"
            value={formatPaise(estimate.grandTotalPaise)}
            strong
          />
          {estimate.advancePaise > 0 ? (
            <EstimateRow label="Advance" value={`− ${formatPaise(estimate.advancePaise)}`} />
          ) : null}
          <EstimateRow
            label="Remaining"
            value={formatPaise(estimate.remainingPaise)}
            strong
          />
        </dl>
        <p className="mt-2 text-[11px] leading-relaxed text-primary-deep/80">
          Estimate only — every total is recomputed server-side when you save or generate.
        </p>
      </div>
    </div>
  );
}

function EstimateRow({
  label,
  value,
  strong,
}: {
  label: string;
  value: string;
  strong?: boolean;
}) {
  return (
    <div className="flex justify-between gap-3">
      <dt className={strong ? "font-semibold text-ink" : "text-muted"}>{label}</dt>
      <dd
        className={cn(
          "tabular-nums",
          strong ? "font-bold text-primary-deep" : "font-medium text-ink",
        )}
      >
        {value}
      </dd>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Step 6 — review & generate
 * ------------------------------------------------------------------ */

function StepReview({
  patientName,
  invoiceDate,
  doctorName,
  selectedLabCount,
  labSubtotalPaise,
  dentistLineCount,
  dentistSubtotalPaise,
  discountType,
  discountPaise,
  outstandingPaise,
  grandTotalPaise,
  advancePaise,
  remainingPaise,
  isDraftEdit,
}: {
  patientName: string;
  invoiceDate: string;
  doctorName: string;
  selectedLabCount: number;
  labSubtotalPaise: number;
  dentistLineCount: number;
  dentistSubtotalPaise: number;
  discountType: InvoiceDiscountTypeKey;
  discountPaise: number;
  outstandingPaise: number;
  grandTotalPaise: number;
  advancePaise: number;
  remainingPaise: number;
  isDraftEdit: boolean;
}) {
  const subtotalPaise = labSubtotalPaise + dentistSubtotalPaise;
  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-line bg-surface p-4 text-sm">
        <dl className="space-y-1.5">
          <div className="flex justify-between gap-3">
            <dt className="text-muted">Patient</dt>
            <dd className="font-semibold text-ink">{patientName || "—"}</dd>
          </div>
          <div className="flex justify-between gap-3">
            <dt className="text-muted">Invoice date</dt>
            <dd className="font-medium text-ink">{invoiceDate}</dd>
          </div>
          <div className="flex justify-between gap-3">
            <dt className="text-muted">Treating doctor</dt>
            <dd className="font-medium text-ink">{doctorName}</dd>
          </div>
        </dl>
      </div>

      <div className="overflow-hidden rounded-xl border border-line text-sm">
        <div className="flex justify-between bg-primary px-4 py-2.5 font-semibold text-white">
          <span>Charge summary</span>
          <span>Amount</span>
        </div>
        <div className="flex justify-between px-4 py-2">
          <span className="text-muted">
            Laboratory charges ({selectedLabCount} sample
            {selectedLabCount === 1 ? "" : "s"})
          </span>
          <span className="font-medium tabular-nums text-ink">
            {formatPaise(labSubtotalPaise)}
          </span>
        </div>
        <div className="flex justify-between border-t border-line px-4 py-2">
          <span className="text-muted">
            Dentist / hospital charges ({dentistLineCount})
          </span>
          <span className="font-medium tabular-nums text-ink">
            {formatPaise(dentistSubtotalPaise)}
          </span>
        </div>
        <div className="flex justify-between border-t border-line bg-mint px-4 py-2">
          <span className="font-semibold text-ink">Subtotal</span>
          <span className="font-semibold tabular-nums text-ink">
            {formatPaise(subtotalPaise)}
          </span>
        </div>
        {discountPaise > 0 ? (
          <div className="flex justify-between border-t border-line px-4 py-2">
            <span className="text-muted">
              Discount{discountType === "PERCENT" ? " (percentage)" : ""}
            </span>
            <span className="font-medium tabular-nums text-ink">
              − {formatPaise(discountPaise)}
            </span>
          </div>
        ) : null}
        {outstandingPaise > 0 ? (
          <div className="flex justify-between border-t border-line px-4 py-2">
            <span className="text-muted">Previous outstanding</span>
            <span className="font-medium tabular-nums text-ink">
              {formatPaise(outstandingPaise)}
            </span>
          </div>
        ) : null}
        <div className="flex justify-between border-t border-line bg-primary px-4 py-2.5 font-bold text-white">
          <span>Grand total</span>
          <span className="tabular-nums">{formatPaise(grandTotalPaise)}</span>
        </div>
        {advancePaise > 0 ? (
          <div className="flex justify-between border-t border-line px-4 py-2">
            <span className="text-muted">Advance payment</span>
            <span className="font-medium tabular-nums text-ink">
              − {formatPaise(advancePaise)}
            </span>
          </div>
        ) : null}
        <div className="flex justify-between border-t border-line bg-primary-deep px-4 py-2.5 font-bold text-white">
          <span>Remaining</span>
          <span className="tabular-nums">{formatPaise(remainingPaise)}</span>
        </div>
      </div>

      <div className="rounded-xl border border-primary/25 bg-mint px-4 py-3 text-xs leading-relaxed text-primary-deep">
        {isDraftEdit
          ? "Saving keeps this invoice as a draft (excluded from reports, no payments, watermarked PDF). Generate to finalise it to Unpaid."
          : "Save as draft reserves the invoice number and keeps it out of reports and payments. Generate finalises it to Unpaid — after that only payments and void apply."}{" "}
        All totals above are recomputed by the server at that moment.
      </div>
    </div>
  );
}
