/**
 * Browser-side helpers for the admin API.
 *
 * Same conventions as lib/client/appointments.ts: failures surface as
 * `ApiClientError` with the server's safe error code and optional field
 * messages, so components never parse response bodies themselves. Nothing is
 * persisted outside React state — no localStorage, no client-side secrets.
 */

import { ApiClientError, type ApiErrorBody } from "./appointments";

// Re-exported so admin consumers can import everything from this module.
export { ApiClientError };

export type AppointmentStatusKey =
  | "PENDING"
  | "CONFIRMED"
  | "CANCELLED"
  | "COMPLETED"
  | "NO_SHOW";

export type AdminStats = {
  timezone: string;
  generatedAt: string;
  totals: { appointments: number; patients: number };
  today: { date: string; total: number } & Record<AppointmentStatusKey, number>;
  byStatus: Record<AppointmentStatusKey, number>;
  week: Array<{ date: string; count: number }>;
  upcoming: Array<{
    publicId: string;
    startsAt: string;
    status: AppointmentStatusKey;
    service: string;
    doctor: string;
    patient: { fullName: string; phone: string };
  }>;
  recentActivity: Array<{
    id: string;
    action: string;
    entityType: string;
    entityId: string | null;
    staffName: string | null;
    createdAt: string;
  }>;
};

export type AdminStaff = { fullName: string; role: "ADMIN" | "STAFF" };

async function readError(response: Response): Promise<ApiClientError> {
  let body: ApiErrorBody = {};
  try {
    body = (await response.json()) as ApiErrorBody;
  } catch {
    // Non-JSON error body — fall back to a generic message below.
  }
  return new ApiClientError(
    response.status,
    body.error?.code ?? "INTERNAL",
    body.error?.message ?? "Something went wrong. Please try again.",
    body.error?.fields,
  );
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch {
    throw new ApiClientError(
      0,
      "NETWORK",
      "We could not reach the server. Check your connection and try again.",
    );
  }
  if (!response.ok) throw await readError(response);
  return (await response.json()) as T;
}

/** Signs in and returns the minimal staff identity (cookie set server-side). */
export function loginStaff(
  email: string,
  password: string,
): Promise<{ staff: AdminStaff }> {
  return requestJson<{ staff: AdminStaff }>("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
}

/** Ends the session (idempotent). */
export function logoutStaff(): Promise<{ ok: boolean }> {
  return requestJson<{ ok: boolean }>("/api/auth/logout", {
    method: "POST",
    headers: { "content-type": "application/json" },
  });
}

/** Dashboard aggregates for the signed-in staff member. */
export function fetchAdminStats(signal?: AbortSignal): Promise<AdminStats> {
  return requestJson<{ stats: AdminStats }>("/api/admin/stats", {
    headers: { accept: "application/json" },
    cache: "no-store",
    ...(signal ? { signal } : {}),
  }).then((body) => body.stats);
}

/* ------------------------------------------------------------------ *
 * Appointments (Phase B)
 * ------------------------------------------------------------------ */

export type AdminAppointment = {
  publicId: string;
  status: AppointmentStatusKey;
  startsAt: string;
  endsAt: string;
  source: "WEBSITE" | "WHATSAPP" | "STAFF";
  patientNotes: string | null;
  cancellationReason: string | null;
  createdAt: string;
  service: { slug: string; name: string };
  doctor: { slug: string; name: string };
  /** Staff view — includes contact details; never cached outside state. */
  patient: { fullName: string; phone: string; email: string | null };
};

export type AdminAppointmentsParams = {
  page?: number;
  pageSize?: number;
  q?: string;
  status?: AppointmentStatusKey;
  date?: string;
  from?: string;
  to?: string;
  doctorSlug?: string;
  serviceSlug?: string;
};

export type AdminAppointmentsResult = {
  appointments: AdminAppointment[];
  pagination: { page: number; pageSize: number; total: number; totalPages: number } | null;
  range: { from: string; to: string; truncated: boolean } | null;
};

export type AdminAppointmentOptions = {
  doctors: Array<{ slug: string; name: string }>;
  services: Array<{ slug: string; name: string; durationMinutes: number }>;
  timezone: string;
  today: string;
};

export type AdminSettings = {
  staff: { fullName: string; email: string; role: "ADMIN" | "STAFF"; joinedAt: string };
  clinic: { name: string; timezone: string };
  slotIntervalMinutes: number;
  bookingPolicy: "MANUAL_APPROVAL" | "AUTO_CONFIRM";
  hours: Array<{
    weekday: number;
    closed: boolean;
    opensAtMinutes: number;
    closesAtMinutes: number;
    breakStartMinutes: number | null;
    breakEndMinutes: number | null;
  }>;
  /** Custom reminder template (Phase E); null = built-in default applies. */
  reminderTemplate: string | null;
  /** The built-in default text — shown when `reminderTemplate` is null. */
  reminderTemplateDefault: string;
};

/** Save the reminder template (ADMIN; `null` reverts to the default). */
export function updateReminderTemplate(
  reminderTemplate: string | null,
): Promise<{ reminderTemplate: string | null }> {
  return requestJson<{ reminderTemplate: string | null }>("/api/admin/settings", {
    method: "PATCH",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ reminderTemplate }),
    cache: "no-store",
  });
}

function toQueryString(params: Record<string, string | number | undefined>): URLSearchParams {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === "") continue;
    search.set(key, String(value));
  }
  return search;
}

/** Paginated list or bounded range of appointments (staff view, PII). */
export function fetchAdminAppointments(
  params: AdminAppointmentsParams = {},
  signal?: AbortSignal,
): Promise<AdminAppointmentsResult> {
  const search = toQueryString(params);
  return requestJson<AdminAppointmentsResult>(`/api/admin/appointments?${search.toString()}`, {
    headers: { accept: "application/json" },
    cache: "no-store",
    ...(signal ? { signal } : {}),
  });
}

/** Filter options + clinic timezone/today key. */
export function fetchAdminAppointmentOptions(signal?: AbortSignal): Promise<AdminAppointmentOptions> {
  return requestJson<AdminAppointmentOptions>("/api/admin/appointments/options", {
    headers: { accept: "application/json" },
    cache: "no-store",
    ...(signal ? { signal } : {}),
  });
}

/** One appointment incl. patient contact (existing staff detail endpoint). */
export function fetchAdminAppointment(
  publicId: string,
  signal?: AbortSignal,
): Promise<AdminAppointment> {
  return requestJson<{ appointment: AdminAppointment }>(
    `/api/appointments/${encodeURIComponent(publicId)}`,
    {
      headers: { accept: "application/json" },
      cache: "no-store",
      ...(signal ? { signal } : {}),
    },
  ).then((body) => body.appointment);
}

export type AppointmentUpdate = {
  status?: AppointmentStatusKey;
  cancellationReason?: string;
  startsAt?: string;
};

/** Status transitions + reschedule (existing conflict-safe, audited endpoint). */
export function updateAdminAppointment(
  publicId: string,
  update: AppointmentUpdate,
): Promise<AdminAppointment> {
  return requestJson<{ appointment: AdminAppointment }>(
    `/api/appointments/${encodeURIComponent(publicId)}`,
    {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(update),
    },
  ).then((body) => body.appointment);
}

/** Cancel with an optional reason (existing dedicated cancel endpoint). */
export function cancelAdminAppointment(
  publicId: string,
  reason?: string,
): Promise<AdminAppointment> {
  return requestJson<{ appointment: AdminAppointment }>(
    `/api/appointments/${encodeURIComponent(publicId)}/cancel`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(reason ? { reason } : {}),
    },
  ).then((body) => body.appointment);
}

/** Read-only clinic configuration + own staff profile. */
export function fetchAdminSettings(signal?: AbortSignal): Promise<AdminSettings> {
  return requestJson<{ settings: AdminSettings }>("/api/admin/settings", {
    headers: { accept: "application/json" },
    cache: "no-store",
    ...(signal ? { signal } : {}),
  }).then((body) => body.settings);
}

/* ------------------------------------------------------------------ *
 * Patients (Phase C)
 * ------------------------------------------------------------------ */

export type AdminPatientListItem = {
  id: string;
  fullName: string;
  phone: string;
  email: string | null;
  createdAt: string;
  appointmentCount: number;
};

export type AdminPatientsParams = {
  page?: number;
  pageSize?: number;
  /** Patient name / phone digits / email. */
  q?: string;
};

export type AdminPatientsResult = {
  /** IANA clinic timezone for date rendering. */
  timezone: string;
  patients: AdminPatientListItem[];
  pagination: { page: number; pageSize: number; total: number; totalPages: number };
};

export type AdminPatientAppointment = {
  publicId: string;
  status: AppointmentStatusKey;
  startsAt: string;
  endsAt: string;
  source: "WEBSITE" | "WHATSAPP" | "STAFF";
  service: { slug: string; name: string };
  doctor: { slug: string; name: string };
  /** Latest reminder row for this appointment (Phase E); null = never armed. */
  reminder: {
    status: "SCHEDULED" | "SENT" | "FAILED" | "SKIPPED" | "CANCELLED";
    /** `YYYY-MM-DD` the reminder targets. */
    scheduledDate: string;
    sentAt: string | null;
    provider: string | null;
    failureReason: string | null;
  } | null;
};

export type AdminTreatmentHistoryItem = {
  service: { slug: string; name: string };
  sessions: number;
  lastAt: string;
};

export type AdminClinicalNote = {
  id: string;
  body: string;
  createdAt: string;
  author: string | null;
};

export type AdminPatientProfile = {
  timezone: string;
  patient: {
    id: string;
    fullName: string;
    phone: string;
    email: string | null;
    address: string | null;
    gender: "FEMALE" | "MALE" | "OTHER" | "PREFER_NOT_TO_SAY" | null;
    /** `YYYY-MM-DD` or null when not recorded. */
    dateOfBirth: string | null;
    /** Reminder consent — UNKNOWN fails closed (no message is ever sent). */
    messagingConsent: "UNKNOWN" | "GRANTED" | "DENIED";
    /** When staff recorded the current decision; null while UNKNOWN. */
    messagingConsentAt: string | null;
    createdAt: string;
    updatedAt: string;
    appointmentCount: number;
  };
  appointments: AdminPatientAppointment[];
  treatments: AdminTreatmentHistoryItem[];
  /** ADMIN only — `null` (never note content) for limited STAFF views. */
  clinicalNotes: AdminClinicalNote[] | null;
  clinicalNotesTotal: number | null;
  /** ADMIN only — visit records, newest first (null for STAFF views). */
  dentalRecords: AdminPatientVisit[] | null;
  dentalRecordsTotal: number | null;
  permissions: { canEdit: boolean; canAddNotes: boolean };
};

/** One visit record (DentalRecord) shown on the patient profile. */
export type AdminPatientVisit = {
  id: string;
  /** Clinic-local treatment date (`YYYY-MM-DD`), newest first. */
  treatmentDate: string;
  chiefComplaints: string | null;
  diagnosis: string;
  treatmentPlan: string | null;
  treatmentDetails: string;
  clinicalNotes: string | null;
  author: string | null;
  fileCount: number;
  availableFileCount: number;
  createdAt: string;
  updatedAt: string;
};

export type PatientCreateInput = {
  fullName: string;
  phone: string;
  email?: string;
  address?: string;
  gender?: "FEMALE" | "MALE" | "OTHER" | "PREFER_NOT_TO_SAY";
  /** `YYYY-MM-DD` (clinic-local calendar date). */
  dateOfBirth?: string;
};

export type PatientUpdateInput = {
  fullName?: string;
  phone?: string;
  /** `""` or `null` clears the address; omit to leave it unchanged. */
  email?: string | null;
  address?: string | null;
  gender?: "FEMALE" | "MALE" | "OTHER" | "PREFER_NOT_TO_SAY" | null;
  /** `""` or `null` clears the date of birth; omit to leave it unchanged. */
  dateOfBirth?: string | null;
  /** Explicit reminder-consent decision; omit to leave it unchanged. */
  messagingConsent?: "UNKNOWN" | "GRANTED" | "DENIED";
};

/** Paginated patient directory (name / phone / email search). */
export function fetchAdminPatients(
  params: AdminPatientsParams = {},
  signal?: AbortSignal,
): Promise<AdminPatientsResult> {
  const search = toQueryString(params);
  return requestJson<AdminPatientsResult>(`/api/admin/patients?${search.toString()}`, {
    headers: { accept: "application/json" },
    cache: "no-store",
    ...(signal ? { signal } : {}),
  });
}

/** Complete patient profile (clinical notes only for ADMIN sessions). */
export function fetchAdminPatient(id: string, signal?: AbortSignal): Promise<AdminPatientProfile> {
  return requestJson<AdminPatientProfile>(`/api/admin/patients/${encodeURIComponent(id)}`, {
    headers: { accept: "application/json" },
    cache: "no-store",
    ...(signal ? { signal } : {}),
  });
}

/** Register a new patient (ADMIN). */
export function createAdminPatient(input: PatientCreateInput): Promise<AdminPatientListItem> {
  return requestJson<{ patient: AdminPatientListItem }>("/api/admin/patients", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  }).then((body) => body.patient);
}

/** Edit patient information (ADMIN). */
export function updateAdminPatient(
  id: string,
  patch: PatientUpdateInput,
): Promise<AdminPatientListItem> {
  return requestJson<{ patient: AdminPatientListItem }>(
    `/api/admin/patients/${encodeURIComponent(id)}`,
    {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    },
  ).then((body) => body.patient);
}

/** Add an internal clinical note (ADMIN). */
export function addClinicalNote(id: string, body: string): Promise<AdminClinicalNote> {
  return requestJson<{ note: AdminClinicalNote }>(
    `/api/admin/patients/${encodeURIComponent(id)}/notes`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ body }),
    },
  ).then((result) => result.note);
}

/* ------------------------------------------------------------------ *
 * Dental records + private file storage (Phase D)
 * ------------------------------------------------------------------ */

export type DentalFileStatusKey = "PENDING" | "AVAILABLE" | "REJECTED" | "DELETING";

export type AdminDentalRecordListItem = {
  id: string;
  patientId: string;
  patientName: string;
  /** Clinic-local treatment date (`YYYY-MM-DD`). */
  treatmentDate: string;
  diagnosis: string;
  fileCount: number;
  availableFileCount: number;
  createdAt: string;
  updatedAt: string;
};

export type AdminDentalRecordsParams = {
  page?: number;
  pageSize?: number;
  patientId?: string;
  /** Inclusive treatment-date range (`YYYY-MM-DD`). */
  from?: string;
  to?: string;
  q?: string;
};

export type AdminDentalRecordsResult = {
  timezone: string;
  records: AdminDentalRecordListItem[];
  pagination: { page: number; pageSize: number; total: number; totalPages: number };
};

export type AdminDentalFile = {
  id: string;
  originalName: string;
  contentType: string;
  byteSize: number;
  status: DentalFileStatusKey;
  /** Gallery grouping (Phase C); legacy rows are OTHER. */
  category: DentalImageCategoryKey;
  createdAt: string;
  updatedAt: string;
};

export type AdminDentalRecordDetail = {
  timezone: string;
  record: {
    id: string;
    patientId: string;
    patientName: string;
    treatmentDate: string;
    chiefComplaints: string | null;
    diagnosis: string;
    treatmentPlan: string | null;
    treatmentDetails: string;
    clinicalNotes: string | null;
    author: string | null;
    createdAt: string;
    updatedAt: string;
  };
  files: AdminDentalFile[];
  /** F-5: total file count for the record (not limited by the list cap). */
  filesTotal: number;
  /** F-5: true when `files` was capped — the list is never silently cut. */
  truncated: boolean;
  permissions: { canEdit: boolean; canDelete: boolean };
};

export type DentalRecordCreateInput = {
  patientId: string;
  treatmentDate: string;
  chiefComplaints?: string;
  diagnosis: string;
  treatmentPlan?: string;
  treatmentDetails: string;
  clinicalNotes?: string;
};

export type DentalRecordUpdateInput = {
  treatmentDate?: string;
  /** `null` clears the field — the key being present is what clears it. */
  chiefComplaints?: string | null;
  diagnosis?: string;
  treatmentPlan?: string | null;
  treatmentDetails?: string;
  clinicalNotes?: string | null;
};

export type DentalFileInitInput = {
  originalName: string;
  contentType: string;
  byteSize: number;
  /** Gallery grouping (Phase C); omitted → OTHER server-side. */
  category?: DentalImageCategoryKey;
};

export type DentalUploadTicket = {
  id: string;
  upload: {
    url: string;
    method: "PUT";
    /** Signed — the browser MUST send exactly these headers on the PUT. */
    headers: Record<string, string>;
    expiresAt: string;
  };
};

export type DentalCompletedFile = {
  id: string;
  status: "AVAILABLE" | "REJECTED";
  originalName: string;
  contentType: string;
  byteSize: number;
  reason?: string;
};

export type DentalCleanupRun = {
  runId: string;
  mode: "throttle" | "full";
  startedAt: string;
  finishedAt: string;
  t0: string;
  leaseAcquired: boolean;
  stoppedBy: "complete" | "budget" | "deadline" | "lease_busy" | "no_database";
  jobs: Array<{
    job: "sweep" | "delete" | "purge" | "reconcile";
    processed: number;
    counts: Record<string, number>;
    skipped?: string;
    cursorComplete?: boolean;
  }>;
  cursor: string | null;
  cursorCycleComplete: boolean;
};

/** Paginated dental-record history (newest treatment date first). */
export function fetchAdminDentalRecords(
  params: AdminDentalRecordsParams = {},
  signal?: AbortSignal,
): Promise<AdminDentalRecordsResult> {
  const search = toQueryString(params);
  return requestJson<AdminDentalRecordsResult>(`/api/admin/dental-records?${search.toString()}`, {
    headers: { accept: "application/json" },
    cache: "no-store",
    ...(signal ? { signal } : {}),
  });
}

/** One record + its files (ADMIN). */
export function fetchAdminDentalRecord(
  id: string,
  signal?: AbortSignal,
): Promise<AdminDentalRecordDetail> {
  return requestJson<AdminDentalRecordDetail>(
    `/api/admin/dental-records/${encodeURIComponent(id)}`,
    {
      headers: { accept: "application/json" },
      cache: "no-store",
      ...(signal ? { signal } : {}),
    },
  );
}

/** Create a dental record (ADMIN, audited). */
export function createAdminDentalRecord(
  input: DentalRecordCreateInput,
): Promise<AdminDentalRecordListItem> {
  return requestJson<{ record: AdminDentalRecordListItem }>("/api/admin/dental-records", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  }).then((body) => body.record);
}

/** Edit a dental record (ADMIN, audited). */
export function updateAdminDentalRecord(
  id: string,
  patch: DentalRecordUpdateInput,
): Promise<AdminDentalRecordListItem> {
  return requestJson<{ record: AdminDentalRecordListItem }>(
    `/api/admin/dental-records/${encodeURIComponent(id)}`,
    {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    },
  ).then((body) => body.record);
}

/** Soft-delete a record and queue its files (ADMIN, audited). */
export function deleteAdminDentalRecord(
  id: string,
): Promise<{ recordId: string; filesQueued: number }> {
  return requestJson<{ recordId: string; filesQueued: number }>(
    `/api/admin/dental-records/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
}

/** Step 1 of upload — reserves the file and returns the presigned PUT. */
export function initDentalFile(
  recordId: string,
  input: DentalFileInitInput,
): Promise<DentalUploadTicket> {
  return requestJson<{ file: DentalUploadTicket }>(
    `/api/admin/dental-records/${encodeURIComponent(recordId)}/files`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    },
  ).then((body) => body.file);
}

/** Step 2 of upload — server verifies the stored bytes (AVAILABLE/REJECTED). */
export function completeDentalFile(fileId: string): Promise<DentalCompletedFile> {
  return requestJson<{ file: DentalCompletedFile }>(
    `/api/admin/dental-records/files/${encodeURIComponent(fileId)}/complete`,
    { method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
  ).then((body) => body.file);
}

/** Short-lived presigned download URL (each call is audited server-side). */
export function fetchDentalFileUrl(fileId: string): Promise<{ url: string; expiresAt: string }> {
  return requestJson<{ url: string; expiresAt: string }>(
    `/api/admin/dental-records/files/${encodeURIComponent(fileId)}/url`,
    { headers: { accept: "application/json" }, cache: "no-store" },
  );
}

/** Delete a file (ADMIN, audited intent first). */
export function deleteDentalFile(
  fileId: string,
): Promise<{ deleted: boolean; queued: boolean }> {
  return requestJson<{ deleted: boolean; queued: boolean }>(
    `/api/admin/dental-records/files/${encodeURIComponent(fileId)}`,
    { method: "DELETE" },
  );
}

/** Manual cleanup — "throttle" sweeps A–C only, "full" runs A–D. */
export function runDentalCleanup(mode: "throttle" | "full"): Promise<DentalCleanupRun> {
  return requestJson<{ run: DentalCleanupRun }>("/api/admin/dental-records/cleanup", {
    method: mode === "full" ? "POST" : "GET",
    headers: { accept: "application/json" },
    cache: "no-store",
  }).then((body) => body.run);
}

/* ------------------------------------------------------------------ *
 * Image gallery (Phase C)
 * ------------------------------------------------------------------ */

export type DentalImageCategoryKey = "XRAY" | "OPG" | "INTRAORAL" | "EXTRAORAL" | "OTHER";

export type PatientImageItem = {
  id: string;
  recordId: string;
  originalName: string;
  contentType: string;
  byteSize: number;
  category: DentalImageCategoryKey;
  createdAt: string;
};

export type PatientImageGroup = {
  recordId: string;
  /** Clinic-local treatment date (`YYYY-MM-DD`). */
  treatmentDate: string;
  diagnosis: string;
  images: PatientImageItem[];
};

export type PatientGallery = {
  timezone: string;
  groups: PatientImageGroup[];
  /** Images matching the filter (may exceed what was returned). */
  total: number;
  /** Per-category counts across the whole patient (filter chips). */
  counts: Record<DentalImageCategoryKey, number>;
};

/** Gallery metadata for one patient (ADMIN). Bytes are never in this payload. */
export function fetchPatientGallery(
  patientId: string,
  category?: DentalImageCategoryKey,
  signal?: AbortSignal,
): Promise<PatientGallery> {
  const search = category ? `?category=${encodeURIComponent(category)}` : "";
  return requestJson<{ gallery: PatientGallery }>(
    `/api/admin/patients/${encodeURIComponent(patientId)}/images${search}`,
    {
      headers: { accept: "application/json" },
      cache: "no-store",
      ...(signal ? { signal } : {}),
    },
  ).then((body) => body.gallery);
}

/** Batch presigned URLs for gallery thumbnails (each issuance is audited). */
export function requestImageUrls(
  fileIds: string[],
): Promise<Array<{ fileId: string; url: string; expiresAt: string }>> {
  return requestJson<{ files: Array<{ fileId: string; url: string; expiresAt: string }> }>(
    "/api/admin/dental-records/files/urls",
    {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ fileIds }),
      cache: "no-store",
    },
  ).then((body) => body.files);
}

/* ------------------------------------------------------------------ *
 * Lab work (Phase C)
 * ------------------------------------------------------------------ */

export type LabWorkStatusKey = "PENDING" | "IN_PROGRESS" | "COMPLETED";
/** Whether the CLINIC has paid the lab for this sample (Module 1). */
export type LabPaymentStatusKey = "UNPAID" | "PAID";
/** Every status a sample can hold — RECEIVED is server-derived from
 *  `receivedOn` (enter the date → RECEIVED, clear it → back to PENDING). */
export type LabSampleStatusKey = LabWorkStatusKey | "RECEIVED";

export type AdminLabWorkStatusChange = {
  id: string;
  from: LabSampleStatusKey | null;
  to: LabSampleStatusKey;
  note: string | null;
  actor: string | null;
  createdAt: string;
};

export type AdminLabWorkItem = {
  id: string;
  /** Server-generated unique sample id (LAB-2026-0001). */
  sampleId: string;
  patientId: string;
  patientName: string;
  /** Registry link — null for pre-registry rows (`labName` still renders). */
  labId: string | null;
  labName: string;
  labActive: boolean | null;
  labContact: string | null;
  instructions: string;
  toothNumber: string | null;
  /** `YYYY-MM-DD` (clinic-local calendar date). */
  dateSent: string;
  expectedDate: string | null;
  /** `YYYY-MM-DD` — presence ⇔ status RECEIVED (server-enforced). */
  receivedOn: string | null;
  costPaise: number;
  paymentStatus: LabPaymentStatusKey;
  status: LabSampleStatusKey;
  notes: string | null;
  author: string | null;
  createdAt: string;
  updatedAt: string;
  /** Append-only status history, newest first. */
  history: AdminLabWorkStatusChange[];
};

export type LabWorkCreateInput = {
  /** Registry link (Module 1) — when set, `labName` is re-read server-side. */
  labId?: string;
  labName: string;
  labContact?: string;
  instructions: string;
  /** Tooth number(s) this work relates to (e.g. "36", "11,12"). */
  toothNumber?: string;
  dateSent: string;
  expectedDate?: string;
  /** Enter → server flips status to RECEIVED; omitted → PENDING. */
  receivedOn?: string;
  costPaise?: number;
  paymentStatus?: LabPaymentStatusKey;
  notes?: string;
};

export type LabWorkUpdateInput = {
  status?: LabWorkStatusKey;
  statusNote?: string;
  labId?: string | null;
  labName?: string;
  labContact?: string | null;
  instructions?: string;
  toothNumber?: string | null;
  dateSent?: string;
  expectedDate?: string | null;
  /** Enter → RECEIVED, clear (`null`) → PENDING (server-enforced). */
  receivedOn?: string | null;
  costPaise?: number;
  paymentStatus?: LabPaymentStatusKey;
  notes?: string | null;
};

/** Lab work orders for one patient (ADMIN), newest sent first. */
export function fetchPatientLabWorks(
  patientId: string,
  signal?: AbortSignal,
): Promise<AdminLabWorkItem[]> {
  return requestJson<{ labWorks: AdminLabWorkItem[] }>(
    `/api/admin/patients/${encodeURIComponent(patientId)}/lab-work`,
    {
      headers: { accept: "application/json" },
      cache: "no-store",
      ...(signal ? { signal } : {}),
    },
  ).then((body) => body.labWorks);
}

/** Create a lab work order (ADMIN, audited). */
export function createPatientLabWork(
  patientId: string,
  input: LabWorkCreateInput,
): Promise<AdminLabWorkItem> {
  return requestJson<{ labWork: AdminLabWorkItem }>(
    `/api/admin/patients/${encodeURIComponent(patientId)}/lab-work`,
    {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(input),
      cache: "no-store",
    },
  ).then((body) => body.labWork);
}

/** Edit a lab work order / advance its status (ADMIN, audited). */
export function updateLabWorkOrder(
  id: string,
  patch: LabWorkUpdateInput,
): Promise<AdminLabWorkItem> {
  return requestJson<{ labWork: AdminLabWorkItem }>(
    `/api/admin/lab-work/${encodeURIComponent(id)}`,
    {
      method: "PATCH",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(patch),
      cache: "no-store",
    },
  ).then((body) => body.labWork);
}

/* ------------------------------------------------------------------ *
 * Invoices & payments (Phase D)
 * ------------------------------------------------------------------ */

export type InvoiceStatusKey = "DRAFT" | "UNPAID" | "PARTIALLY_PAID" | "PAID" | "VOID";
export type PaymentMethodKey = "CASH" | "UPI" | "CARD" | "BANK_TRANSFER" | "OTHER";
export type PaymentKindKey = "PAYMENT" | "CORRECTION";
export type InvoiceItemKindKey = "LAB" | "DENTIST";
export type InvoiceDiscountTypeKey = "NONE" | "PERCENT" | "FIXED";

export type AdminInvoiceLine = {
  id: string;
  kind: InvoiceItemKindKey;
  /** LAB lines: the sample this charge bills (null once VOID-severed). */
  labWorkId: string | null;
  toothNumber: string | null;
  labName: string | null;
  description: string;
  quantity: number;
  unitPricePaise: number;
  amountPaise: number;
};

export type AdminInvoicePayment = {
  id: string;
  amountPaise: number;
  /** `YYYY-MM-DD` (clinic-local date money was received). */
  paidAt: string;
  method: PaymentMethodKey;
  kind: PaymentKindKey;
  correctsId: string | null;
  /** Set when a correction superseded this row — excluded from totals. */
  voidedAt: string | null;
  note: string | null;
  actor: string | null;
  createdAt: string;
};

export type AdminInvoiceDetail = {
  id: string;
  invoiceNumber: string;
  patientId: string;
  patientName: string;
  patientPhone: string;
  /** `YYYY-MM-DD`. */
  invoiceDate: string;
  /** Σ line items (paise) — server-computed. */
  subtotalPaise: number;
  discountPaise: number;
  discountType: InvoiceDiscountTypeKey;
  /** PERCENT → basis points (10000 = 100%); FIXED → paise. */
  discountValue: number;
  previousOutstandingPaise: number;
  advancePaise: number;
  /** Grand total = max(0, subtotal − discount) + previous outstanding. */
  totalPaise: number;
  paidPaise: number;
  /** Remaining = max(0, grand total − advance − recorded payments). */
  balancePaise: number;
  status: InvoiceStatusKey;
  doctorId: string | null;
  doctorName: string | null;
  doctorQualifications: string | null;
  notes: string | null;
  author: string | null;
  createdAt: string;
  updatedAt: string;
  items: AdminInvoiceLine[];
  payments: AdminInvoicePayment[];
};

export type InvoiceLineInput = {
  description: string;
  quantity: number;
  /** Integer paise — the server recomputes amounts and the total. */
  unitPricePaise: number;
};

export type InvoiceCreateInput = {
  invoiceDate: string;
  notes?: string | null;
  items: InvoiceLineInput[];
};

export type InvoiceUpdateInput = {
  action?: "void";
  notes?: string | null;
};

export type PaymentCreateInput = {
  amountPaise: number;
  paidAt: string;
  method: PaymentMethodKey;
  note?: string;
  /** CORRECTION target: the original is voided, never edited. */
  correctsId?: string;
};

/** Invoices for one patient (ADMIN), newest issue date first. */
export function fetchPatientInvoices(
  patientId: string,
  signal?: AbortSignal,
): Promise<AdminInvoiceDetail[]> {
  return requestJson<{ invoices: AdminInvoiceDetail[] }>(
    `/api/admin/patients/${encodeURIComponent(patientId)}/invoices`,
    {
      headers: { accept: "application/json" },
      cache: "no-store",
      ...(signal ? { signal } : {}),
    },
  ).then((body) => body.invoices);
}

/** Create an invoice (ADMIN, audited; total computed server-side). */
export function createPatientInvoice(
  patientId: string,
  input: InvoiceCreateInput,
): Promise<AdminInvoiceDetail> {
  return requestJson<{ invoice: AdminInvoiceDetail }>(
    `/api/admin/patients/${encodeURIComponent(patientId)}/invoices`,
    {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(input),
      cache: "no-store",
    },
  ).then((body) => body.invoice);
}

/** Void an invoice / edit its notes (ADMIN, audited). */
export function updateInvoice(id: string, patch: InvoiceUpdateInput): Promise<AdminInvoiceDetail> {
  return requestJson<{ invoice: AdminInvoiceDetail }>(
    `/api/admin/invoices/${encodeURIComponent(id)}`,
    {
      method: "PATCH",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(patch),
      cache: "no-store",
    },
  ).then((body) => body.invoice);
}

/** Record a payment or a correction (ADMIN, audited; balance re-checked). */
export function recordInvoicePayment(
  invoiceId: string,
  input: PaymentCreateInput,
): Promise<{ payment: AdminInvoicePayment; paidPaise: number; status: InvoiceStatusKey }> {
  return requestJson<{ payment: AdminInvoicePayment; paidPaise: number; status: InvoiceStatusKey }>(
    `/api/admin/invoices/${encodeURIComponent(invoiceId)}/payments`,
    {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(input),
      cache: "no-store",
    },
  );
}

/* ------------------------------------------------------------------ *
 * Clinic report (Phase D)
 * ------------------------------------------------------------------ */

export type ClinicReport = {
  timezone: string;
  from: string;
  to: string;
  billing: {
    invoicedPaise: number;
    receivedPaise: number;
    outstandingPaise: number;
    invoiceCount: number;
    voidCount: number;
    paymentCount: number;
  };
  lab: {
    spendPaise: number;
    orderCount: number;
    openCount: number;
    completedCount: number;
  };
};

/** Date-range clinic report (ADMIN). Both bounds are `YYYY-MM-DD`. */
export function fetchClinicReport(
  from?: string,
  to?: string,
  signal?: AbortSignal,
): Promise<ClinicReport> {
  const search = toQueryString({ from, to });
  return requestJson<{ report: ClinicReport }>(`/api/admin/reports?${search.toString()}`, {
    headers: { accept: "application/json" },
    cache: "no-store",
    ...(signal ? { signal } : {}),
  }).then((body) => body.report);
}

/* ------------------------------------------------------------------ *
 * Laboratory registry (Module 1)
 * ------------------------------------------------------------------ */

export type AdminLaboratory = {
  id: string;
  name: string;
  contact: string | null;
  active: boolean;
  /** Samples ever sent to this lab (delete guard + registry badges). */
  sampleCount: number;
  createdAt: string;
  updatedAt: string;
};

export type LaboratoryCreateInput = { name: string; contact?: string };
export type LaboratoryUpdateInput = { name?: string; contact?: string | null; active?: boolean };

/** Registry — active labs first, then alphabetical, each with sample count. */
export function fetchLaboratories(signal?: AbortSignal): Promise<AdminLaboratory[]> {
  return requestJson<{ laboratories: AdminLaboratory[] }>("/api/admin/laboratories", {
    headers: { accept: "application/json" },
    cache: "no-store",
    ...(signal ? { signal } : {}),
  }).then((body) => body.laboratories);
}

/** Register a lab (ADMIN, audited). Duplicate names → ApiClientError CONFLICT. */
export function createLaboratory(input: LaboratoryCreateInput): Promise<AdminLaboratory> {
  return requestJson<{ laboratory: AdminLaboratory }>("/api/admin/laboratories", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(input),
    cache: "no-store",
  }).then((body) => body.laboratory);
}

/** Rename / update contact / activate / deactivate (ADMIN, audited). */
export function updateLaboratory(
  id: string,
  patch: LaboratoryUpdateInput,
): Promise<AdminLaboratory> {
  return requestJson<{ laboratory: AdminLaboratory }>(
    `/api/admin/laboratories/${encodeURIComponent(id)}`,
    {
      method: "PATCH",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(patch),
      cache: "no-store",
    },
  ).then((body) => body.laboratory);
}

/** Delete an UNUSED lab only — samples/payments → ApiClientError CONFLICT
 *  ("Deactivate it instead."). */
export function deleteLaboratory(id: string): Promise<{ ok: true }> {
  return requestJson<{ ok: true }>(`/api/admin/laboratories/${encodeURIComponent(id)}`, {
    method: "DELETE",
    headers: { accept: "application/json" },
    cache: "no-store",
  });
}

/* ------------------------------------------------------------------ *
 * Lab dashboard (Module 1)
 * ------------------------------------------------------------------ */

export type AdminLabDashboardLab = {
  labId: string | null;
  labName: string;
  active: boolean | null;
  total: number;
  pending: number;
  received: number;
  /** Σ costPaise of this lab's samples (what the work was billed at). */
  sampleCostPaise: number;
  /** Σ LaboratoryPayment rows for this lab (money actually paid out). */
  expensesPaise: number;
};

export type AdminLabDashboard = {
  totalSamples: number;
  pendingSamples: number;
  receivedSamples: number;
  /** Σ LaboratoryPayment.amountPaise — clinic expenses toward labs. */
  totalExpensesPaise: number;
  /** Σ costPaise of samples whose clinic-side payment flag is UNPAID. */
  unpaidToLabsPaise: number;
  labs: AdminLabDashboardLab[];
};

/** Dashboard aggregates — every number computed from real DB rows. */
export function fetchLabDashboard(signal?: AbortSignal): Promise<AdminLabDashboard> {
  return requestJson<{ dashboard: AdminLabDashboard }>("/api/admin/lab/dashboard", {
    headers: { accept: "application/json" },
    cache: "no-store",
    ...(signal ? { signal } : {}),
  }).then((body) => body.dashboard);
}

/* ------------------------------------------------------------------ *
 * Lab samples (Module 1)
 * ------------------------------------------------------------------ */

export type LabSampleSortKey = "dateSent" | "receivedOn" | "patientName" | "amount";

export type AdminLabSamplesParams = {
  page?: number;
  pageSize?: number;
  /** Patient name OR sample id (LAB-2026-0001), case-insensitive. */
  q?: string;
  labId?: string;
  status?: LabSampleStatusKey;
  /** Inclusive `dateSent` range. */
  sentFrom?: string;
  sentTo?: string;
  /** Inclusive `receivedOn` range. */
  receivedFrom?: string;
  receivedTo?: string;
  sort?: LabSampleSortKey;
  dir?: "asc" | "desc";
};

export type AdminLabSamplesResult = {
  samples: AdminLabWorkItem[];
  pagination: { page: number; pageSize: number; total: number; totalPages: number };
};

/** Server-side sample registry list (search / filters / sort / paging). */
export function fetchLabSamples(
  params: AdminLabSamplesParams = {},
  signal?: AbortSignal,
): Promise<AdminLabSamplesResult> {
  const search = toQueryString(params as Record<string, string | number | undefined>);
  return requestJson<AdminLabSamplesResult>(`/api/admin/lab/samples?${search.toString()}`, {
    headers: { accept: "application/json" },
    cache: "no-store",
    ...(signal ? { signal } : {}),
  });
}

export type LabSampleCreateInput = LabWorkCreateInput & { patientId: string };

/** Register a sample (ADMIN, audited) — the server allocates the unique
 *  LAB-YYYY-NNNN id in the create transaction. */
export function createLabSample(input: LabSampleCreateInput): Promise<AdminLabWorkItem> {
  return requestJson<{ sample: AdminLabWorkItem }>("/api/admin/lab/samples", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(input),
    cache: "no-store",
  }).then((body) => body.sample);
}

/** Edit a sample (PATCH /api/admin/lab-work/[id]) — receiving date drives
 *  the RECEIVED/PENDING status server-side. */
export function updateLabSample(
  id: string,
  patch: LabWorkUpdateInput,
): Promise<AdminLabWorkItem> {
  return requestJson<{ labWork: AdminLabWorkItem }>(
    `/api/admin/lab-work/${encodeURIComponent(id)}`,
    {
      method: "PATCH",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(patch),
      cache: "no-store",
    },
  ).then((body) => body.labWork);
}

/* ------------------------------------------------------------------ *
 * Lab expenses (Module 1) — immutable, separate from patient payments
 * ------------------------------------------------------------------ */

export type AdminLabPayment = {
  id: string;
  laboratoryId: string;
  laboratoryName: string;
  /** `YYYY-MM-DD` (clinic-local date money left the clinic). */
  paidOn: string;
  amountPaise: number;
  method: PaymentMethodKey;
  reference: string | null;
  note: string | null;
  actor: string | null;
  createdAt: string;
};

export type AdminLabPaymentsParams = {
  page?: number;
  pageSize?: number;
  laboratoryId?: string;
  method?: PaymentMethodKey;
  /** Inclusive `paidOn` range. */
  from?: string;
  to?: string;
};

export type AdminLabPaymentsResult = {
  payments: AdminLabPayment[];
  /** Sum of the FILTERED set (paise) — the ledger footer. */
  totalPaise: number;
  pagination: { page: number; pageSize: number; total: number; totalPages: number };
};

export function fetchLabPayments(
  params: AdminLabPaymentsParams = {},
  signal?: AbortSignal,
): Promise<AdminLabPaymentsResult> {
  const search = toQueryString(params as Record<string, string | number | undefined>);
  return requestJson<AdminLabPaymentsResult>(`/api/admin/lab/payments?${search.toString()}`, {
    headers: { accept: "application/json" },
    cache: "no-store",
    ...(signal ? { signal } : {}),
  });
}

export type LabPaymentCreateInput = {
  laboratoryId: string;
  paidOn: string;
  amountPaise: number;
  method: PaymentMethodKey;
  reference?: string;
  note?: string;
};

/** Record an expense (ADMIN, audited). Exact duplicates → CONFLICT;
 *  rows are immutable (no edit/delete endpoint exists). */
export function createLabPayment(input: LabPaymentCreateInput): Promise<AdminLabPayment> {
  return requestJson<{ payment: AdminLabPayment }>("/api/admin/lab/payments", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(input),
    cache: "no-store",
  }).then((body) => body.payment);
}

/* ------------------------------------------------------------------ *
 * Invoice wizard options (Modules 2–4)
 * ------------------------------------------------------------------ */

export type InvoiceDoctorOption = {
  id: string;
  name: string;
  qualifications: string[];
};

/** Active clinicians for the wizard's treating-doctor step. */
export function fetchInvoiceDoctors(signal?: AbortSignal): Promise<InvoiceDoctorOption[]> {
  return requestJson<{ doctors: InvoiceDoctorOption[] }>("/api/admin/doctors", {
    headers: { accept: "application/json" },
    cache: "no-store",
    ...(signal ? { signal } : {}),
  }).then((body) => body.doctors);
}

/** An unbilled sample shown in the wizard's lab-charges step. */
export type EligibleLabSample = {
  labWorkId: string;
  sampleId: string;
  instructions: string;
  toothNumber: string | null;
  labName: string;
  /** `YYYY-MM-DD` */
  dateSent: string;
  receivedOn: string | null;
  costPaise: number;
  status: LabSampleStatusKey;
  /** Set when already selected on the invoice being edited. */
  selected: { itemId: string; quantity: number; unitPricePaise: number } | null;
};

/** A sample already billed by ANOTHER invoice (the "already invoiced" badge). */
export type AlreadyInvoicedLabSample = {
  labWorkId: string;
  sampleId: string;
  instructions: string;
  toothNumber: string | null;
  labName: string;
  costPaise: number;
  invoiceId: string;
  invoiceNumber: string;
  invoiceStatus: InvoiceStatusKey;
  quantity: number;
  unitPricePaise: number;
  amountPaise: number;
};

export type EligibleLabWorkResult = {
  eligible: EligibleLabSample[];
  invoiced: AlreadyInvoicedLabSample[];
};

/** Wizard step 3 — billable vs already-invoiced samples for one patient.
 *  `invoiceId` = the draft being edited (its own claims count as eligible). */
export function fetchEligibleLabWork(
  patientId: string,
  invoiceId?: string,
  signal?: AbortSignal,
): Promise<EligibleLabWorkResult> {
  const search = toQueryString({ patientId, invoiceId });
  return requestJson<EligibleLabWorkResult>(
    `/api/admin/invoices/eligible-lab-work?${search.toString()}`,
    {
      headers: { accept: "application/json" },
      cache: "no-store",
      ...(signal ? { signal } : {}),
    },
  );
}

/** The wizard payload — identical for Save-as-draft and Generate.
 *  Every total is recomputed SERVER-SIDE; no client-sent total exists. */
export type InvoiceWizardPayload = {
  patientId: string;
  /** `YYYY-MM-DD` */
  invoiceDate: string;
  doctorId?: string;
  notes?: string | null;
  discountType: InvoiceDiscountTypeKey;
  /** PERCENT → basis points (max 10000); FIXED → paise. */
  discountValue: number;
  /** Advance already collected before/independent of recorded payments. */
  advancePaise: number;
  labItems: Array<{ labWorkId: string; quantity: number; unitPricePaise: number }>;
  dentistItems: InvoiceLineInput[];
};

/** Save as draft (Module 3) — reserves the TGD-YYYY-NNNN number. */
export function createDraftInvoice(payload: InvoiceWizardPayload): Promise<AdminInvoiceDetail> {
  return requestJson<{ invoice: AdminInvoiceDetail }>("/api/admin/invoices", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(payload),
    cache: "no-store",
  }).then((body) => body.invoice);
}

/** Generate (finalise) a draft — DRAFT → UNPAID, totals recomputed. */
export function generateDraftInvoice(
  id: string,
  payload: InvoiceWizardPayload,
): Promise<AdminInvoiceDetail> {
  return requestJson<{ invoice: AdminInvoiceDetail }>(
    `/api/admin/invoices/${encodeURIComponent(id)}/generate`,
    {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(payload),
      cache: "no-store",
    },
  ).then((body) => body.invoice);
}

/* ------------------------------------------------------------------ *
 * Invoice history (Module 6)
 * ------------------------------------------------------------------ */

export type AdminInvoiceHistoryRow = {
  id: string;
  invoiceNumber: string;
  patientName: string;
  /** `YYYY-MM-DD` */
  invoiceDate: string;
  doctorName: string | null;
  subtotalPaise: number;
  totalPaise: number;
  paidPaise: number;
  balancePaise: number;
  status: InvoiceStatusKey;
  createdAt: string;
};

export type AdminInvoiceHistoryParams = {
  page?: number;
  pageSize?: number;
  /** Invoice number OR patient name, case-insensitive. */
  q?: string;
  status?: InvoiceStatusKey;
  doctorId?: string;
  /** Inclusive invoice-date range. */
  from?: string;
  to?: string;
  sort?: "invoiceDate" | "invoiceNumber" | "totalPaise" | "patientName";
  dir?: "asc" | "desc";
};

export type AdminInvoiceHistoryResult = {
  invoices: AdminInvoiceHistoryRow[];
  pagination: { page: number; pageSize: number; total: number; totalPages: number };
};

export function fetchInvoiceHistory(
  params: AdminInvoiceHistoryParams = {},
  signal?: AbortSignal,
): Promise<AdminInvoiceHistoryResult> {
  const search = toQueryString(params as Record<string, string | number | undefined>);
  return requestJson<AdminInvoiceHistoryResult>(`/api/admin/invoices?${search.toString()}`, {
    headers: { accept: "application/json" },
    cache: "no-store",
    ...(signal ? { signal } : {}),
  });
}

/* ------------------------------------------------------------------ *
 * WhatsApp sharing (Module 5) — signed, expiring click-to-chat link
 * ------------------------------------------------------------------ */

export type InvoiceShareResult = {
  /** Signed, expiring link to the patient-facing invoice page. */
  url: string;
  /** click-to-chat URL with the pre-filled message (opens WhatsApp). */
  waUrl: string;
  message: string;
  expiresAt: string;
};

/** Mint a share link (ADMIN). Consent is enforced SERVER-SIDE; the
 *  response never claims delivery — WhatsApp opens with the text
 *  pre-filled and sending is the staff member's action. */
export function shareInvoiceLink(id: string): Promise<InvoiceShareResult> {
  return requestJson<InvoiceShareResult>(
    `/api/admin/invoices/${encodeURIComponent(id)}/share`,
    {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: "{}",
      cache: "no-store",
    },
  );
}

/** Session-authenticated PDF URL (opens in a new tab / downloads). */
export function invoicePdfUrl(id: string): string {
  return `/api/admin/invoices/${encodeURIComponent(id)}/pdf`;
}

/** One invoice with items + payments (ADMIN) — detail dialogs and the
 *  draft-edit wizard read the authoritative server state from here. */
export function fetchAdminInvoice(id: string, signal?: AbortSignal): Promise<AdminInvoiceDetail> {
  return requestJson<{ invoice: AdminInvoiceDetail }>(
    `/api/admin/invoices/${encodeURIComponent(id)}`,
    {
      headers: { accept: "application/json" },
      cache: "no-store",
      ...(signal ? { signal } : {}),
    },
  ).then((body) => body.invoice);
}

/** Save changes to an EXISTING draft — stays DRAFT, totals recomputed
 *  server-side, items replaced atomically, number unchanged. */
export function saveDraftInvoice(
  id: string,
  payload: InvoiceWizardPayload,
): Promise<AdminInvoiceDetail> {
  return requestJson<{ invoice: AdminInvoiceDetail }>(
    `/api/admin/invoices/${encodeURIComponent(id)}/draft`,
    {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(payload),
      cache: "no-store",
    },
  ).then((body) => body.invoice);
}
