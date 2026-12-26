import { createHash } from "node:crypto";

import { CLINIC_NAME, CLINIC_WHATSAPP_NUMBER } from "@/lib/constants";
import { toDialableNumber } from "@/lib/utils";

export type WhatsAppBookingDetails = {
  name?: string;
  date?: string;
  time?: string;
  treatment?: string;
};

const GREETING = `Hi ${CLINIC_NAME} 👋

I would like to book an appointment.`;

/** Pre-filled booking message — empty fields are left blank for the patient. */
export function buildBookingMessage(
  details: WhatsAppBookingDetails = {},
): string {
  const line = (label: string, value?: string) =>
    value && value.trim().length > 0 ? `${label}: ${value.trim()}` : `${label}:`;

  return [
    GREETING,
    "",
    line("Name", details.name),
    line("Preferred Date", details.date),
    line("Preferred Time", details.time),
    line("Treatment", details.treatment),
  ].join("\n");
}

/** Build a wa.me deep link using the configured clinic number. */
export function buildWhatsAppUrl(
  message: string,
  number: string = CLINIC_WHATSAPP_NUMBER,
): string {
  const digits = toDialableNumber(number);
  return `https://wa.me/${digits}?text=${encodeURIComponent(message)}`;
}

/* ------------------------------------------------------------------ *
 * Outbound appointment reminders (Phase E)
 * ------------------------------------------------------------------ */

/** What the reminder job records on `AppointmentReminder` after a send. */
export type ReminderDeliveryResult = {
  ok: boolean;
  /** Which adapter handled the call — "mock" in every environment today. */
  provider: string;
  /** Provider-side message id (null when the call never reached a provider). */
  providerMessageId: string | null;
  /** Provider delivery state: "accepted" | "failed". */
  deliveryStatus: "accepted" | "failed";
  error?: string;
};

/**
 * Send one appointment reminder through the configured provider.
 *
 * V1 ships the MOCK provider only: it performs no network I/O, always
 * accepts a dialable number and returns a deterministic message id
 * (sha256 of number + body, truncated) so retries of identical content
 * are recognisable in tests and in `AppointmentReminder` rows. A number
 * that cannot dial (fewer than 10 digits) fails locally with a clear
 * reason — this is how an invalid patient phone surfaces as FAILED
 * without any live traffic.
 *
 * Going live with the WhatsApp Business Cloud API requires, at minimum:
 *  - `WHATSAPP_TOKEN` — a permanent system-user token with
 *    `whatsapp_business_messaging` permission;
 *  - `WHATSAPP_PHONE_NUMBER_ID` — the clinic's Business phone number id;
 *  - a Meta-approved message template (utility category) for proactive
 *    patient outreach — free-form messages are only allowed inside the
 *    24-hour customer-service window, which reminders do not have;
 *  - a webhook endpoint to receive delivery-status callbacks
 *    (sent → delivered → read / failed) if real delivery tracking is
 *    wanted; V1 records only the provider's synchronous "accepted" state;
 *  - a written consent record per patient — already enforced here by the
 *    `messagingConsent = GRANTED` fail-closed check before any send.
 * Until those exist, this function stays on the mock path by design.
 */
export async function sendAppointmentReminder(
  to: string,
  message: string,
): Promise<ReminderDeliveryResult> {
  const provider = "mock";
  const digits = toDialableNumber(to);

  if (digits.length < 10) {
    return {
      ok: false,
      provider,
      providerMessageId: null,
      deliveryStatus: "failed",
      error: `Phone number is not dialable (${digits.length} digits, need at least 10).`,
    };
  }

  const digest = createHash("sha256").update(`${digits}\n${message}`, "utf8").digest("hex");
  return {
    ok: true,
    provider,
    providerMessageId: `mock_${digest.slice(0, 20)}`,
    deliveryStatus: "accepted",
  };
}
