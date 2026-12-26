/**
 * /api/cron/appointment-reminders — daily reminder window opener
 * (Phase E, Vercel Cron).
 *
 * Auth: identical to the storage-cleanup cron — `Authorization: Bearer
 * CRON_SECRET`, both sides SHA-256 hashed then compared with
 * `timingSafeEqual` (lib/server/cron.ts). Fail-closed: 503 when
 * CRON_SECRET is not configured (never runs unauthenticated); a wrong
 * secret answers 401.
 *
 * Behaviour: one idempotent pass of `runAppointmentReminders()` — arms
 * today's CONFIRMED appointments, skips (with reason) anyone without
 * recorded messaging consent, sends through the MOCK provider inside the
 * 08:30 clinic-time window, and honours the per-day unique key so a
 * retrying schedule never double-sends. Safe to invoke manually; the
 * summary counts (sent / failed / skipped / waiting / deduped /
 * cancelledStale) come back in the response for inspection.
 *
 * Schedule: `0 3 * * *` UTC = 08:30 Asia/Kolkata, registered through the
 * committed `vercel.json` `crons` entry (or `vercel crons add`) by an
 * authorized deploy — see docs/MANUAL_DEPLOYMENT_GUIDE.md §7.1. Until the
 * cron exists, the job can be exercised by calling this route directly
 * with the bearer secret.
 * Responses are Cache-Control: no-store.
 */

import { NextRequest, NextResponse } from "next/server";

import { handleRouteError, jsonError, jsonOk } from "@/lib/server/api";
import { AdminError } from "@/lib/server/admin/dashboard";
import { bearerMatches } from "@/lib/server/cron";
import { getCronSecret } from "@/lib/server/env";
import { runAppointmentReminders } from "@/lib/server/reminders/run";

export const runtime = "nodejs";

/** One pass over today's appointments — well under a minute. */
export const maxDuration = 60;

const NO_STORE = { headers: { "Cache-Control": "no-store" } };

export async function GET(request: NextRequest) {
  const secret = getCronSecret();
  if (!secret) {
    return jsonError(
      "SERVICE_UNAVAILABLE",
      "Scheduled reminders are not configured (CRON_SECRET missing).",
      undefined,
      NO_STORE,
    );
  }
  if (!bearerMatches(request.headers.get("authorization"), secret)) {
    return jsonError("UNAUTHORIZED", "Invalid cron credentials.", undefined, NO_STORE);
  }

  try {
    const run = await runAppointmentReminders();
    return jsonOk({ run }, NO_STORE);
  } catch (error) {
    if (error instanceof AdminError) {
      return jsonError(error.code, error.message, error.fields, NO_STORE);
    }
    return handleRouteError(error, "cron/appointment-reminders");
  }
}

export async function POST() {
  return NextResponse.json(
    { error: { code: "NOT_FOUND", message: "Use GET to run the reminder job." } },
    { status: 405, headers: { Allow: "GET", "Cache-Control": "no-store" } },
  );
}
