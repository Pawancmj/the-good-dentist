/**
 * Appointment reminder job (Phase E) — the one place reminders are armed
 * and sent. Invoked by `GET /api/cron/appointment-reminders` (Vercel Cron
 * at 08:30 Asia/Kolkata = `0 3 * * *` UTC) and callable directly in tests.
 *
 * Rules enforced HERE (server-side, never in the UI):
 *  - FAIL CLOSED on consent: only `Patient.messagingConsent = GRANTED`
 *    ever reaches the provider. UNKNOWN and DENIED record a SKIPPED row
 *    with the reason, so the decision is auditable without a send.
 *  - Only CONFIRMED appointments starting on the clinic-local run day are
 *    considered; PENDING / CANCELLED / COMPLETED / NO_SHOW never arm a
 *    reminder.
 *  - DEDUPE: `@@unique([appointmentId, scheduledDate])` means one row per
 *    appointment per day. A row already SENT / SKIPPED / CANCELLED (or
 *    FAILED at the attempt cap) is never touched again — the cron can
 *    retry safely all day.
 *  - ATTEMPT CLAIM: before each provider call the row's `attempts` is
 *    incremented with a conditional update (`status ∈ {SCHEDULED, FAILED}
 *    AND attempts < 3 AND scheduledFor <= now`). A concurrent run loses
 *    the claim (count 0) and does nothing — at most one send per attempt,
 *    and at most 3 attempts per row.
 *  - The window opens at 08:30 clinic time (`scheduledFor`, stored UTC);
 *    a run before that leaves rows SCHEDULED (counted as `waiting`).
 *    There is no upper cut-off in code: late retries before midnight
 *    still deliver, the cron schedule is what bounds normal timing.
 *  - RESCHEDULES: SCHEDULED rows for a date the appointment no longer
 *    occupies (either direction) are marked CANCELLED — kept for the
 *    audit trail, per the schema's contract.
 *  - The rendered message is snapshotted on the row (`messageBody`)
 *    BEFORE the provider call, so even a failed attempt shows exactly
 *    what was tried.
 *
 * No AuditLog rows: the cron has no staff actor (AuditLog.staffId would
 * be null) and every attempt is already durably evidenced on the
 * AppointmentReminder row itself. Staff ACTIONS (consent, template) are
 * audited through their own endpoints.
 */

import { Prisma, type PrismaClient } from "@/generated/prisma/client";

import { sendAppointmentReminder } from "@/lib/whatsapp";

import { getPrisma } from "../db";
import { clinicDateKey, parseDateKey, zonedTimeToUtc } from "../schedule";
import { AdminError } from "../admin/dashboard";
import {
  formatReminderDate,
  formatReminderTime,
  renderReminderTemplate,
} from "./template";

/** Give up on a row after this many provider attempts. */
export const MAX_REMINDER_ATTEMPTS = 3;

/** The reminder window opens at 08:30 clinic-local time. */
const WINDOW_OPEN_MINUTES = 8 * 60 + 30;

export type ReminderRunSummary = {
  /** Clinic-local run day (`YYYY-MM-DD`). */
  date: string;
  timezone: string;
  /** UTC instant the window opened (08:30 clinic time). */
  windowOpensAt: string;
  /** CONFIRMED appointments starting on the run day. */
  candidates: number;
  /** Provider accepted the message this run. */
  sent: number;
  /** Provider refused / number not dialable — row left FAILED for retry. */
  failed: number;
  /** No consent (fail closed) — row recorded SKIPPED with the reason. */
  skipped: number;
  /** Row armed but the 08:30 window has not opened yet. */
  waiting: number;
  /** Rows already resolved (SENT / SKIPPED / attempt cap) — dedupe held. */
  deduped: number;
  /** SCHEDULED rows cancelled because the appointment moved or status changed. */
  cancelledStale: number;
};

function requirePrisma(): PrismaClient {
  const prisma = getPrisma();
  if (!prisma) {
    throw new AdminError(
      "SERVICE_UNAVAILABLE",
      "Appointment reminders are temporarily unavailable — the database is not configured.",
    );
  }
  return prisma;
}

/**
 * Arm and send today's reminders. Idempotent: running it twice in the
 * same window performs no second send (dedupe + attempt claim).
 *
 * @param now — injectable clock; tests drive the window explicitly.
 * @throws AdminError SERVICE_UNAVAILABLE when no database is configured.
 */
export async function runAppointmentReminders(now = new Date()): Promise<ReminderRunSummary> {
  const prisma = requirePrisma();

  const config = await prisma.clinicConfig.findUnique({
    where: { id: "singleton" },
    select: { clinicName: true, timezone: true, reminderTemplate: true },
  });
  if (!config) {
    throw new AdminError("SERVICE_UNAVAILABLE", "The clinic configuration is not seeded.");
  }
  const timezone = config.timezone;

  const date = clinicDateKey(now, timezone);
  const parsed = parseDateKey(date);
  if (!parsed) {
    throw new AdminError("SERVICE_UNAVAILABLE", `Could not resolve the clinic date (${date}).`);
  }

  const dayStart = zonedTimeToUtc(parsed.year, parsed.month, parsed.day, 0, timezone);
  const tomorrow = new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day + 1));
  const dayEnd = zonedTimeToUtc(
    tomorrow.getUTCFullYear(),
    tomorrow.getUTCMonth() + 1,
    tomorrow.getUTCDate(),
    0,
    timezone,
  );
  const windowOpensAt = zonedTimeToUtc(
    parsed.year,
    parsed.month,
    parsed.day,
    WINDOW_OPEN_MINUTES,
    timezone,
  );

  const summary: ReminderRunSummary = {
    date,
    timezone,
    windowOpensAt: windowOpensAt.toISOString(),
    candidates: 0,
    sent: 0,
    failed: 0,
    skipped: 0,
    waiting: 0,
    deduped: 0,
    cancelledStale: 0,
  };

  /* ---------------- stale-row sweeps (reschedules, both directions) -------------- */

  // Appointment no longer starts on this row's date (moved away).
  const movedAway = await prisma.appointmentReminder.updateMany({
    where: {
      status: "SCHEDULED",
      scheduledDate: date,
      appointment: { isNot: { startsAt: { gte: dayStart, lt: dayEnd } } },
    },
    data: {
      status: "CANCELLED",
      lastRescheduledAt: now,
      failureReason: "Appointment no longer starts on this date — reminder cancelled.",
    },
  });
  summary.cancelledStale += movedAway.count;

  // Appointment still today but no longer CONFIRMED (cancelled / reopened).
  const noLongerConfirmed = await prisma.appointmentReminder.updateMany({
    where: {
      status: "SCHEDULED",
      scheduledDate: date,
      appointment: { isNot: { status: "CONFIRMED" } },
    },
    data: {
      status: "CANCELLED",
      lastRescheduledAt: now,
      failureReason: "Appointment is no longer CONFIRMED — reminder cancelled.",
    },
  });
  summary.cancelledStale += noLongerConfirmed.count;

  /* ---------------- candidates: CONFIRMED appointments today --------------------- */

  const candidates = await prisma.appointment.findMany({
    where: { startsAt: { gte: dayStart, lt: dayEnd }, status: "CONFIRMED" },
    orderBy: { startsAt: "asc" },
    select: {
      id: true,
      startsAt: true,
      patient: { select: { fullName: true, phone: true, messagingConsent: true } },
      doctor: { select: { name: true } },
      service: { select: { name: true } },
    },
  });
  summary.candidates = candidates.length;

  for (const appointment of candidates) {
    const consent = appointment.patient.messagingConsent;

    /* -- fail closed: no consent → SKIPPED row, never a provider call -- */
    if (consent !== "GRANTED") {
      const reason =
        consent === "DENIED"
          ? "Messaging consent is DENIED — reminder skipped."
          : "Messaging consent is not recorded (UNKNOWN) — reminder skipped.";
      const key = {
        appointmentId_scheduledDate: { appointmentId: appointment.id, scheduledDate: date },
      };
      const existing = await prisma.appointmentReminder.findUnique({ where: key });
      if (!existing) {
        try {
          await prisma.appointmentReminder.create({
            data: {
              appointmentId: appointment.id,
              scheduledDate: date,
              scheduledFor: windowOpensAt,
              status: "SKIPPED",
              failureReason: reason,
            },
          });
          summary.skipped += 1;
          continue;
        } catch (error) {
          // Lost a creation race with a concurrent run — fall through to
          // the convert/dedupe path on the row that now exists.
          if (
            !(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")
          ) {
            throw error;
          }
        }
      }
      const current = existing ?? (await prisma.appointmentReminder.findUnique({ where: key }));
      if (current && current.status === "SCHEDULED") {
        // Convert ONLY an as-yet-unresolved SCHEDULED row; an already
        // SENT/FAILED/CANCELLED row is never rewritten (dedupe).
        await prisma.appointmentReminder.update({
          where: { id: current.id },
          data: { status: "SKIPPED", failureReason: reason },
        });
        summary.skipped += 1;
      } else {
        summary.deduped += 1;
      }
      continue;
    }

    /* -- reschedule trail: cancel this appointment's rows for other dates -- */
    const staleOthers = await prisma.appointmentReminder.updateMany({
      where: {
        appointmentId: appointment.id,
        status: "SCHEDULED",
        scheduledDate: { not: date },
      },
      data: {
        status: "CANCELLED",
        lastRescheduledAt: now,
        failureReason: "Appointment rescheduled — reminder re-armed for the new date.",
      },
    });
    summary.cancelledStale += staleOthers.count;

    /* -- arm today's row (dedupe: one row per appointment per day) -- */
    const row = await prisma.appointmentReminder.upsert({
      where: {
        appointmentId_scheduledDate: { appointmentId: appointment.id, scheduledDate: date },
      },
      create: {
        appointmentId: appointment.id,
        scheduledDate: date,
        scheduledFor: windowOpensAt,
        status: "SCHEDULED",
      },
      update: {},
    });

    /* -- claim one attempt (conditional; a concurrent run loses) -- */
    const claimed = await prisma.appointmentReminder.updateMany({
      where: {
        id: row.id,
        status: { in: ["SCHEDULED", "FAILED"] },
        attempts: { lt: MAX_REMINDER_ATTEMPTS },
        scheduledFor: { lte: now },
      },
      data: { attempts: { increment: 1 } },
    });
    if (claimed.count === 0) {
      // Not claimable: already resolved, exhausted, or window not open.
      if (row.status === "SCHEDULED" && row.scheduledFor > now) {
        summary.waiting += 1;
      } else {
        summary.deduped += 1;
      }
      continue;
    }

    /* -- render + send + record the outcome -- */
    const message = renderReminderTemplate(config.reminderTemplate, {
      patientName: appointment.patient.fullName,
      clinicName: config.clinicName,
      date: formatReminderDate(appointment.startsAt, timezone),
      time: formatReminderTime(appointment.startsAt, timezone),
      doctor: appointment.doctor.name,
      service: appointment.service.name,
    });

    const delivery = await sendAppointmentReminder(appointment.patient.phone, message);

    await prisma.appointmentReminder.update({
      where: { id: row.id },
      data: {
        status: delivery.ok ? "SENT" : "FAILED",
        provider: delivery.provider,
        providerMessageId: delivery.providerMessageId,
        deliveryStatus: delivery.deliveryStatus,
        sentAt: delivery.ok ? now : null,
        failureReason: delivery.ok ? null : (delivery.error ?? "Provider rejected the message."),
        messageBody: message,
      },
    });

    if (delivery.ok) {
      summary.sent += 1;
    } else {
      summary.failed += 1;
    }
  }

  return summary;
}
