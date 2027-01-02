"use client";

/**
 * Shared lab-sample dialog (Module 1) — create AND edit, used by the
 * laboratory registry tab now and reusable from the patient-profile lab
 * tab later (pass `patientId` to hide & fix the patient).
 *
 *  - Create: searchable patient picker (debounced directory search),
 *    laboratory select with an inline "Add New Lab" path (the lab is
 *    registered first, then linked — a duplicate-name 409 surfaces the
 *    server's friendly message under the field), required work
 *    description + date sent, optional expected/received dates, ₹ →
 *    integer paise once.
 *  - Edit: patient and date sent are readonly; only CHANGED fields are
 *    PATCHed (the server rejects an empty patch). The received date
 *    drives the RECEIVED/PENDING status server-side.
 *  - Money is never parsed back from a formatted string; server Zod
 *    errors surface in `ApiClientError.fields`.
 */

import { FlaskConical, LoaderCircle, Search, X } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";

import { Button } from "@/components/ui/button";
import { FieldError, FieldLabel, Input, Select, Textarea } from "@/components/ui/field";
import {
  ApiClientError,
  createLabSample,
  createLaboratory,
  fetchAdminPatients,
  updateLabSample,
  type AdminLabWorkItem,
  type AdminLaboratory,
  type AdminPatientListItem,
  type LabPaymentStatusKey,
  type LabWorkUpdateInput,
} from "@/lib/client/admin";

export type LabSampleFormProps = {
  /** When set, the patient field is hidden & fixed (patient-tab reuse). */
  patientId?: string;
  /** Edit mode — prefill everything from this sample. */
  initial?: AdminLabWorkItem;
  /** Candidate laboratories for the dropdown (active labs first). */
  laboratories: AdminLaboratory[];
  onClose: () => void;
  onSaved: (message: string) => void;
};

const PATIENT_SEARCH_DEBOUNCE_MS = 350;
const ADD_NEW_LAB = "__add__";

type PatientChoice = { id: string; fullName: string; phone: string };

/** ₹ input → integer paise (two decimals, rounded — never a float stored). */
function rupeesToPaise(value: string): number | null {
  const trimmed = value.trim();
  if (trimmed === "") return 0;
  const rupees = Number(trimmed);
  if (!Number.isFinite(rupees) || rupees < 0) return null;
  return Math.round(rupees * 100);
}

export function LabSampleForm({
  patientId,
  initial,
  laboratories,
  onClose,
  onSaved,
}: LabSampleFormProps) {
  const isEdit = Boolean(initial);

  /* ---------------- patient (create + no fixed patientId) ---------------- */

  const [patient, setPatient] = useState<PatientChoice | null>(
    initial ? { id: initial.patientId, fullName: initial.patientName, phone: "" } : null,
  );
  const [patientQuery, setPatientQuery] = useState("");
  const [patients, setPatients] = useState<AdminPatientListItem[]>([]);
  const patientSequence = useRef(0);

  useEffect(() => {
    const query = patientQuery.trim();
    // Short query or an already-chosen patient → nothing to fetch.
    if (isEdit || Boolean(patientId) || query.length < 2 || patient) return;
    const timer = setTimeout(() => {
      const ticket = ++patientSequence.current;
      fetchAdminPatients({ q: query, pageSize: 8 })
        .then((result) => {
          if (ticket !== patientSequence.current) return;
          setPatients(result.patients);
        })
        .catch(() => {
          if (ticket !== patientSequence.current) return;
          setPatients([]);
        });
    }, PATIENT_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [patientQuery, patient, isEdit, patientId]);

  /* ---------------- laboratory ---------------- */

  const activeLaboratories = laboratories.filter((lab) => lab.active);
  const initialLabId = initial?.labId ?? "";
  const [labChoice, setLabChoice] = useState(() => {
    if (initial) return initialLabId;
    return activeLaboratories[0]?.id ?? ADD_NEW_LAB;
  });
  const [newLabName, setNewLabName] = useState("");
  const [newLabContact, setNewLabContact] = useState("");
  const [labError, setLabError] = useState<string | null>(null);

  /* ---------------- sample fields ---------------- */

  const [toothNumber, setToothNumber] = useState(initial?.toothNumber ?? "");
  const [instructions, setInstructions] = useState(initial?.instructions ?? "");
  const [dateSent, setDateSent] = useState(initial?.dateSent ?? "");
  const [expectedDate, setExpectedDate] = useState(initial?.expectedDate ?? "");
  const [receivedOn, setReceivedOn] = useState(initial?.receivedOn ?? "");
  const [amount, setAmount] = useState(initial ? (initial.costPaise / 100).toString() : "");
  const [paymentStatus, setPaymentStatus] = useState<LabPaymentStatusKey>(
    initial?.paymentStatus ?? "UNPAID",
  );
  const [notes, setNotes] = useState(initial?.notes ?? "");

  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});

  /* ---------------- helpers ---------------- */

  /**
   * Resolve the lab link for the submit payload: the selected registry
   * entry, or — when "Add New Lab" is active — a freshly created one.
   * Returns null after showing the failure inline (duplicate name → the
   * server's friendly CONFLICT message).
   */
  async function resolveLabLink(): Promise<{ labId: string; labName: string } | null> {
    if (labChoice !== ADD_NEW_LAB) {
      const lab = laboratories.find((entry) => entry.id === labChoice);
      if (lab) return { labId: lab.id, labName: lab.name };
      setLabError("That laboratory is no longer in the registry — pick another one.");
      return null;
    }
    try {
      const created = await createLaboratory({
        name: newLabName.trim(),
        ...(newLabContact.trim() ? { contact: newLabContact.trim() } : {}),
      });
      return { labId: created.id, labName: created.name };
    } catch (error) {
      setLabError(
        error instanceof ApiClientError
          ? error.message
          : "Could not register the laboratory. Please try again.",
      );
      return null;
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;

    setFormError(null);
    setLabError(null);
    setFields({});

    const costPaise = rupeesToPaise(amount);
    if (costPaise === null) {
      setFormError("Enter a valid amount.");
      return;
    }

    setBusy(true);
    try {
      if (initial) {
        // Partial update: only send what changed (the server rejects an
        // empty patch); patient + dateSent are immutable after creation.
        const patch: LabWorkUpdateInput = {};

        if (labChoice !== initialLabId) {
          if (labChoice === "") {
            patch.labId = null;
          } else {
            const link = await resolveLabLink();
            if (!link) {
              setBusy(false);
              return;
            }
            patch.labId = link.labId;
            patch.labName = link.labName;
          }
        }

        if (instructions.trim() !== initial.instructions) {
          patch.instructions = instructions.trim();
        }
        const nextTooth = toothNumber.trim();
        if (nextTooth !== (initial.toothNumber ?? "")) patch.toothNumber = nextTooth || null;
        const nextExpected = expectedDate || null;
        if (nextExpected !== (initial.expectedDate ?? null)) patch.expectedDate = nextExpected;
        const nextReceived = receivedOn || null;
        if (nextReceived !== (initial.receivedOn ?? null)) patch.receivedOn = nextReceived;
        if (costPaise !== initial.costPaise) patch.costPaise = costPaise;
        if (paymentStatus !== initial.paymentStatus) patch.paymentStatus = paymentStatus;
        const nextNotes = notes.trim() || null;
        if (nextNotes !== (initial.notes ?? null)) patch.notes = nextNotes;

        if (Object.keys(patch).length === 0) {
          setBusy(false);
          setFormError("Nothing changed — edit a field before saving.");
          return;
        }
        await updateLabSample(initial.id, patch);
        onSaved("Sample updated.");
        onClose();
      } else {
        const link = await resolveLabLink();
        if (!link) {
          setBusy(false);
          return;
        }
        const chosenPatientId = patientId ?? patient?.id;
        if (!chosenPatientId) {
          setBusy(false);
          setFormError("Choose a patient for this sample.");
          return;
        }
        await createLabSample({
          patientId: chosenPatientId,
          labId: link.labId,
          labName: link.labName,
          instructions: instructions.trim(),
          dateSent,
          ...(toothNumber.trim() ? { toothNumber: toothNumber.trim() } : {}),
          ...(expectedDate ? { expectedDate } : {}),
          ...(receivedOn ? { receivedOn } : {}),
          costPaise,
          paymentStatus,
          ...(notes.trim() ? { notes: notes.trim() } : {}),
        });
        onSaved("Sample registered.");
        onClose();
      }
    } catch (error) {
      if (error instanceof ApiClientError) {
        setFormError(error.fields ? null : error.message);
        setFields(error.fields ?? {});
      } else {
        setFormError(
          isEdit ? "Could not save the sample. Please try again." : "Could not register the sample. Please try again.",
        );
      }
      setBusy(false);
    }
  }

  const costValid = rupeesToPaise(amount) !== null;
  const labReady =
    labChoice !== ADD_NEW_LAB || newLabName.trim().length > 0;
  const canSubmit =
    Boolean(instructions.trim()) &&
    labReady &&
    costValid &&
    (isEdit || (Boolean(patientId ?? patient?.id) && Boolean(dateSent)));

  /* ---------------- render ---------------- */

  return (
    <div
      className="fixed inset-0 z-[70] flex items-end justify-center bg-ink/50 backdrop-blur-sm sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label={isEdit ? "Edit lab sample" : "Register lab sample"}
      onClick={onClose}
    >
      <div
        className="flex max-h-[92vh] w-full max-w-lg flex-col overflow-hidden rounded-t-2xl bg-white shadow-lift sm:rounded-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3 border-b border-line px-5 py-4">
          <div>
            <h2 className="flex items-center gap-2 text-base font-semibold text-ink">
              <FlaskConical aria-hidden="true" className="size-5 text-primary" />
              {isEdit ? "Edit lab sample" : "Register lab sample"}
              {initial ? (
                <span className="rounded-full border border-line bg-surface px-2 py-0.5 text-[11px] font-semibold text-muted tabular-nums">
                  {initial.sampleId}
                </span>
              ) : null}
            </h2>
            <p className="mt-0.5 text-sm text-muted">
              {isEdit ? initial?.labName : "Work sent to an external laboratory."}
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

        <form id="lab-sample-form" onSubmit={handleSubmit} className="flex-1 overflow-y-auto px-5 py-4">
          <div className="space-y-4">
            {/* Patient — hidden when fixed, readonly in edit, picker otherwise */}
            {patientId ? null : isEdit ? (
              <div>
                <FieldLabel htmlFor="lab-sample-patient" required>
                  Patient
                </FieldLabel>
                <Input
                  id="lab-sample-patient"
                  value={initial?.patientName ?? ""}
                  readOnly
                  className="cursor-default bg-line-soft"
                />
              </div>
            ) : (
              <div>
                <FieldLabel htmlFor="lab-sample-patient" required>
                  Patient
                </FieldLabel>
                {patient ? (
                  <div className="flex items-center justify-between gap-3 rounded-xl border border-primary/30 bg-mint px-4 py-3">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium text-ink">{patient.fullName}</p>
                      <p className="truncate text-xs text-muted">{patient.phone}</p>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setPatient(null);
                        setPatientQuery("");
                        setPatients([]);
                      }}
                      className="shrink-0 text-xs font-medium text-primary hover:underline"
                    >
                      Change
                    </button>
                  </div>
                ) : (
                  <>
                    <div className="relative">
                      <Search
                        aria-hidden="true"
                        className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted"
                      />
                      <Input
                        id="lab-sample-patient"
                        value={patientQuery}
                        onChange={(event) => {
                          const value = event.target.value;
                          setPatientQuery(value);
                          if (value.trim().length < 2) setPatients([]);
                        }}
                        placeholder="Search by name or phone…"
                        className="pl-9"
                        autoComplete="off"
                        maxLength={100}
                      />
                    </div>
                    {patients.length > 0 ? (
                      <ul className="mt-2 divide-y divide-line-soft overflow-hidden rounded-xl border border-line">
                        {patients.map((candidate) => (
                          <li key={candidate.id}>
                            <button
                              type="button"
                              onClick={() => {
                                setPatient({
                                  id: candidate.id,
                                  fullName: candidate.fullName,
                                  phone: candidate.phone,
                                });
                                setPatients([]);
                                setPatientQuery("");
                              }}
                              className="flex w-full items-center justify-between gap-3 px-4 py-2.5 text-left transition-colors hover:bg-mint/60"
                            >
                              <span className="truncate text-sm font-medium text-ink">
                                {candidate.fullName}
                              </span>
                              <span className="shrink-0 text-xs text-muted">{candidate.phone}</span>
                            </button>
                          </li>
                        ))}
                      </ul>
                    ) : patientQuery.trim().length >= 2 ? (
                      <p className="mt-2 text-xs text-muted">
                        No patients match — register them first from Patients.
                      </p>
                    ) : null}
                  </>
                )}
                {fields.patientId ? (
                  <FieldError id="lab-sample-patient-error">{fields.patientId}</FieldError>
                ) : null}
              </div>
            )}

            {/* Laboratory (+ inline Add New Lab) */}
            <div>
              <FieldLabel htmlFor="lab-sample-lab" required>
                Laboratory
              </FieldLabel>
              <Select
                id="lab-sample-lab"
                value={labChoice}
                onChange={(event) => {
                  setLabChoice(event.target.value);
                  setLabError(null);
                }}
              >
                {isEdit && initialLabId === "" ? (
                  <option value="">No linked laboratory (pre-registry)</option>
                ) : null}
                {isEdit &&
                initialLabId !== "" &&
                !activeLaboratories.some((entry) => entry.id === initialLabId) ? (
                  <option value={initialLabId}>{initial?.labName ?? "Linked laboratory"}</option>
                ) : null}
                {activeLaboratories.map((lab) => (
                  <option key={lab.id} value={lab.id}>
                    {lab.name}
                  </option>
                ))}
                <option value={ADD_NEW_LAB}>Add New Lab…</option>
              </Select>
              {labChoice === ADD_NEW_LAB ? (
                <div className="mt-3 space-y-3 rounded-xl border border-line bg-surface p-3">
                  <div>
                    <FieldLabel htmlFor="lab-sample-new-lab" required>
                      New lab name
                    </FieldLabel>
                    <Input
                      id="lab-sample-new-lab"
                      value={newLabName}
                      onChange={(event) => {
                        setNewLabName(event.target.value);
                        setLabError(null);
                      }}
                      placeholder="e.g. Shivprasad Lab"
                      maxLength={200}
                      autoComplete="off"
                    />
                  </div>
                  <div>
                    <FieldLabel htmlFor="lab-sample-new-contact">
                      New lab contact
                    </FieldLabel>
                    <Input
                      id="lab-sample-new-contact"
                      value={newLabContact}
                      onChange={(event) => setNewLabContact(event.target.value)}
                      placeholder="Phone and/or email"
                      maxLength={200}
                      autoComplete="off"
                    />
                  </div>
                </div>
              ) : null}
              {labError ? (
                <p role="alert" className="mt-1.5 text-xs font-medium text-red-600">
                  {labError}
                </p>
              ) : null}
              {fields.labName ? <FieldError id="lab-sample-lab-error">{fields.labName}</FieldError> : null}
            </div>

            {/* Tooth number */}
            <div>
              <FieldLabel htmlFor="lab-sample-tooth">
                Tooth number
              </FieldLabel>
              <Input
                id="lab-sample-tooth"
                value={toothNumber}
                onChange={(event) => setToothNumber(event.target.value)}
                placeholder="e.g. 36 or 11,12"
                maxLength={50}
                autoComplete="off"
              />
              {fields.toothNumber ? (
                <FieldError id="lab-sample-tooth-error">{fields.toothNumber}</FieldError>
              ) : null}
            </div>

            {/* Work description */}
            <div>
              <FieldLabel htmlFor="lab-sample-instructions" required>
                Work description
              </FieldLabel>
              <Textarea
                id="lab-sample-instructions"
                value={instructions}
                onChange={(event) => setInstructions(event.target.value)}
                placeholder="Prescription / work details sent to the lab…"
                maxLength={5000}
              />
              {fields.instructions ? (
                <FieldError id="lab-sample-instructions-error">{fields.instructions}</FieldError>
              ) : null}
            </div>

            {/* Dates */}
            <div className="grid gap-4 sm:grid-cols-2">
              {!isEdit ? (
                <div>
                  <FieldLabel htmlFor="lab-sample-sent" required>
                    Date sent
                  </FieldLabel>
                  <Input
                    id="lab-sample-sent"
                    type="date"
                    value={dateSent}
                    onChange={(event) => setDateSent(event.target.value)}
                  />
                  {fields.dateSent ? (
                    <FieldError id="lab-sample-sent-error">{fields.dateSent}</FieldError>
                  ) : null}
                </div>
              ) : (
                <div>
                  <FieldLabel htmlFor="lab-sample-sent" required>
                    Date sent
                  </FieldLabel>
                  <Input
                    id="lab-sample-sent"
                    value={initial?.dateSent ?? ""}
                    readOnly
                    className="cursor-default bg-line-soft"
                  />
                </div>
              )}

              <div>
                <FieldLabel htmlFor="lab-sample-expected">Expected date</FieldLabel>
                <Input
                  id="lab-sample-expected"
                  type="date"
                  value={expectedDate}
                  onChange={(event) => setExpectedDate(event.target.value)}
                />
                {fields.expectedDate ? (
                  <FieldError id="lab-sample-expected-error">{fields.expectedDate}</FieldError>
                ) : null}
              </div>
            </div>

            <div>
              <FieldLabel htmlFor="lab-sample-received">Received on</FieldLabel>
              <Input
                id="lab-sample-received"
                type="date"
                value={receivedOn}
                onChange={(event) => setReceivedOn(event.target.value)}
              />
              <p className="mt-1.5 text-xs text-muted">
                Entering a received date marks the sample Received; clearing it reverts to
                Pending.
              </p>
              {fields.receivedOn ? (
                <FieldError id="lab-sample-received-error">{fields.receivedOn}</FieldError>
              ) : null}
            </div>

            {/* Amount + payment status */}
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <FieldLabel htmlFor="lab-sample-amount">Lab amount (₹)</FieldLabel>
                <Input
                  id="lab-sample-amount"
                  type="number"
                  min="0"
                  step="0.01"
                  inputMode="decimal"
                  value={amount}
                  onChange={(event) => setAmount(event.target.value)}
                  placeholder="0"
                />
                {fields.costPaise ? (
                  <FieldError id="lab-sample-amount-error">{fields.costPaise}</FieldError>
                ) : null}
              </div>

              <div>
                <FieldLabel htmlFor="lab-sample-payment" required>
                  Clinic paid lab?
                </FieldLabel>
                <Select
                  id="lab-sample-payment"
                  value={paymentStatus}
                  onChange={(event) =>
                    setPaymentStatus(event.target.value as LabPaymentStatusKey)
                  }
                >
                  <option value="UNPAID">Unpaid</option>
                  <option value="PAID">Paid</option>
                </Select>
                {fields.paymentStatus ? (
                  <FieldError id="lab-sample-payment-error">{fields.paymentStatus}</FieldError>
                ) : null}
              </div>
            </div>

            {/* Notes */}
            <div>
              <FieldLabel htmlFor="lab-sample-notes">Notes</FieldLabel>
              <Textarea
                id="lab-sample-notes"
                value={notes}
                onChange={(event) => setNotes(event.target.value)}
                placeholder="Anything the lab or the clinic should remember…"
                maxLength={2000}
              />
              {fields.notes ? (
                <FieldError id="lab-sample-notes-error">{fields.notes}</FieldError>
              ) : null}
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
            form="lab-sample-form"
          >
            {busy ? (
              <LoaderCircle aria-hidden="true" className="size-4 animate-spin" />
            ) : (
              <FlaskConical aria-hidden="true" className="size-4" />
            )}
            {isEdit ? "Save changes" : "Register sample"}
          </Button>
        </div>
      </div>
    </div>
  );
}
