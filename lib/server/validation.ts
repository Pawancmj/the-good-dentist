/**
 * Zod request schemas + helpers for the appointment API.
 *
 * Server-side validation is authoritative — the frontend validation is only
 * a courtesy. Every public field is bounded (length, pattern, enum) so the
 * database never sees unbounded or malformed input.
 */

import { z } from "zod";

import type { ApiFieldErrors } from "./api";
import { REMINDER_PLACEHOLDERS } from "./reminders/template";

/* ------------------------------------------------------------------ *
 * Building blocks
 * ------------------------------------------------------------------ */

/** Digits only after normalisation; 7–15 digits (matches the frontend rule). */
export const phoneSchema = z
  .string()
  .max(30, "Phone number is too long.")
  .transform((value) => value.replace(/[^\d]/g, ""))
  .pipe(z.string().regex(/^\d{7,15}$/, "Please enter a valid phone number."));

export const emailSchema = z
  .string()
  .max(200, "Email address is too long.")
  .transform((value) => value.trim())
  .pipe(
    z
      .string()
      .regex(/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/, "Enter a valid email address.")
      .or(z.literal(""))
  )
  .transform((value) => (value === "" ? undefined : value))
  // Email is OPTIONAL: the browser client omits the key entirely when the
  // field is left blank (JSON.stringify drops undefined), so validation must
  // accept a missing value as well as an empty string.
  .optional();

export const nameSchema = z
  .string()
  .trim()
  .min(2, "Please enter the patient's full name.")
  .max(120, "Name is too long.");

/** kebab-case slug as used across the site (`root-canal-treatment`). */
export const slugSchema = z
  .string()
  .trim()
  .min(1, "This field is required.")
  .max(100, "Too long.")
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Invalid value.");

export const dateKeySchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be formatted YYYY-MM-DD.");

/** ISO instant with explicit timezone offset or Z (e.g. `…T09:00:00+05:30`). */
export const isoInstantSchema = z
  .string()
  .max(40, "Invalid timestamp.")
  .refine((value) => {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:?\d{2})$/.test(value)) {
      return false;
    }
    return !Number.isNaN(Date.parse(value));
  }, "startsAt must be an ISO-8601 instant with timezone (e.g. 2026-11-02T09:00:00+05:30).");

/* ------------------------------------------------------------------ *
 * Public booking
 * ------------------------------------------------------------------ */

export const patientInputSchema = z.object({
  fullName: nameSchema,
  phone: phoneSchema,
  email: emailSchema,
});

export const createAppointmentSchema = z.object({
  patient: patientInputSchema,
  serviceSlug: slugSchema,
  /** Optional — defaults to the clinic's configured active dentist. */
  doctorSlug: slugSchema.optional(),
  startsAt: isoInstantSchema,
  /** Non-clinical scheduling note only (bounded). */
  patientNotes: z.string().trim().max(500, "Note is too long (500 characters max).").optional(),
});

export type CreateAppointmentInput = z.infer<typeof createAppointmentSchema>;

export const availabilityQuerySchema = z.object({
  date: dateKeySchema,
  serviceSlug: slugSchema,
  /** Optional — staff reschedule: compute slots for a specific clinician. */
  doctorSlug: slugSchema.optional(),
});

/* ------------------------------------------------------------------ *
 * Staff-only
 * ------------------------------------------------------------------ */

export const APPOINTMENT_STATUSES = [
  "PENDING",
  "CONFIRMED",
  "CANCELLED",
  "COMPLETED",
  "NO_SHOW",
] as const;

export const appointmentStatusSchema = z.enum(APPOINTMENT_STATUSES);

export const updateAppointmentSchema = z
  .object({
    status: appointmentStatusSchema.optional(),
    cancellationReason: z.string().trim().max(300, "Reason is too long.").optional(),
    /** Reschedule target — same duration, re-checked against availability. */
    startsAt: isoInstantSchema.optional(),
  })
  .refine(
    (value) => value.status !== undefined || value.startsAt !== undefined,
    "Provide at least one of: status, startsAt.",
  );

export const cancelAppointmentSchema = z.object({
  reason: z.string().trim().max(300, "Reason is too long.").optional(),
});

/* ------------------------------------------------------------------ *
 * Admin panel (Phase C) — patients + clinical notes
 * ------------------------------------------------------------------ */

/** Query for GET /api/admin/patients — paginated directory + search. */
export const adminPatientsQuerySchema = z.object({
  page: z.coerce.number().int().min(1, "Page must be 1 or more.").max(10_000).optional(),
  pageSize: z.coerce.number().int().min(1, "Page size must be 1–100.").max(100).optional(),
  /** Matches patient name (insensitive), phone digits (≥3) or email. */
  q: z.string().trim().max(100, "Search is too long.").optional(),
});

export type AdminPatientsQuery = z.infer<typeof adminPatientsQuerySchema>;

/** Gender values recorded on a patient profile — never inferred. */
export const GENDER_VALUES = ["FEMALE", "MALE", "OTHER", "PREFER_NOT_TO_SAY"] as const;
export const genderSchema = z.enum(GENDER_VALUES);
export type GenderKey = z.infer<typeof genderSchema>;

/**
 * Messaging consent for appointment reminders (Phase E) — recorded by
 * staff as an explicit decision, NEVER inferred. UNKNOWN is the default
 * and reminders fail closed on it (see lib/server/reminders/run.ts).
 */
export const MESSAGING_CONSENT_VALUES = ["UNKNOWN", "GRANTED", "DENIED"] as const;
export const messagingConsentSchema = z.enum(MESSAGING_CONSENT_VALUES);
export type MessagingConsentKey = z.infer<typeof messagingConsentSchema>;

/** POST /api/admin/patients — same shape the booking flow already validates,
 *  plus the optional profile fields only staff may set (Phase B). */
export const createPatientSchema = patientInputSchema.extend({
  address: z
    .string()
    .trim()
    .max(500, "Address is too long (500 characters max).")
    .optional(),
  gender: genderSchema.optional(),
  /** Clinic-local calendar date (YYYY-MM-DD); stored as a DATE column. */
  dateOfBirth: dateKeySchema.optional(),
});

/**
 * PATCH /api/admin/patients/[id] — partial update; at least one field must
 * be present. `email: ""` or `email: null` CLEARS the address; omitting the
 * key leaves it unchanged. The same clearing rule applies to address,
 * gender and dateOfBirth (Phase B).
 */
export const updatePatientSchema = z
  .object({
    fullName: nameSchema.optional(),
    phone: phoneSchema.optional(),
    email: z
      .string()
      .max(200, "Email address is too long.")
      .transform((value) => value.trim())
      .pipe(z.string().regex(/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/, "Enter a valid email address.").or(z.literal("")))
      .transform((value) => (value === "" ? null : value))
      .nullable()
      .optional(),
    address: z
      .string()
      .max(500, "Address is too long (500 characters max).")
      .transform((value) => value.trim())
      .transform((value) => (value === "" ? null : value))
      .nullable()
      .optional(),
    gender: genderSchema.nullable().optional(),
    dateOfBirth: dateKeySchema.nullable().optional(),
    /** Explicit reminder-consent decision (Phase E); omit to leave as-is. */
    messagingConsent: messagingConsentSchema.optional(),
  })
  .refine(
    (value) =>
      value.fullName !== undefined ||
      value.phone !== undefined ||
      value.email !== undefined ||
      value.address !== undefined ||
      value.gender !== undefined ||
      value.dateOfBirth !== undefined ||
      value.messagingConsent !== undefined,
    "Provide at least one field to update.",
  );

export type UpdatePatientInput = z.infer<typeof updatePatientSchema>;

/** POST /api/admin/patients/[id]/notes — internal clinical note body. */
export const clinicalNoteSchema = z.object({
  body: z
    .string()
    .trim()
    .min(1, "Write the note before saving.")
    .max(2000, "Note is too long (2000 characters max)."),
});

export type ClinicalNoteInput = z.infer<typeof clinicalNoteSchema>;

/* ------------------------------------------------------------------ *
 * Admin panel (Phase D) — dental records + private file storage
 * ------------------------------------------------------------------ */

/**
 * Query for GET /api/admin/dental-records — chronological treatment
 * history. `patientId` narrows to one patient's own history; `from`/`to`
 * filter on the clinic-local treatment DATE (inclusive); `q` searches the
 * diagnosis or the patient's name.
 */
export const adminDentalRecordsQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1, "Page must be 1 or more.").max(10_000).optional(),
    pageSize: z.coerce.number().int().min(1, "Page size must be 1–100.").max(100).optional(),
    patientId: z.string().trim().min(1).max(100).optional(),
    from: dateKeySchema.optional(),
    to: dateKeySchema.optional(),
    q: z.string().trim().max(100, "Search is too long.").optional(),
  })
  .refine((value) => !(value.from && value.to) || value.from <= value.to, {
    message: "The range start must be on or before the range end.",
    path: ["from"],
  });

export type AdminDentalRecordQuery = z.infer<typeof adminDentalRecordsQuerySchema>;

/** POST /api/admin/dental-records — create one record (ADMIN only). */
export const createDentalRecordSchema = z
  .object({
    patientId: z.string().trim().min(1, "Choose a patient.").max(100),
    treatmentDate: dateKeySchema,
    chiefComplaints: z
      .string()
      .trim()
      .max(10000, "Chief complaints are too long (10000 characters max).")
      .optional(),
    diagnosis: z
      .string()
      .trim()
      .min(1, "Enter the diagnosis.")
      .max(500, "Diagnosis is too long (500 characters max)."),
    treatmentPlan: z
      .string()
      .trim()
      .max(20000, "Treatment plan is too long (20000 characters max).")
      .optional(),
    treatmentDetails: z
      .string()
      .trim()
      .min(1, "Enter the treatment details.")
      .max(5000, "Treatment details are too long (5000 characters max)."),
    clinicalNotes: z
      .string()
      .trim()
      .max(5000, "Notes are too long (5000 characters max).")
      .optional(),
  })
  .strict();

export type CreateDentalRecordInput = z.infer<typeof createDentalRecordSchema>;

/** PATCH /api/admin/dental-records/[id] — at least one field required. */
export const updateDentalRecordSchema = z
  .object({
    treatmentDate: dateKeySchema.optional(),
    chiefComplaints: z
      .string()
      .trim()
      .max(10000, "Chief complaints are too long (10000 characters max).")
      .nullable()
      .optional(),
    diagnosis: z
      .string()
      .trim()
      .min(1, "Enter the diagnosis.")
      .max(500, "Diagnosis is too long (500 characters max).")
      .optional(),
    treatmentPlan: z
      .string()
      .trim()
      .max(20000, "Treatment plan is too long (20000 characters max).")
      .nullable()
      .optional(),
    treatmentDetails: z
      .string()
      .trim()
      .min(1, "Enter the treatment details.")
      .max(5000, "Treatment details are too long (5000 characters max).")
      .optional(),
    clinicalNotes: z
      .string()
      .trim()
      .max(5000, "Notes are too long (5000 characters max).")
      .nullable()
      .optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.treatmentDate !== undefined ||
      value.chiefComplaints !== undefined ||
      value.diagnosis !== undefined ||
      value.treatmentPlan !== undefined ||
      value.treatmentDetails !== undefined ||
      value.clinicalNotes !== undefined,
    "Provide at least one field to update.",
  );

export type UpdateDentalRecordInput = z.infer<typeof updateDentalRecordSchema>;

/**
 * Image category for the patient gallery (Phase C). Existing files keep
 * the OTHER default; the value is only ever set at upload time.
 */
export const DENTAL_IMAGE_CATEGORIES = [
  "XRAY",
  "OPG",
  "INTRAORAL",
  "EXTRAORAL",
  "OTHER",
] as const;
export const dentalImageCategorySchema = z.enum(DENTAL_IMAGE_CATEGORIES);
export type DentalImageCategoryKey = z.infer<typeof dentalImageCategorySchema>;

/**
 * POST /api/admin/dental-records/[id]/files — upload-init. The client
 * declares the file it is ABOUT to PUT to R2; the server re-validates
 * type/size here AND again at upload-complete (magic bytes + HEAD size),
 * so a lying client can never make a bad object AVAILABLE.
 */
export const initDentalFileSchema = z
  .object({
    originalName: z
      .string()
      .trim()
      .min(1, "File name is required.")
      .max(255, "File name is too long."),
    contentType: z
      .string()
      .trim()
      .min(1, "Content type is required.")
      .max(100, "Content type is too long."),
    byteSize: z
      .number()
      .int("Size must be a whole number of bytes.")
      .min(1, "File is empty.")
      .max(10 * 1024 * 1024, "Files must be 10 MB or smaller."),
    /** Gallery grouping (Phase C); omitted → OTHER. */
    category: dentalImageCategorySchema.optional(),
  })
  .strict();

export type InitDentalFileInput = z.infer<typeof initDentalFileSchema>;

/**
 * POST /api/admin/dental-records/files/[fileId]/complete — no body: the
 * server re-reads the object from storage (HEAD size + magic bytes) and
 * decides AVAILABLE vs REJECTED itself.
 */
export const completeDentalFileSchema = z.object({}).strict();

export type CompleteDentalFileInput = z.infer<typeof completeDentalFileSchema>;

/* ------------------------------------------------------------------ *
 * Phase C — patient image gallery + lab work
 * ------------------------------------------------------------------ */

/**
 * POST /api/admin/dental-records/files/urls — batch presigned GET URLs
 * for the gallery. Caps the batch so one request can never mint an
 * unbounded number of signed links; every issued URL is audited
 * (`dentalfile.download`) individually, exactly like the single-file
 * endpoint.
 */
export const galleryUrlBatchSchema = z
  .object({
    fileIds: z
      .array(z.string().trim().min(1).max(100))
      .min(1, "Provide at least one file id.")
      .max(100, "Request at most 100 images at a time."),
  })
  .strict();

export type GalleryUrlBatchInput = z.infer<typeof galleryUrlBatchSchema>;

/** POST /api/admin/patients/[id]/lab-work — create a lab work order. */
export const createLabWorkSchema = z
  .object({
    labName: z
      .string()
      .trim()
      .min(1, "Enter the lab name.")
      .max(200, "Lab name is too long (200 characters max)."),
    labContact: z
      .string()
      .trim()
      .max(200, "Lab contact is too long (200 characters max).")
      .optional(),
    instructions: z
      .string()
      .trim()
      .min(1, "Enter the work instructions.")
      .max(5000, "Instructions are too long (5000 characters max)."),
    /** Date the work was sent (clinic-local calendar date). */
    dateSent: dateKeySchema,
    /** Expected completion date (clinic-local calendar date, optional). */
    expectedDate: dateKeySchema.optional(),
    /** Agreed cost in integer paise (₹1 = 100 paise) — never a float. */
    costPaise: z
      .number()
      .int("Cost must be a whole number of paise.")
      .min(0, "Cost cannot be negative.")
      .max(100_000_000, "Cost is too large.")
      .optional(),
  })
  .strict();

export type CreateLabWorkInput = z.infer<typeof createLabWorkSchema>;

export const LAB_WORK_STATUSES = ["PENDING", "IN_PROGRESS", "COMPLETED"] as const;
export const labWorkStatusSchema = z.enum(LAB_WORK_STATUSES);
export type LabWorkStatusKey = z.infer<typeof labWorkStatusSchema>;

/**
 * PATCH /api/admin/lab-work/[id] — edit fields and/or advance the status.
 * A status change appends a LabWorkStatusChange row (the history is
 * append-only); an empty patch is rejected.
 */
export const updateLabWorkSchema = z
  .object({
    status: labWorkStatusSchema.optional(),
    /** Optional note recorded on the status-change history row. */
    statusNote: z
      .string()
      .trim()
      .max(1000, "Note is too long (1000 characters max).")
      .optional(),
    labName: z
      .string()
      .trim()
      .min(1, "Enter the lab name.")
      .max(200, "Lab name is too long (200 characters max).")
      .optional(),
    labContact: z
      .string()
      .trim()
      .max(200, "Lab contact is too long (200 characters max).")
      .nullable()
      .optional(),
    instructions: z
      .string()
      .trim()
      .min(1, "Enter the work instructions.")
      .max(5000, "Instructions are too long (5000 characters max).")
      .optional(),
    expectedDate: dateKeySchema.nullable().optional(),
    costPaise: z
      .number()
      .int("Cost must be a whole number of paise.")
      .min(0, "Cost cannot be negative.")
      .max(100_000_000, "Cost is too large.")
      .optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.status !== undefined ||
      value.labName !== undefined ||
      value.labContact !== undefined ||
      value.instructions !== undefined ||
      value.expectedDate !== undefined ||
      value.costPaise !== undefined,
    "Provide at least one field to update.",
  );

export type UpdateLabWorkInput = z.infer<typeof updateLabWorkSchema>;

/* ------------------------------------------------------------------ *
 * Phase D — invoices, payments, reports
 * ------------------------------------------------------------------ */

/** One invoice line. Money is integer paise; the TOTAL is never accepted
 *  from the client — the server recomputes quantity × unitPricePaise. */
export const invoiceLineSchema = z
  .object({
    description: z
      .string()
      .trim()
      .min(1, "Enter a description.")
      .max(500, "Description is too long (500 characters max)."),
    quantity: z
      .number()
      .int("Quantity must be a whole number.")
      .min(1, "Quantity must be at least 1.")
      .max(10000, "Quantity is too large."),
    unitPricePaise: z
      .number()
      .int("Unit price must be a whole number of paise.")
      .min(0, "Unit price cannot be negative.")
      .max(100_000_000, "Unit price is too large."),
  })
  .strict();

export type InvoiceLineInput = z.infer<typeof invoiceLineSchema>;

/** POST /api/admin/patients/[id]/invoices — create an invoice. */
export const createInvoiceSchema = z
  .object({
    /** Issue date (clinic-local calendar date). */
    invoiceDate: dateKeySchema,
    notes: z
      .string()
      .trim()
      .max(5000, "Notes are too long (5000 characters max).")
      .nullable()
      .optional(),
    items: z
      .array(invoiceLineSchema)
      .min(1, "Add at least one line item.")
      .max(100, "An invoice can have at most 100 line items."),
  })
  .strict();

export type CreateInvoiceInput = z.infer<typeof createInvoiceSchema>;

export const PAYMENT_METHODS = ["CASH", "UPI", "CARD", "BANK_TRANSFER", "OTHER"] as const;
export const paymentMethodSchema = z.enum(PAYMENT_METHODS);
export type PaymentMethodKey = z.infer<typeof paymentMethodSchema>;

/** POST /api/admin/invoices/[id]/payments — record a payment (or a
 *  correction of an earlier one; the original row is never edited). */
export const recordPaymentSchema = z
  .object({
    amountPaise: z
      .number()
      .int("Amount must be a whole number of paise.")
      .min(1, "Amount must be greater than zero.")
      .max(100_000_000, "Amount is too large."),
    /** Date the money was received (clinic-local calendar date). */
    paidAt: dateKeySchema,
    method: paymentMethodSchema,
    note: z
      .string()
      .trim()
      .max(1000, "Note is too long (1000 characters max).")
      .optional(),
    /** The payment this row CORRECTS — its original is voided, not edited. */
    correctsId: z.string().trim().min(1).max(100).optional(),
  })
  .strict();

export type RecordPaymentInput = z.infer<typeof recordPaymentSchema>;

/** PATCH /api/admin/invoices/[id] — void the invoice and/or edit notes. */
export const updateInvoiceSchema = z
  .object({
    action: z.literal("void").optional(),
    notes: z
      .string()
      .trim()
      .max(5000, "Notes are too long (5000 characters max).")
      .nullable()
      .optional(),
  })
  .strict()
  .refine(
    (value) => value.action !== undefined || value.notes !== undefined,
    "Provide at least one field to update.",
  );

export type UpdateInvoiceInput = z.infer<typeof updateInvoiceSchema>;

/**
 * GET /api/admin/reports — clinic report over a date range. Both bounds
 * are clinic-local calendar dates; a missing `to` means "through today"
 * and a missing `from` means "30 days back" (resolved server-side).
 */
export const reportsQuerySchema = z
  .object({
    from: dateKeySchema.optional(),
    to: dateKeySchema.optional(),
  })
  .strict()
  .refine(
    (value) => !value.from || !value.to || value.from <= value.to,
    "`from` must be on or before `to`.",
  );

export type ReportsQueryInput = z.infer<typeof reportsQuerySchema>;

/**
 * POST /api/admin/dental-records/cleanup — a manual FULL run (Jobs A–D).
 * Body is optional and strict (no parameters in V1; the throttle and the
 * soft time budget are enforced server-side).
 */
export const manualCleanupSchema = z
  .object({
    /** Present ⇒ the caller explicitly accepts a full orphan sweep (Job D). */
    confirm: z.literal(true).optional(),
  })
  .strict()
  .optional();

export type ManualCleanupInput = z.infer<typeof manualCleanupSchema>;

/* ------------------------------------------------------------------ *
 * Admin panel (Phase B) — appointment list query
 * ------------------------------------------------------------------ */

/**
 * Query for GET /api/admin/appointments.
 *
 *  - List mode (default): paginated, sorted by start time ascending.
 *    `date` filters to one clinic-local day inside the pagination.
 *  - Range mode: `from`/`to` fetch every appointment in the clinic-local
 *    window for the calendar views — no pagination (a lone bound is a
 *    single-day range).
 *  - `q` searches patient name (case-insensitive), phone (digits) and the
 *    public appointment id.
 */
export const adminAppointmentsQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1, "Page must be 1 or more.").max(10_000).optional(),
    pageSize: z.coerce.number().int().min(1, "Page size must be 1–100.").max(100).optional(),
    q: z.string().trim().max(100, "Search is too long.").optional(),
    status: appointmentStatusSchema.optional(),
    date: dateKeySchema.optional(),
    from: dateKeySchema.optional(),
    to: dateKeySchema.optional(),
    doctorSlug: slugSchema.optional(),
    serviceSlug: slugSchema.optional(),
  })
  .refine((value) => !(value.date && (value.from || value.to)), {
    message: "Provide either a single date or a date range — not both.",
    path: ["date"],
  })
  .refine((value) => !(value.from && value.to) || value.from <= value.to, {
    message: "The range start must be on or before the range end.",
    path: ["from"],
  });

export type AdminAppointmentsQuery = z.infer<typeof adminAppointmentsQuerySchema>;

export const loginSchema = z.object({
  email: z.string().trim().max(200).regex(/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/, "Invalid email."),
  password: z.string().min(1, "Password is required.").max(200, "Password is too long."),
});

/* ------------------------------------------------------------------ *
 * Phase E — appointment reminders
 * ------------------------------------------------------------------ */

const REMINDER_PLACEHOLDER_SET = new Set<string>(REMINDER_PLACEHOLDERS);
const REQUIRED_TEMPLATE_TOKENS = ["{patientName}", "{date}", "{time}"];

/**
 * PATCH /api/admin/settings — the editable reminder template (ADMIN).
 * `null` or `""` clears the custom template and reverts to the built-in
 * default. Non-empty templates must use only known placeholders and must
 * keep `{patientName}`, `{date}` and `{time}` — a reminder without them
 * would reach a patient missing the essentials.
 */
export const updateReminderTemplateSchema = z
  .object({
    reminderTemplate: z
      .string()
      .max(2000, "Template is too long (2000 characters max).")
      .transform((value) => value.trim())
      .nullable(),
  })
  .refine(
    (value) => {
      if (!value.reminderTemplate) return true;
      const tokens = [...value.reminderTemplate.matchAll(/\{(\w+)\}/g)].map(
        (match) => `{${match[1]}}`,
      );
      return tokens.every((token) => REMINDER_PLACEHOLDER_SET.has(token));
    },
    "Template uses a placeholder that does not exist — check the allowed list.",
  )
  .refine(
    (value) => {
      if (!value.reminderTemplate) return true;
      return REQUIRED_TEMPLATE_TOKENS.every((token) => value.reminderTemplate!.includes(token));
    },
    "A reminder must include {patientName}, {date} and {time}.",
  );

export type UpdateReminderTemplateInput = z.infer<typeof updateReminderTemplateSchema>;

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

/** Zod issues → `{ "field.path": "message" }` for the API error envelope. */
export function zodFieldsFromError(error: z.ZodError): ApiFieldErrors {
  const fields: ApiFieldErrors = {};
  for (const issue of error.issues) {
    const key = issue.path.length > 0 ? issue.path.join(".") : "_";
    if (!fields[key]) fields[key] = issue.message;
  }
  return fields;
}

/**
 * Runs `schema.safeParse` and returns either the typed data or the first
 * field-error map (never throws).
 */
export function safeParseWith<T>(
  schema: z.ZodType<T>,
  input: unknown,
): { ok: true; data: T } | { ok: false; fields: ApiFieldErrors } {
  const result = schema.safeParse(input);
  if (result.success) return { ok: true, data: result.data };
  return { ok: false, fields: zodFieldsFromError(result.error) };
}

/** Guarded JSON body parse — invalid JSON becomes a validation error. */
export function parseJsonBody(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}
