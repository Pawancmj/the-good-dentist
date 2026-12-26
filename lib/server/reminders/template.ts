/**
 * Appointment reminder message templates (Phase E).
 *
 * The effective template is `ClinicConfig.reminderTemplate` when an ADMIN
 * has saved a custom one, otherwise `DEFAULT_REMINDER_TEMPLATE`. Only the
 * placeholders listed in `REMINDER_PLACEHOLDERS` (shared with the client
 * through lib/constants.ts) are allowed — they are validated on save
 * (settings PATCH) so a template can never ship with a typo that would
 * render literally to a patient.
 *
 * Rendered output is snapshotted onto `AppointmentReminder.messageBody`
 * before the provider call — the audit trail shows exactly what was sent.
 * Templates carry SCHEDULING information only: no clinical detail is ever
 * interpolated (the service name is what the patient booked, nothing more).
 */

import { REMINDER_PLACEHOLDERS } from "@/lib/constants";

export { REMINDER_PLACEHOLDERS };

/**
 * Built-in default (used when `ClinicConfig.reminderTemplate` is NULL).
 * Keep `{date}` and `{time}` — a reminder without them is useless.
 */
export const DEFAULT_REMINDER_TEMPLATE = `Hi {patientName} 👋

This is a friendly reminder of your appointment at {clinicName} on {date} at {time} with {doctor}.

If you need to reschedule, please reply here or call the clinic. We look forward to seeing you!`;

/** Values substituted for the placeholders at render time. */
export type ReminderVars = {
  patientName: string;
  clinicName: string;
  /** Clinic-local date, e.g. "Friday, 25 December 2026". */
  date: string;
  /** Clinic-local time, e.g. "10:00 am". */
  time: string;
  doctor: string;
  service: string;
};

const PLACEHOLDER_PATTERN = /\{(\w+)\}/g;

/**
 * Render the effective template (custom or default) with the given values.
 * Unknown placeholders pass through untouched — the save-time validation
 * is what keeps them out of real messages.
 */
export function renderReminderTemplate(
  template: string | null | undefined,
  vars: ReminderVars,
): string {
  const source = template && template.trim().length > 0 ? template : DEFAULT_REMINDER_TEMPLATE;
  return source.replace(PLACEHOLDER_PATTERN, (match, key: string) => {
    const value = (vars as Record<string, string>)[key];
    return value === undefined ? match : value;
  });
}

/** The distinct `{token}` placeholders a template references (sorted unique). */
export function extractPlaceholders(template: string): string[] {
  const found = new Set<string>();
  for (const match of template.matchAll(PLACEHOLDER_PATTERN)) {
    found.add(`{${match[1]}}`);
  }
  return [...found].sort();
}

/** Clinic-local human date for the message, e.g. "Friday, 25 December 2026". */
export function formatReminderDate(instant: Date, timezone: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(instant);
}

/** Clinic-local time for the message, e.g. "10:00 am". */
export function formatReminderTime(instant: Date, timezone: string): string {
  const formatted = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(instant);
  // "10:00 am" — lowercase meridiem reads better in a message. Keep the
  // space: the match includes it, so re-add it around the lowercased text.
  return formatted.replace(/\s?(AM|PM)/i, (match) => ` ${match.trim().toLowerCase()}`);
}
