/**
 * Phase E integration tests — appointment reminders (job + cron route),
 * consent fail-closed, template editing and consent recording, against a
 * REAL PostgreSQL database (no network, no live WhatsApp).
 *
 * Covers:
 *  - Cron auth: 503 when CRON_SECRET is unset (fail closed), 401 for a
 *    missing/wrong bearer, 200 with the run summary for the right one,
 *    405 + Allow header for POST
 *  - runAppointmentReminders(): CONFIRMED + consent GRANTED → SENT with a
 *    rendered messageBody snapshot and a mock provider id; UNKNOWN /
 *    DENIED → SKIPPED with the reason (never a provider call); PENDING /
 *    CANCELLED / tomorrow's appointments → no row at all; a
 *    non-dialable phone → FAILED with the reason and the snapshot kept
 *  - DEDUPE: a second run never re-sends (attempts + sentAt unchanged)
 *  - WINDOW: a run before 08:30 clinic time leaves rows SCHEDULED
 *    (waiting); the 08:30 run sends them
 *  - ATTEMPT CAP: a row at 3 attempts is never touched again
 *  - RESCHEDULES: rows for dates the appointment no longer occupies are
 *    CANCELLED in both directions, and a de-CONFIRMED appointment's row
 *    is cancelled too
 *  - PATCH /api/admin/settings: 401 / 403 STAFF / 400 (unknown
 *    placeholder, missing required token) / 200 save + reset with the
 *    `settings.update` audit row / 405 DELETE
 *  - PATCH /api/admin/patients/[id]: messagingConsent persists with a
 *    decision timestamp that only moves when the value changes, audited
 *    as `patient.update`; 401 / 403 STAFF / 400 invalid value
 *
 * Gating + disposable-DB assumption identical to the other suites: the
 * suite WIPES all dental + booking + auth rows — never point it at
 * production.
 */

import "dotenv/config";

if (process.env.TEST_DATABASE_URL) {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
}

// Refuse — loudly, before any query runs — to touch anything that is not a
// disposable database (see tests/integration/db-guard.ts).
import { assertDisposableDatabase } from "./db-guard";
assertDisposableDatabase(process.env.DATABASE_URL);

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { GET as cronGet, POST as cronPost } from "@/app/api/cron/appointment-reminders/route";
import { PATCH as patientPatch } from "@/app/api/admin/patients/[id]/route";
import { DELETE as settingsDelete, PATCH as settingsPatch, GET as settingsGet } from "@/app/api/admin/settings/route";
import { hashPassword } from "@/lib/server/auth";
import { getPrisma } from "@/lib/server/db";
import { clinicDateKey, zonedTimeToUtc } from "@/lib/server/schedule";
import {
  MAX_REMINDER_ATTEMPTS,
  runAppointmentReminders,
} from "@/lib/server/reminders/run";

import { authed, login, makeRequest, wipeAllData } from "./dental-helpers";

const prisma = getPrisma();
const describeDb = prisma ? describe : describe.skip;

const CRON_SECRET_TEST = "integration-cron-secret-0123456789abcdef";
const originalCronSecret = process.env.CRON_SECRET;

let ipSeq = 700;
function nextIp(): string {
  ipSeq += 1;
  return `10.95.0.${ipSeq % 250}`;
}

function request(
  path: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
  auth?: { headers: Record<string, string> },
) {
  const merged = auth ? { ...init, headers: { ...init.headers, ...auth.headers } } : init;
  return makeRequest(path, merged, nextIp());
}

/* Fixtures are resolved in beforeAll (timezone + seeded doctors/services). */
let tz = "Asia/Kolkata";
let clinicName = "";
let todayKey = "";
let doctorId = "";
let serviceId = "";

function at(dateKey: string, minutes: number): Date {
  const [year, month, day] = dateKey.split("-").map(Number);
  return zonedTimeToUtc(year, month, day, minutes, tz);
}

function shiftKey(dateKey: string, days: number): string {
  const date = new Date(`${dateKey}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** Run the job as if the cron fired at `hour:minute` clinic-local time. */
function runAt(hour: number, minute = 0) {
  return runAppointmentReminders(at(todayKey, hour * 60 + minute));
}

async function makeAppointment(options: {
  publicId: string;
  patientId: string;
  dateKey: string;
  minutes: number;
  status: "PENDING" | "CONFIRMED" | "CANCELLED" | "COMPLETED" | "NO_SHOW";
}) {
  await prisma!.appointment.create({
    data: {
      publicId: options.publicId,
      patientId: options.patientId,
      doctorId,
      serviceId,
      startsAt: at(options.dateKey, options.minutes),
      endsAt: at(options.dateKey, options.minutes + 30),
      status: options.status,
    },
  });
}

/** Pre-arm a reminder row directly (reschedule / de-confirm scenarios). */
async function armRow(appointmentId: string, dateKey: string) {
  return prisma!.appointmentReminder.create({
    data: {
      appointmentId,
      scheduledDate: dateKey,
      scheduledFor: at(dateKey, 8 * 60 + 30),
      status: "SCHEDULED",
    },
  });
}

async function reminderFor(appointmentPublicId: string, dateKey?: string) {
  const appointment = await prisma!.appointment.findUnique({
    where: { publicId: appointmentPublicId },
    select: { id: true },
  });
  if (!appointment) return null;
  return prisma!.appointmentReminder.findUnique({
    where: {
      appointmentId_scheduledDate: {
        appointmentId: appointment.id,
        scheduledDate: dateKey ?? todayKey,
      },
    },
  });
}

describeDb("Appointment reminders, cron + consent + template (real PostgreSQL)", () => {
  let adminCookie = "";
  let staffCookie = "";
  let unknownPatientId = "";

  beforeAll(async () => {
    if (!prisma) return;
    const config = await prisma.clinicConfig.findUnique({ where: { id: "singleton" } });
    if (!config) {
      throw new Error("Database is not seeded — run: npx prisma migrate deploy && npm run db:seed");
    }
    tz = config.timezone;
    clinicName = config.clinicName;
    todayKey = clinicDateKey(new Date(), tz);

    // Fail-closed first: the 503 test needs the secret ABSENT.
    if (originalCronSecret === undefined) delete process.env.CRON_SECRET;
    else delete process.env.CRON_SECRET;

    await wipeAllData(prisma);

    const doctor = await prisma.doctor.findFirst({
      where: { active: true },
      orderBy: { sortOrder: "asc" },
    });
    const service = await prisma.service.findUnique({ where: { slug: "general-dentistry" } });
    if (!doctor || !service) {
      throw new Error("Database is not seeded — doctors/services are missing.");
    }
    doctorId = doctor.id;
    serviceId = service.id;

    const suffix = Date.now();
    const password = "reminders-test-pw-123";
    await prisma.staff.create({
      data: {
        email: `admin-rem-${suffix}@example.test`,
        fullName: "Admin ReminderTest",
        passwordHash: await hashPassword(password),
        role: "ADMIN",
        active: true,
      },
    });
    await prisma.staff.create({
      data: {
        email: `staff-rem-${suffix}@example.test`,
        fullName: "Staff ReminderTest",
        passwordHash: await hashPassword(password),
        role: "STAFF",
        active: true,
      },
    });
    adminCookie = await login(`admin-rem-${suffix}@example.test`, password, nextIp());
    staffCookie = await login(`staff-rem-${suffix}@example.test`, password, nextIp());

    /* Patients across every consent / status / phone combination. */
    const granted = await prisma.patient.create({
      data: {
        fullName: "Gita Rao",
        phone: "9876500001",
        messagingConsent: "GRANTED",
        messagingConsentAt: new Date(),
      },
    });
    const unknown = await prisma.patient.create({
      data: { fullName: "Uma Nair", phone: "9876500002" }, // consent default: UNKNOWN
    });
    unknownPatientId = unknown.id;
    const denied = await prisma.patient.create({
      data: {
        fullName: "Dev Malhotra",
        phone: "9876500003",
        messagingConsent: "DENIED",
        messagingConsentAt: new Date(),
      },
    });
    const pending = await prisma.patient.create({
      data: {
        fullName: "Pia Shah",
        phone: "9876500004",
        messagingConsent: "GRANTED",
        messagingConsentAt: new Date(),
      },
    });
    const cancelled = await prisma.patient.create({
      data: {
        fullName: "Cara Dutt",
        phone: "9876500005",
        messagingConsent: "GRANTED",
        messagingConsentAt: new Date(),
      },
    });
    const badPhone = await prisma.patient.create({
      data: {
        fullName: "Bala Iyer",
        phone: "123", // not dialable → provider fails locally
        messagingConsent: "GRANTED",
        messagingConsentAt: new Date(),
      },
    });
    const tomorrow = await prisma.patient.create({
      data: {
        fullName: "Tara Sen",
        phone: "9876500006",
        messagingConsent: "GRANTED",
        messagingConsentAt: new Date(),
      },
    });

    await makeAppointment({
      publicId: "rem_apt_granted",
      patientId: granted.id,
      dateKey: todayKey,
      minutes: 15 * 60,
      status: "CONFIRMED",
    });
    await makeAppointment({
      publicId: "rem_apt_unknown",
      patientId: unknown.id,
      dateKey: todayKey,
      minutes: 16 * 60,
      status: "CONFIRMED",
    });
    await makeAppointment({
      publicId: "rem_apt_denied",
      patientId: denied.id,
      dateKey: todayKey,
      minutes: 17 * 60,
      status: "CONFIRMED",
    });
    await makeAppointment({
      publicId: "rem_apt_pending",
      patientId: pending.id,
      dateKey: todayKey,
      minutes: 11 * 60,
      status: "PENDING",
    });
    await makeAppointment({
      publicId: "rem_apt_cancelled",
      patientId: cancelled.id,
      dateKey: todayKey,
      minutes: 12 * 60,
      status: "CANCELLED",
    });
    await makeAppointment({
      publicId: "rem_apt_badphone",
      patientId: badPhone.id,
      dateKey: todayKey,
      minutes: 18 * 60,
      status: "CONFIRMED",
    });
    await makeAppointment({
      publicId: "rem_apt_tomorrow",
      patientId: tomorrow.id,
      dateKey: shiftKey(todayKey, 1),
      minutes: 10 * 60,
      status: "CONFIRMED",
    });
  });

  afterAll(async () => {
    if (originalCronSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = originalCronSecret;
    if (!prisma) return;
    await wipeAllData(prisma);
  });

  /* ---------------- cron authentication ---------------- */

  it("fails closed with 503 when CRON_SECRET is not configured", async () => {
    delete process.env.CRON_SECRET;
    const response = await cronGet(request("/api/cron/appointment-reminders"));
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("401s a missing or wrong bearer once the secret exists, 405s POST", async () => {
    process.env.CRON_SECRET = CRON_SECRET_TEST;

    const noAuth = await cronGet(request("/api/cron/appointment-reminders"));
    expect(noAuth.status).toBe(401);

    const wrong = await cronGet(
      request("/api/cron/appointment-reminders", {
        headers: { authorization: "Bearer definitely-not-the-secret" },
      }),
    );
    expect(wrong.status).toBe(401);

    const method = await cronPost();
    expect(method.status).toBe(405);
    expect(method.headers.get("allow")).toBe("GET");
  });

  /* ---------------- the job itself ---------------- */

  it("sends for GRANTED consent, skips UNKNOWN/DENIED with reasons, ignores non-CONFIRMED and tomorrow", async () => {
    const summary = await runAt(9, 0);

    expect(summary.date).toBe(todayKey);
    expect(summary.timezone).toBe(tz);
    expect(summary).toMatchObject({
      candidates: 4, // granted, unknown, denied, badphone (pending/cancelled/tomorrow excluded)
      sent: 1,
      failed: 1,
      skipped: 2,
      waiting: 0,
      deduped: 0,
      cancelledStale: 0,
    });

    // GRANTED → SENT with the rendered message snapshotted.
    const grantedRow = await reminderFor("rem_apt_granted");
    expect(grantedRow?.status).toBe("SENT");
    expect(grantedRow?.attempts).toBe(1);
    expect(grantedRow?.provider).toBe("mock");
    expect(grantedRow?.providerMessageId).toMatch(/^mock_/);
    expect(grantedRow?.deliveryStatus).toBe("accepted");
    expect(grantedRow?.sentAt).not.toBeNull();
    expect(grantedRow?.failureReason).toBeNull();
    expect(grantedRow?.messageBody).toContain("Gita Rao");
    expect(grantedRow?.messageBody).toContain(clinicName);
    expect(grantedRow?.messageBody).toMatch(/\d{1,2}:\d{2}/);

    // UNKNOWN → SKIPPED, fail closed, never a provider call.
    const unknownRow = await reminderFor("rem_apt_unknown");
    expect(unknownRow?.status).toBe("SKIPPED");
    expect(unknownRow?.attempts).toBe(0);
    expect(unknownRow?.provider).toBeNull();
    expect(unknownRow?.failureReason).toContain("UNKNOWN");

    // DENIED → SKIPPED with the explicit reason.
    const deniedRow = await reminderFor("rem_apt_denied");
    expect(deniedRow?.status).toBe("SKIPPED");
    expect(deniedRow?.failureReason).toContain("DENIED");

    // Not-dialable phone → FAILED (reason recorded), message still snapshotted.
    const badRow = await reminderFor("rem_apt_badphone");
    expect(badRow?.status).toBe("FAILED");
    expect(badRow?.attempts).toBe(1);
    expect(badRow?.deliveryStatus).toBe("failed");
    expect(badRow?.failureReason).toMatch(/dialable/i);
    expect(badRow?.messageBody).toContain("Bala Iyer");

    // PENDING / CANCELLED / tomorrow: no reminder row at all.
    expect(await reminderFor("rem_apt_pending")).toBeNull();
    expect(await reminderFor("rem_apt_cancelled")).toBeNull();
    expect(await reminderFor("rem_apt_tomorrow")).toBeNull();
    expect(await reminderFor("rem_apt_tomorrow", shiftKey(todayKey, 1))).toBeNull();
  });

  it("is idempotent: a second run in the same window never re-sends", async () => {
    const before = await reminderFor("rem_apt_granted");
    const summary = await runAt(9, 30);

    expect(summary).toMatchObject({ sent: 0, failed: 1, skipped: 0, waiting: 0, deduped: 3 });

    const after = await reminderFor("rem_apt_granted");
    expect(after?.attempts).toBe(1);
    expect(after?.sentAt?.getTime()).toBe(before?.sentAt?.getTime());

    // The FAILED row retries (attempt 2 of the cap) — still failing locally.
    const badRow = await reminderFor("rem_apt_badphone");
    expect(badRow?.attempts).toBe(2);
    expect(badRow?.status).toBe("FAILED");
  });

  it("holds rows SCHEDULED before the 08:30 window and sends at the window", async () => {
    const armed = await prisma!.patient.create({
      data: {
        fullName: "Aman Joshi",
        phone: "9876500007",
        messagingConsent: "GRANTED",
        messagingConsentAt: new Date(),
      },
    });
    await makeAppointment({
      publicId: "rem_apt_armed",
      patientId: armed.id,
      dateKey: todayKey,
      minutes: 14 * 60,
      status: "CONFIRMED",
    });

    // 08:00 — window not open yet: armed, not sent.
    const early = await runAt(8, 0);
    expect(early.waiting).toBe(1);
    const waitingRow = await reminderFor("rem_apt_armed");
    expect(waitingRow?.status).toBe("SCHEDULED");
    expect(waitingRow?.provider).toBeNull();

    // 08:30 — the window opens: sent.
    const atWindow = await runAt(8, 30);
    expect(atWindow.sent).toBe(1);
    const sentRow = await reminderFor("rem_apt_armed");
    expect(sentRow?.status).toBe("SENT");
    expect(sentRow?.attempts).toBe(1);
  });

  it("never exceeds the attempt cap", async () => {
    const badRow = await reminderFor("rem_apt_badphone");
    expect(badRow?.attempts).toBe(MAX_REMINDER_ATTEMPTS); // 3 after the retry above

    const summary = await runAt(10, 0);
    expect(summary.failed).toBe(0);
    expect(summary.sent).toBe(0);

    const after = await reminderFor("rem_apt_badphone");
    expect(after?.attempts).toBe(MAX_REMINDER_ATTEMPTS);
    expect(after?.status).toBe("FAILED");
  });

  it("cancels stale rows on reschedule (both directions) and on de-confirming", async () => {
    /* Moved AWAY: a row armed for TODAY, but the appointment now starts TOMORROW. */
    const moved = await prisma!.patient.create({
      data: {
        fullName: "Mira Khan",
        phone: "9876500008",
        messagingConsent: "GRANTED",
        messagingConsentAt: new Date(),
      },
    });
    await makeAppointment({
      publicId: "rem_apt_moved",
      patientId: moved.id,
      dateKey: shiftKey(todayKey, 1),
      minutes: 13 * 60,
      status: "CONFIRMED",
    });
    const movedApt = await prisma!.appointment.findUnique({
      where: { publicId: "rem_apt_moved" },
      select: { id: true },
    });
    await armRow(movedApt!.id, todayKey);

    /* MOVED ONTO today: a row armed for YESTERDAY, appointment now starts TODAY. */
    const rearmed = await prisma!.patient.create({
      data: {
        fullName: "Ravi Kumar",
        phone: "9876500009",
        messagingConsent: "GRANTED",
        messagingConsentAt: new Date(),
      },
    });
    await makeAppointment({
      publicId: "rem_apt_rearmed",
      patientId: rearmed.id,
      dateKey: todayKey,
      minutes: 19 * 60,
      status: "CONFIRMED",
    });
    const rearmedApt = await prisma!.appointment.findUnique({
      where: { publicId: "rem_apt_rearmed" },
      select: { id: true },
    });
    await armRow(rearmedApt!.id, shiftKey(todayKey, -1));

    /* De-CONFIRMED: row armed today, then staff sets the appointment back to PENDING. */
    const reopen = await prisma!.patient.create({
      data: {
        fullName: "Ritu Jain",
        phone: "9876500010",
        messagingConsent: "GRANTED",
        messagingConsentAt: new Date(),
      },
    });
    await makeAppointment({
      publicId: "rem_apt_reopen",
      patientId: reopen.id,
      dateKey: todayKey,
      minutes: 20 * 60,
      status: "CONFIRMED",
    });
    const reopenApt = await prisma!.appointment.findUnique({
      where: { publicId: "rem_apt_reopen" },
      select: { id: true },
    });
    await armRow(reopenApt!.id, todayKey);
    await prisma!.appointment.update({
      where: { id: reopenApt!.id },
      data: { status: "PENDING" },
    });

    const summary = await runAt(11, 0);

    // Moved away → today's stale row cancelled (kept for the audit trail).
    const movedRow = await reminderFor("rem_apt_moved");
    expect(movedRow?.status).toBe("CANCELLED");
    expect(movedRow?.failureReason).toContain("no longer starts");

    // Rearmed → yesterday's row cancelled, TODAY's row armed and SENT.
    const staleRow = await reminderFor("rem_apt_rearmed", shiftKey(todayKey, -1));
    expect(staleRow?.status).toBe("CANCELLED");
    expect(staleRow?.failureReason).toContain("rescheduled");
    const freshRow = await reminderFor("rem_apt_rearmed");
    expect(freshRow?.status).toBe("SENT");
    expect(freshRow?.attempts).toBe(1);

    // De-confirmed → row cancelled, nothing sent for it.
    const reopenRow = await reminderFor("rem_apt_reopen");
    expect(reopenRow?.status).toBe("CANCELLED");
    expect(reopenRow?.failureReason).toContain("CONFIRMED");

    expect(summary.cancelledStale).toBe(3);
    expect(summary.sent).toBe(1); // only the re-armed appointment
  });

  /* ---------------- cron end-to-end ---------------- */

  it("runs the job through the cron route with the right bearer", async () => {
    process.env.CRON_SECRET = CRON_SECRET_TEST;
    const response = await cronGet(
      request("/api/cron/appointment-reminders", {
        headers: { authorization: `Bearer ${CRON_SECRET_TEST}` },
      }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const { run } = await response.json();
    expect(run.date).toBe(todayKey);
    expect(run.timezone).toBe(tz);
    expect(typeof run.sent).toBe("number");
    expect(typeof run.deduped).toBe("number");
  });

  /* ---------------- settings: reminder template (ADMIN) ---------------- */

  it("validates and saves the reminder template (401/403/400/200/405)", async () => {
    const path = "/api/admin/settings";

    // 401 without a session.
    expect(
      (await settingsPatch(request(path, { method: "PATCH", body: { reminderTemplate: "x" } })))
        .status,
    ).toBe(401);

    // 403 for STAFF.
    expect(
      (
        await settingsPatch(
          request(
            path,
            { method: "PATCH", body: { reminderTemplate: "x" } },
            authed(staffCookie),
          ),
        )
      ).status,
    ).toBe(403);

    // 400 unknown placeholder.
    const unknownToken = await settingsPatch(
      request(
        path,
        {
          method: "PATCH",
          body: {
            reminderTemplate:
              "Hi {patientName} on {date} at {time} — ref {bookingRef}",
          },
        },
        authed(adminCookie),
      ),
    );
    expect(unknownToken.status).toBe(400);

    // 400 missing a required token.
    const missingTime = await settingsPatch(
      request(
        path,
        { method: "PATCH", body: { reminderTemplate: "Hi {patientName} on {date}." } },
        authed(adminCookie),
      ),
    );
    expect(missingTime.status).toBe(400);

    // 200 save — and it round-trips through GET.
    const custom = "Hello {patientName}, see you on {date} at {time} with {doctor}.";
    const saved = await settingsPatch(
      request(
        path,
        { method: "PATCH", body: { reminderTemplate: custom } },
        authed(adminCookie),
      ),
    );
    expect(saved.status).toBe(200);
    expect((await saved.json()).reminderTemplate).toBe(custom);

    const read = await settingsGet(request(path, {}, authed(adminCookie)));
    expect((await read.json()).settings.reminderTemplate).toBe(custom);

    // Audited by field name only.
    const audit = await prisma!.auditLog.findFirst({
      where: { action: "settings.update", entityType: "ClinicConfig" },
      orderBy: { createdAt: "desc" },
    });
    expect(audit).not.toBeNull();
    expect((audit?.metadata as { fields?: string[] })?.fields).toEqual(["reminderTemplate"]);

    // 200 reset to the built-in default (null).
    const reset = await settingsPatch(
      request(path, { method: "PATCH", body: { reminderTemplate: null } }, authed(adminCookie)),
    );
    expect(reset.status).toBe(200);
    expect((await reset.json()).reminderTemplate).toBeNull();

    // 405 DELETE with the updated Allow header.
    const method = await settingsDelete();
    expect(method.status).toBe(405);
    expect(method.headers.get("allow")).toBe("GET, PATCH");
  });

  /* ---------------- consent recording on the patient profile ---------------- */

  it("records messaging consent with a decision timestamp and audit row", async () => {
    const path = `/api/admin/patients/${unknownPatientId}`;

    // 401 / 403 / 400.
    expect(
      (
        await patientPatch(
          request(path, { method: "PATCH", body: { messagingConsent: "GRANTED" } }),
          { params: Promise.resolve({ id: unknownPatientId }) },
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await patientPatch(
          request(
            path,
            { method: "PATCH", body: { messagingConsent: "GRANTED" } },
            authed(staffCookie),
          ),
          { params: Promise.resolve({ id: unknownPatientId }) },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await patientPatch(
          request(path, { method: "PATCH", body: { messagingConsent: "MAYBE" } }, authed(adminCookie)),
          { params: Promise.resolve({ id: unknownPatientId }) },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await patientPatch(
          request(path, { method: "PATCH", body: {} }, authed(adminCookie)),
          { params: Promise.resolve({ id: unknownPatientId }) },
        )
      ).status,
    ).toBe(400);

    // 200 GRANTED — the response is the shared list-item shape; the
    // consent value itself is asserted from the database right below.
    const granted = await patientPatch(
      request(path, { method: "PATCH", body: { messagingConsent: "GRANTED" } }, authed(adminCookie)),
      { params: Promise.resolve({ id: unknownPatientId }) },
    );
    expect(granted.status).toBe(200);
    const grantedBody = await granted.json();
    expect(grantedBody.patient.id).toBe(unknownPatientId);
    expect(grantedBody.patient.fullName).toBe("Uma Nair");

    const afterGrant = await prisma!.patient.findUnique({
      where: { id: unknownPatientId },
      select: { messagingConsent: true, messagingConsentAt: true },
    });
    expect(afterGrant?.messagingConsent).toBe("GRANTED");
    expect(afterGrant?.messagingConsentAt).not.toBeNull();
    const firstDecisionAt = afterGrant?.messagingConsentAt?.getTime();

    // Re-affirming the SAME value must not move the decision timestamp.
    await patientPatch(
      request(path, { method: "PATCH", body: { messagingConsent: "GRANTED" } }, authed(adminCookie)),
      { params: Promise.resolve({ id: unknownPatientId }) },
    );
    const reaffirmed = await prisma!.patient.findUnique({
      where: { id: unknownPatientId },
      select: { messagingConsentAt: true },
    });
    expect(reaffirmed?.messagingConsentAt?.getTime()).toBe(firstDecisionAt);

    // Audited as patient.update naming the field.
    const audit = await prisma!.auditLog.findFirst({
      where: { action: "patient.update", entityId: unknownPatientId },
      orderBy: { createdAt: "desc" },
    });
    expect((audit?.metadata as { fields?: string[] })?.fields).toContain("messagingConsent");
  });
});
