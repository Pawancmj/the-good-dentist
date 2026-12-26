/**
 * Admin settings — clinic configuration for GET /api/admin/settings.
 *
 * The Settings screen surfaces the signed-in staff profile plus the
 * database-owned schedule rules (clinic hours, slot interval, booking
 * policy) so staff can see exactly what the booking engine enforces.
 * Schedule values remain READ-ONLY (the seed owns them); the one
 * writable field is the Phase E reminder template — an ADMIN-only,
 * audited update through `updateReminderTemplate` (PATCH).
 *
 * Returns `null` when no database is configured (route maps to 503).
 */

import { getPrisma } from "../db";
import type { SessionStaff } from "../auth";
import { DEFAULT_REMINDER_TEMPLATE } from "../reminders/template";
import { AdminError } from "./dashboard";

export type AdminSettingsHours = {
  /** 0 = Sunday … 6 = Saturday (clinic-local). */
  weekday: number;
  closed: boolean;
  opensAtMinutes: number;
  closesAtMinutes: number;
  breakStartMinutes: number | null;
  breakEndMinutes: number | null;
};

export type AdminSettings = {
  /** The signed-in staff member's own account (never anyone else's). */
  staff: {
    fullName: string;
    email: string;
    role: SessionStaff["role"];
    joinedAt: string;
  };
  clinic: { name: string; timezone: string };
  /** Grid step every bookable slot must land on. */
  slotIntervalMinutes: number;
  bookingPolicy: "MANUAL_APPROVAL" | "AUTO_CONFIRM";
  /** All 7 weekdays, Sunday-first, straight from ClinicHour. */
  hours: AdminSettingsHours[];
  /** Custom reminder template (Phase E); null = built-in default applies. */
  reminderTemplate: string | null;
  /** The built-in default text — shown when `reminderTemplate` is null. */
  reminderTemplateDefault: string;
};

export async function getAdminSettings(
  session: Pick<SessionStaff, "id">,
): Promise<AdminSettings | null> {
  const prisma = getPrisma();
  if (!prisma) return null;

  const [staff, config] = await Promise.all([
    prisma.staff.findUnique({
      where: { id: session.id },
      select: {
        fullName: true,
        email: true,
        role: true,
        active: true,
        createdAt: true,
      },
    }),
    prisma.clinicConfig.findUnique({
      where: { id: "singleton" },
      select: {
        clinicName: true,
        timezone: true,
        slotIntervalMinutes: true,
        bookingPolicy: true,
        reminderTemplate: true,
        hours: { orderBy: { weekday: "asc" } },
      },
    }),
  ]);

  // The session already proved the account is active; a missing row here
  // means the account was deleted mid-session — treat as re-auth required.
  if (!staff || !staff.active) {
    throw new AdminError("UNAUTHORIZED", "Your staff account is no longer active.");
  }
  if (!config) {
    throw new AdminError("SERVICE_UNAVAILABLE", "The clinic schedule is not configured yet.");
  }

  return {
    staff: {
      fullName: staff.fullName,
      email: staff.email,
      role: staff.role as SessionStaff["role"],
      joinedAt: staff.createdAt.toISOString(),
    },
    clinic: { name: config.clinicName, timezone: config.timezone },
    slotIntervalMinutes: config.slotIntervalMinutes,
    bookingPolicy: config.bookingPolicy as AdminSettings["bookingPolicy"],
    reminderTemplate: config.reminderTemplate,
    reminderTemplateDefault: DEFAULT_REMINDER_TEMPLATE,
    hours: config.hours.map((hour) => ({
      weekday: hour.weekday,
      closed: hour.closed,
      opensAtMinutes: hour.opensAtMinutes,
      closesAtMinutes: hour.closesAtMinutes,
      breakStartMinutes: hour.breakStartMinutes,
      breakEndMinutes: hour.breakEndMinutes,
    })),
  };
}

/**
 * Save the editable reminder message template (ADMIN, Phase E).
 *
 * `null` clears the custom template — the built-in default in
 * lib/server/reminders/template.ts applies again. Validation (unknown
 * placeholders, missing `{patientName}`/`{date}`/`{time}`) happens in
 * zod before this is called; the audit row names the FIELD only, never
 * the content (message text is not PII, but the audit trail is a summary).
 */
export async function updateReminderTemplate(
  template: string | null,
  staffId: string,
): Promise<string | null> {
  const prisma = getPrisma();
  if (!prisma) {
    throw new AdminError(
      "SERVICE_UNAVAILABLE",
      "Settings are temporarily unavailable — the database is not configured.",
    );
  }

  const value = template && template.length > 0 ? template : null;

  return prisma.$transaction(async (tx) => {
    const existing = await tx.clinicConfig.findUnique({
      where: { id: "singleton" },
      select: { id: true },
    });
    if (!existing) {
      throw new AdminError("SERVICE_UNAVAILABLE", "The clinic configuration is not seeded.");
    }

    await tx.clinicConfig.update({
      where: { id: "singleton" },
      data: { reminderTemplate: value },
    });
    await tx.auditLog.create({
      data: {
        staffId,
        action: "settings.update",
        entityType: "ClinicConfig",
        entityId: "singleton",
        metadata: { fields: ["reminderTemplate"], mode: value === null ? "default" : "custom" },
      },
    });
    return value;
  });
}
