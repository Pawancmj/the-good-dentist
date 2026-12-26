"use client";

/**
 * Patient profile (Phase B) — tabbed record for one patient:
 *
 *  - Overview: identity card with inline editing (ADMIN only —
 *    `permissions.canEdit` comes from the SERVER; the PATCH endpoint
 *    re-checks with requireRole) + treatment history summary
 *  - Visits & Clinical Notes: visit records (DentalRecord) newest first
 *    + internal clinical notes — ADMIN only content; STAFF sees a locked
 *    placeholder (the API strips both server-side for STAFF)
 *  - Images: summary of private images attached to visits (the full
 *    gallery lives with the images feature)
 *  - Lab Work / Invoices & Payments: reserved panels (features arrive
 *    with their own phases; the tabs already exist so the layout and
 *    navigation never change under users)
 *  - Appointments: read-only history — appointment management lives in
 *    the workspace, this table only displays what the profile API
 *    already returns; mutations link across instead of duplicating
 *
 * Data flow: ONE fetch key (patient id + reload token); stale responses
 * can never render for a newer query. No localStorage, no mock data.
 */

import {
  ArrowLeft,
  CalendarDays,
  FileText,
  FlaskConical,
  Images,
  Lock,
  Mail,
  NotebookPen,
  Pencil,
  Phone,
  Receipt,
  RefreshCw,
  Stethoscope,
  User,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";

import { StatusBadge } from "@/components/admin/StatusBadge";
import { PatientImagesTab } from "@/components/admin/patients/PatientImagesTab";
import { PatientInvoicesTab } from "@/components/admin/patients/PatientInvoicesTab";
import { PatientLabWorkTab } from "@/components/admin/patients/PatientLabWorkTab";
import { Button } from "@/components/ui/button";
import { FieldError, FieldLabel, Input, Select, Textarea } from "@/components/ui/field";
import {
  ApiClientError,
  addClinicalNote,
  fetchAdminPatient,
  updateAdminPatient,
  type AdminPatientAppointment,
  type AdminPatientProfile,
} from "@/lib/client/admin";
import {
  formatClinicDate,
  formatClinicDateKey,
  formatClinicDateTime,
  formatRelativeTime,
} from "@/lib/client/format";
import { cn } from "@/lib/utils";

type DataState =
  | { fetchKey: string; status: "loading" }
  | { fetchKey: string; status: "error"; message: string }
  | { fetchKey: string; status: "ready"; profile: AdminPatientProfile };

type PatientProfileViewProps = {
  patientId: string;
  /** Verified server-side session role; the API re-checks everything. */
  role: "ADMIN" | "STAFF";
};

type TabKey = "overview" | "visits" | "images" | "lab" | "invoices" | "appointments";

const TABS: { key: TabKey; label: string; icon: typeof FileText }[] = [
  { key: "overview", label: "Overview", icon: User },
  { key: "visits", label: "Visits & Clinical Notes", icon: Stethoscope },
  { key: "images", label: "Images", icon: Images },
  { key: "lab", label: "Lab Work", icon: FlaskConical },
  { key: "invoices", label: "Invoices & Payments", icon: Receipt },
  { key: "appointments", label: "Appointments", icon: CalendarDays },
];

const GENDER_LABELS: Record<string, string> = {
  FEMALE: "Female",
  MALE: "Male",
  OTHER: "Other",
  PREFER_NOT_TO_SAY: "Prefer not to say",
};

const CONSENT_LABELS: Record<"UNKNOWN" | "GRANTED" | "DENIED", string> = {
  UNKNOWN: "Not recorded",
  GRANTED: "Granted",
  DENIED: "Denied",
};

export function PatientProfileView({ patientId, role }: PatientProfileViewProps) {
  const [reloadToken, setReloadToken] = useState(0);
  const [data, setData] = useState<DataState | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [tab, setTab] = useState<TabKey>("overview");

  const fetchKey = useMemo(
    () => JSON.stringify({ id: patientId, reloadToken }),
    [patientId, reloadToken],
  );

  useEffect(() => {
    const controller = new AbortController();
    fetchAdminPatient(patientId, controller.signal)
      .then((profile) => {
        if (controller.signal.aborted) return;
        setData({ fetchKey, status: "ready", profile });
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
              : "Could not load this patient. Please try again.",
        });
      });
    return () => controller.abort();
  }, [fetchKey, patientId]);

  const current = data && data.fetchKey === fetchKey ? data : null;
  const retry = useCallback(() => setReloadToken((token) => token + 1), []);

  /* ---------------- render ---------------- */

  if (!current || current.status === "loading") {
    return <ProfileSkeleton />;
  }

  if (current.status === "error") {
    return (
      <div className="space-y-4">
        <BackLink />
        <div
          role="alert"
          className="mx-auto flex max-w-md flex-col items-center gap-3 rounded-2xl border border-line bg-card px-6 py-10 text-center shadow-soft"
        >
          <RefreshCw aria-hidden="true" className="size-9 text-muted" />
          <p className="text-sm font-medium text-ink">Could not load this patient</p>
          <p className="text-sm leading-relaxed text-muted">{current.message}</p>
          <Button onClick={retry} variant="outline" size="sm" className="mt-1">
            <RefreshCw aria-hidden="true" className="size-4" />
            Try again
          </Button>
        </div>
      </div>
    );
  }

  const { profile } = current;

  return (
    <div className="space-y-4">
      <BackLink />

      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-semibold text-ink">
            <User aria-hidden="true" className="size-5 text-primary" />
            {profile.patient.fullName}
          </h1>
          <p className="mt-0.5 text-sm text-muted">
            {profile.patient.phone}
            {profile.patient.email ? ` · ${profile.patient.email}` : ""}
          </p>
        </div>
        <p className="rounded-full border border-line bg-white px-3 py-1 text-xs font-medium text-muted">
          {profile.patient.appointmentCount} appointment
          {profile.patient.appointmentCount === 1 ? "" : "s"} on record
        </p>
      </div>

      {/* Success notice */}
      {notice ? (
        <div
          role="status"
          className="flex items-center justify-between gap-3 rounded-xl border border-primary/25 bg-mint px-4 py-3 text-sm text-ink"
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

      {/* Section tabs */}
      <div
        role="tablist"
        aria-label="Patient profile sections"
        className="flex gap-1 overflow-x-auto rounded-xl border border-line bg-white p-1 shadow-soft"
      >
        {TABS.map((entry) => {
          const Icon = entry.icon;
          const active = tab === entry.key;
          return (
            <button
              key={entry.key}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setTab(entry.key)}
              className={cn(
                "flex shrink-0 items-center gap-1.5 rounded-lg px-3 py-2 text-sm font-medium transition-colors",
                active ? "bg-primary text-white shadow-soft" : "text-muted hover:text-ink",
              )}
            >
              <Icon aria-hidden="true" className="size-4" />
              {entry.label}
            </button>
          );
        })}
      </div>

      <div role="tabpanel" aria-label={TABS.find((entry) => entry.key === tab)?.label}>
        {tab === "overview" ? (
          <div className="grid gap-4 lg:grid-cols-2">
            <DetailsCard
              profile={profile}
              canEdit={profile.permissions.canEdit}
              onSaved={() => {
                setNotice("Patient details saved.");
                setReloadToken((token) => token + 1);
              }}
            />
            <TreatmentHistoryCard profile={profile} />
          </div>
        ) : null}

        {tab === "visits" ? (
          <div className="space-y-4">
            <VisitsCard profile={profile} />
            <ClinicalNotesCard
              profile={profile}
              role={role}
              onAdded={() => {
                setNotice("Clinical note added.");
                setReloadToken((token) => token + 1);
              }}
            />
          </div>
        ) : null}

        {tab === "images" ? (
          <PatientImagesTab
            patientId={profile.patient.id}
            canView={profile.dentalRecords !== null}
          />
        ) : null}

        {tab === "lab" ? (
          <PatientLabWorkTab
            patientId={profile.patient.id}
            timezone={profile.timezone}
            canManage={profile.permissions.canEdit}
          />
        ) : null}

        {tab === "invoices" ? (
          <PatientInvoicesTab
            patientId={profile.patient.id}
            timezone={profile.timezone}
            canManage={profile.permissions.canEdit}
          />
        ) : null}

        {tab === "appointments" ? <AppointmentsSection profile={profile} /> : null}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Pieces
 * ------------------------------------------------------------------ */

function BackLink() {
  return (
    <Link
      href="/admin/patients"
      className="inline-flex items-center gap-1.5 text-sm font-medium text-muted transition-colors hover:text-primary"
    >
      <ArrowLeft aria-hidden="true" className="size-4" />
      Back to patients
    </Link>
  );
}

function CardHeader({
  icon: Icon,
  title,
  hint,
  action,
}: {
  icon: typeof FileText;
  title: string;
  hint?: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-3 border-b border-line px-5 py-4">
      <h2 className="flex items-center gap-2 text-sm font-semibold text-ink">
        <Icon aria-hidden="true" className="size-4 text-primary" />
        {title}
        {hint ? <span className="font-normal text-muted">· {hint}</span> : null}
      </h2>
      {action}
    </div>
  );
}

function CountBadge({ count }: { count: number }) {
  return (
    <span className="rounded-full bg-mint px-3 py-1 text-xs font-semibold text-primary tabular-nums">
      {count}
    </span>
  );
}

/** STAFF-facing locked panel — the server never sends this content. */
function LockedSection({ what }: { what: string }) {
  return (
    <div className="flex items-start gap-3 px-5 py-5 text-sm text-muted">
      <Lock aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
      <p className="leading-relaxed">
        {what} are restricted to administrators. Contact an ADMIN if you need
        this for the patient.
      </p>
    </div>
  );
}

/* ---------------- details + inline edit ---------------- */

function DetailsCard({
  profile,
  canEdit,
  onSaved,
}: {
  profile: AdminPatientProfile;
  canEdit: boolean;
  onSaved: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [fullName, setFullName] = useState("");
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  const [address, setAddress] = useState("");
  const [gender, setGender] = useState("");
  const [dateOfBirth, setDateOfBirth] = useState("");
  const [messagingConsent, setMessagingConsent] = useState<"UNKNOWN" | "GRANTED" | "DENIED">(
    "UNKNOWN",
  );

  const startEditing = () => {
    setFullName(profile.patient.fullName);
    setPhone(profile.patient.phone);
    setEmail(profile.patient.email ?? "");
    setAddress(profile.patient.address ?? "");
    setGender(profile.patient.gender ?? "");
    setDateOfBirth(profile.patient.dateOfBirth ?? "");
    setMessagingConsent(profile.patient.messagingConsent);
    setFormError(null);
    setFields({});
    setEditing(true);
  };

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setFormError(null);
    setFields({});
    try {
      const nextEmail = email.trim();
      const nextAddress = address.trim();
      await updateAdminPatient(profile.patient.id, {
        fullName: fullName.trim(),
        phone: phone.trim(),
        // Empty input CLEARS the field; the key is always present so a
        // cleared value is persisted, not silently kept.
        email: nextEmail === "" ? null : nextEmail,
        address: nextAddress === "" ? null : nextAddress,
        gender: gender === "" ? null : (gender as "FEMALE" | "MALE" | "OTHER" | "PREFER_NOT_TO_SAY"),
        dateOfBirth: dateOfBirth === "" ? null : dateOfBirth,
        messagingConsent,
      });
      setBusy(false);
      setEditing(false);
      onSaved();
    } catch (error) {
      if (error instanceof ApiClientError) {
        setFormError(error.fields ? null : error.message);
        setFields(error.fields ?? {});
      } else {
        setFormError("Could not save the changes. Please try again.");
      }
      setBusy(false);
    }
  }

  return (
    <section className="rounded-2xl border border-line bg-card shadow-soft">
      <div className="flex items-center justify-between gap-3 border-b border-line px-5 py-4">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-ink">
          <User aria-hidden="true" className="size-4 text-primary" />
          Patient details
        </h2>
        {canEdit && !editing ? (
          <Button variant="outline" size="sm" onClick={startEditing}>
            <Pencil aria-hidden="true" className="size-4" />
            Edit
          </Button>
        ) : null}
      </div>

      {editing ? (
        <form onSubmit={handleSubmit} className="space-y-4 px-5 py-4">
          <div>
            <FieldLabel htmlFor="edit-name" required>
              Full name
            </FieldLabel>
            <Input
              id="edit-name"
              value={fullName}
              onChange={(event) => setFullName(event.target.value)}
              maxLength={120}
              autoComplete="off"
            />
            {fields.fullName ? (
              <FieldError id="edit-name-error">{fields.fullName}</FieldError>
            ) : null}
          </div>

          <div>
            <FieldLabel htmlFor="edit-phone" required>
              Phone
            </FieldLabel>
            <Input
              id="edit-phone"
              value={phone}
              onChange={(event) => setPhone(event.target.value)}
              inputMode="tel"
              maxLength={30}
              autoComplete="off"
            />
            {fields.phone ? <FieldError id="edit-phone-error">{fields.phone}</FieldError> : null}
          </div>

          <div>
            <FieldLabel htmlFor="edit-email">Email</FieldLabel>
            <Input
              id="edit-email"
              type="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              placeholder="Leave empty to remove the address"
              maxLength={200}
              autoComplete="off"
            />
            {fields.email ? <FieldError id="edit-email-error">{fields.email}</FieldError> : null}
          </div>

          <div>
            <FieldLabel htmlFor="edit-address">Address</FieldLabel>
            <Textarea
              id="edit-address"
              value={address}
              onChange={(event) => setAddress(event.target.value)}
              placeholder="Leave empty to remove the address"
              maxLength={500}
            />
            {fields.address ? (
              <FieldError id="edit-address-error">{fields.address}</FieldError>
            ) : null}
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <FieldLabel htmlFor="edit-gender">Gender</FieldLabel>
              <Select
                id="edit-gender"
                value={gender}
                onChange={(event) => setGender(event.target.value)}
              >
                <option value="">Not recorded</option>
                <option value="FEMALE">Female</option>
                <option value="MALE">Male</option>
                <option value="OTHER">Other</option>
                <option value="PREFER_NOT_TO_SAY">Prefer not to say</option>
              </Select>
              {fields.gender ? (
                <FieldError id="edit-gender-error">{fields.gender}</FieldError>
              ) : null}
            </div>

            <div>
              <FieldLabel htmlFor="edit-dob">Date of birth</FieldLabel>
              <Input
                id="edit-dob"
                type="date"
                value={dateOfBirth}
                onChange={(event) => setDateOfBirth(event.target.value)}
              />
              {fields.dateOfBirth ? (
                <FieldError id="edit-dob-error">{fields.dateOfBirth}</FieldError>
              ) : null}
            </div>
          </div>

          <div>
            <FieldLabel htmlFor="edit-consent">
              Reminder messaging consent
            </FieldLabel>
            <Select
              id="edit-consent"
              value={messagingConsent}
              onChange={(event) =>
                setMessagingConsent(event.target.value as "UNKNOWN" | "GRANTED" | "DENIED")
              }
            >
              <option value="UNKNOWN">Not recorded — reminders stay off</option>
              <option value="GRANTED">Granted — patient may receive reminders</option>
              <option value="DENIED">Denied — never send messages</option>
            </Select>
            <p className="mt-1 text-xs text-muted">
              Recorded as an explicit decision. Reminders are never sent while this is
              &quot;Not recorded&quot; or &quot;Denied&quot;.
            </p>
            {fields.messagingConsent ? (
              <FieldError id="edit-consent-error">{fields.messagingConsent}</FieldError>
            ) : null}
          </div>

          {formError ? (
            <p
              role="alert"
              className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
            >
              {formError}
            </p>
          ) : null}

          <div className="flex items-center justify-end gap-2 border-t border-line-soft pt-3">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setEditing(false)}
              disabled={busy}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={busy || !fullName.trim() || !phone.trim()}
              aria-busy={busy}
            >
              {busy ? (
                <RefreshCw aria-hidden="true" className="size-4 animate-spin" />
              ) : null}
              Save changes
            </Button>
          </div>
        </form>
      ) : (
        <dl className="grid gap-x-6 gap-y-4 px-5 py-4 sm:grid-cols-2">
          <Detail label="Full name" value={profile.patient.fullName} />
          <div>
            <dt className="text-xs font-medium uppercase tracking-wide text-muted">Phone</dt>
            <dd className="mt-0.5 flex items-center gap-1.5 text-sm text-ink">
              <Phone aria-hidden="true" className="size-3.5 text-muted" />
              <a
                href={`tel:${profile.patient.phone.replace(/[^\d+]/g, "")}`}
                className="transition-colors hover:text-primary"
              >
                {profile.patient.phone}
              </a>
            </dd>
          </div>
          <div className="sm:col-span-2">
            <dt className="text-xs font-medium uppercase tracking-wide text-muted">Email</dt>
            <dd className="mt-0.5 flex items-center gap-1.5 text-sm text-ink">
              <Mail aria-hidden="true" className="size-3.5 text-muted" />
              {profile.patient.email ? (
                <a
                  href={`mailto:${profile.patient.email}`}
                  className="transition-colors hover:text-primary"
                >
                  {profile.patient.email}
                </a>
              ) : (
                <span className="text-muted">No email on record</span>
              )}
            </dd>
          </div>
          <div className="sm:col-span-2">
            <dt className="text-xs font-medium uppercase tracking-wide text-muted">Address</dt>
            <dd className="mt-0.5 whitespace-pre-wrap text-sm text-ink">
              {profile.patient.address || <span className="text-muted">No address on record</span>}
            </dd>
          </div>
          <Detail
            label="Gender"
            value={
              profile.patient.gender
                ? GENDER_LABELS[profile.patient.gender] ?? profile.patient.gender
                : "Not recorded"
            }
          />
          <Detail
            label="Date of birth"
            value={
              profile.patient.dateOfBirth
                ? formatClinicDateKey(profile.patient.dateOfBirth)
                : "Not recorded"
            }
          />
          <Detail
            label="Reminder consent"
            value={`${CONSENT_LABELS[profile.patient.messagingConsent]}${
              profile.patient.messagingConsentAt
                ? ` · ${formatClinicDate(profile.patient.messagingConsentAt, profile.timezone)}`
                : profile.patient.messagingConsent === "UNKNOWN"
                  ? " — reminders stay off"
                  : ""
            }`}
          />
          <Detail
            label="Registered"
            value={formatClinicDate(profile.patient.createdAt, profile.timezone)}
          />
          <Detail
            label="Last updated"
            value={formatRelativeTime(profile.patient.updatedAt)}
          />
        </dl>
      )}
    </section>
  );
}

function Detail({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-xs font-medium uppercase tracking-wide text-muted">{label}</dt>
      <dd className="mt-0.5 text-sm text-ink">{value}</dd>
    </div>
  );
}

/* ---------------- treatment history ---------------- */

function TreatmentHistoryCard({ profile }: { profile: AdminPatientProfile }) {
  return (
    <section className="rounded-2xl border border-line bg-card shadow-soft">
      <CardHeader icon={FileText} title="Treatment history" hint="Completed treatments" />
      {profile.treatments.length === 0 ? (
        <p className="px-5 pb-5 text-sm text-muted">No completed treatments yet.</p>
      ) : (
        <ul className="divide-y divide-line-soft px-5 pb-5">
          {profile.treatments.map((treatment) => (
            <li key={treatment.service.slug} className="flex items-center justify-between gap-3 py-3">
              <div>
                <p className="text-sm font-medium text-ink">{treatment.service.name}</p>
                <p className="text-xs text-muted">
                  Last: {formatClinicDate(treatment.lastAt, profile.timezone)}
                </p>
              </div>
              <span className="whitespace-nowrap rounded-full bg-mint px-3 py-1 text-xs font-semibold text-primary tabular-nums">
                {treatment.sessions} session{treatment.sessions === 1 ? "" : "s"}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/* ---------------- visits (visit records) ---------------- */

function VisitsCard({ profile }: { profile: AdminPatientProfile }) {
  const visits = profile.dentalRecords;

  return (
    <section className="rounded-2xl border border-line bg-card shadow-soft">
      <CardHeader
        icon={Stethoscope}
        title="Visits"
        hint="Newest first"
        action={
          visits !== null && profile.dentalRecordsTotal !== null ? (
            <div className="flex items-center gap-3">
              <CountBadge count={profile.dentalRecordsTotal} />
              <Link
                href="/admin/dental-records"
                className="text-xs font-medium text-primary hover:underline"
              >
                Dental records
              </Link>
            </div>
          ) : null
        }
      />
      {visits === null ? (
        /* STAFF — the server never sends visit content for this role. */
        <LockedSection what="Visit records" />
      ) : visits.length === 0 ? (
        <p className="px-5 pb-5 text-sm text-muted">
          No visits recorded yet — create a dental record after treatment.
        </p>
      ) : (
        <ul className="divide-y divide-line-soft px-5 pb-5">
          {visits.map((visit) => (
            <li key={visit.id} className="py-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm font-semibold text-ink">
                  {formatClinicDateKey(visit.treatmentDate)}
                </p>
                <div className="flex items-center gap-3">
                  {visit.availableFileCount > 0 ? (
                    <span className="rounded-full bg-mint px-2.5 py-0.5 text-xs font-semibold text-primary tabular-nums">
                      {visit.availableFileCount} image{visit.availableFileCount === 1 ? "" : "s"}
                    </span>
                  ) : null}
                  <Link
                    href={`/admin/dental-records/${visit.id}`}
                    className="text-xs font-medium text-primary hover:underline"
                  >
                    Open record
                  </Link>
                </div>
              </div>

              <div className="mt-2 space-y-1.5 text-sm leading-relaxed text-ink/80">
                <p>
                  <span className="font-medium text-ink">Diagnosis:</span> {visit.diagnosis}
                </p>
                {visit.chiefComplaints ? (
                  <p className="whitespace-pre-wrap break-words">
                    <span className="font-medium text-ink">Chief complaints:</span>{" "}
                    {visit.chiefComplaints}
                  </p>
                ) : null}
                {visit.treatmentPlan ? (
                  <p className="whitespace-pre-wrap break-words">
                    <span className="font-medium text-ink">Treatment plan:</span>{" "}
                    {visit.treatmentPlan}
                  </p>
                ) : null}
                <p className="whitespace-pre-wrap break-words">
                  <span className="font-medium text-ink">Treatment:</span> {visit.treatmentDetails}
                </p>
                {visit.clinicalNotes ? (
                  <p className="whitespace-pre-wrap break-words">
                    <span className="font-medium text-ink">Notes:</span> {visit.clinicalNotes}
                  </p>
                ) : null}
              </div>

              <p className="mt-2 text-xs text-muted">
                {visit.author ?? "Former staff member"} · updated{" "}
                {formatRelativeTime(visit.updatedAt)}
              </p>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/* ---------------- appointments ---------------- */

function AppointmentsSection({ profile }: { profile: AdminPatientProfile }) {
  return (
    <section className="rounded-2xl border border-line bg-card shadow-soft">
      <CardHeader
        icon={CalendarDays}
        title="Appointment history"
        hint="Newest first"
        action={
          <Link
            href="/admin/appointments"
            className="text-xs font-medium text-primary hover:underline"
          >
            Manage appointments
          </Link>
        }
      />
      {profile.appointments.length === 0 ? (
        <p className="px-5 pb-5 text-sm text-muted">
          No appointments yet — bookings for this patient will appear here.
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[52rem] text-left text-sm">
            <thead>
              <tr className="border-b border-line text-xs uppercase tracking-wide text-muted">
                <th scope="col" className="px-5 py-3 font-semibold">When</th>
                <th scope="col" className="px-5 py-3 font-semibold">Treatment</th>
                <th scope="col" className="px-5 py-3 font-semibold">Doctor</th>
                <th scope="col" className="px-5 py-3 font-semibold">Source</th>
                <th scope="col" className="px-5 py-3 font-semibold">Status</th>
                <th scope="col" className="px-5 py-3 font-semibold">Reminder</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line-soft">
              {profile.appointments.map((appointment) => (
                <tr key={appointment.publicId}>
                  <td className="whitespace-nowrap px-5 py-3.5 text-ink">
                    {formatClinicDateTime(appointment.startsAt, profile.timezone)}
                  </td>
                  <td className="px-5 py-3.5 text-ink/80">{appointment.service.name}</td>
                  <td className="px-5 py-3.5 text-ink/80">{appointment.doctor.name}</td>
                  <td className="px-5 py-3.5 text-muted">{appointment.source}</td>
                  <td className="px-5 py-3.5">
                    <StatusBadge status={appointment.status} />
                  </td>
                  <td className="px-5 py-3.5">
                    <ReminderChip
                      reminder={appointment.reminder}
                      timezone={profile.timezone}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

/** Latest reminder state for one appointment (Phase E) — status evidence only. */
function ReminderChip({
  reminder,
  timezone,
}: {
  reminder: AdminPatientAppointment["reminder"];
  timezone: string;
}) {
  if (!reminder) {
    return <span className="text-xs text-muted">—</span>;
  }

  const styles: Record<string, string> = {
    SCHEDULED: "border-amber-200 bg-amber-50 text-amber-700",
    SENT: "border-emerald-200 bg-emerald-50 text-emerald-700",
    FAILED: "border-red-200 bg-red-50 text-red-700",
    SKIPPED: "border-line bg-line-soft text-muted",
    CANCELLED: "border-line bg-line-soft text-muted",
  };
  const labels: Record<string, string> = {
    SCHEDULED: "Armed",
    SENT: "Sent",
    FAILED: "Failed",
    SKIPPED: "Skipped",
    CANCELLED: "Cancelled",
  };

  return (
    <span
      className={cn(
        "inline-flex rounded-full border px-2.5 py-0.5 text-[11px] font-semibold",
        styles[reminder.status] ?? "border-line bg-line-soft text-muted",
      )}
      title={reminder.failureReason ?? undefined}
    >
      {labels[reminder.status] ?? reminder.status}
      {reminder.sentAt ? ` · ${formatClinicDate(reminder.sentAt, timezone)}` : ""}
    </span>
  );
}

/* ---------------- clinical notes ---------------- */

function ClinicalNotesCard({
  profile,
  role,
  onAdded,
}: {
  profile: AdminPatientProfile;
  role: "ADMIN" | "STAFF";
  onAdded: () => void;
}) {
  const canAdd = profile.permissions.canAddNotes && role === "ADMIN";
  const notes = profile.clinicalNotes;

  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !body.trim()) return;
    setBusy(true);
    setFormError(null);
    try {
      await addClinicalNote(profile.patient.id, body.trim());
      setBody("");
      setBusy(false);
      onAdded();
    } catch (error) {
      setFormError(
        error instanceof ApiClientError
          ? error.message
          : "Could not save the note. Please try again.",
      );
      setBusy(false);
    }
  }

  return (
    <section className="rounded-2xl border border-line bg-card shadow-soft">
      <CardHeader
        icon={NotebookPen}
        title="Clinical notes"
        hint={notes ? "Internal · ADMIN only" : undefined}
        action={
          notes && typeof profile.clinicalNotesTotal === "number" ? (
            <CountBadge count={profile.clinicalNotesTotal} />
          ) : null
        }
      />

      {notes === null ? (
        /* STAFF — the server never sends note content for this role. */
        <LockedSection what="Clinical notes" />
      ) : (
        <div className="px-5 py-4">
          {canAdd ? (
            <form onSubmit={handleSubmit} className="space-y-2">
              <FieldLabel htmlFor="clinical-note">Add a note</FieldLabel>
              <Textarea
                id="clinical-note"
                value={body}
                onChange={(event) => setBody(event.target.value)}
                placeholder="Internal observation, follow-up, patient preference…"
                maxLength={2000}
              />
              <div className="flex items-center justify-between gap-3">
                <p className="text-xs text-muted tabular-nums">{body.length}/2000</p>
                <Button
                  type="submit"
                  size="sm"
                  disabled={busy || body.trim().length === 0}
                  aria-busy={busy}
                >
                  {busy ? (
                    <RefreshCw aria-hidden="true" className="size-4 animate-spin" />
                  ) : (
                    <NotebookPen aria-hidden="true" className="size-4" />
                  )}
                  Save note
                </Button>
              </div>
              {formError ? (
                <p role="alert" className="text-sm font-medium text-red-600">
                  {formError}
                </p>
              ) : null}
            </form>
          ) : null}

          {notes.length === 0 ? (
            <p className="mt-4 text-sm text-muted">
              No clinical notes yet{canAdd ? " — add the first one above." : "."}
            </p>
          ) : (
            <ul className="mt-4 space-y-3">
              {notes.map((note) => (
                <li
                  key={note.id}
                  className="rounded-xl border border-line-soft bg-white px-4 py-3"
                >
                  <p className="whitespace-pre-wrap break-words text-sm leading-relaxed text-ink">
                    {note.body}
                  </p>
                  <p className="mt-2 text-xs text-muted">
                    {note.author ?? "Former staff member"} ·{" "}
                    {formatClinicDateTime(note.createdAt, profile.timezone)}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}

/** Loading placeholder for the whole profile. */
function ProfileSkeleton() {
  return (
    <div aria-busy="true" aria-live="polite" className="animate-pulse space-y-4">
      <span className="sr-only">Loading patient profile…</span>
      <div className="h-4 w-32 rounded bg-line-soft" />
      <div className="h-8 w-64 rounded bg-line-soft" />
      <div className="h-10 w-full rounded-xl bg-line-soft" />
      <div className="grid gap-4 lg:grid-cols-2">
        <div className="h-64 rounded-2xl bg-card" />
        <div className="h-64 rounded-2xl bg-card" />
      </div>
      <div className="h-72 rounded-2xl bg-card" />
    </div>
  );
}
