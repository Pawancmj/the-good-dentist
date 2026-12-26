/**
 * /api/admin/settings — clinic configuration.
 *
 * GET  → 200 { settings } (STAFF + ADMIN): the SIGNED-IN staff member's
 *         own profile plus the database-owned schedule rules the booking
 *         engine enforces (hours, slot interval, booking policy) and the
 *         current reminder template. Schedule values are read-only here —
 *         editing them is a separately-approved future feature.
 * PATCH → 200 { reminderTemplate } (ADMIN only, Phase E): saves the
 *         editable appointment-reminder template. `null` or `""` reverts
 *         to the built-in default. Zod rejects unknown placeholders and
 *         templates missing `{patientName}`/`{date}`/`{time}`; the write +
 *         `settings.update` audit row happen in one transaction.
 *         400 validation · 401 · 403 (STAFF) · 405 · 503.
 * POST/DELETE → 405.
 *
 * Responses: Cache-Control: no-store.
 */

import { NextRequest, NextResponse } from "next/server";

import { handleRouteError, jsonError, jsonOk } from "@/lib/server/api";
import { getAdminSettings, updateReminderTemplate } from "@/lib/server/admin/settings";
import { AdminError } from "@/lib/server/admin/dashboard";
import { requireRole, requireStaff } from "@/lib/server/guard";
import { parseJsonBody, safeParseWith, updateReminderTemplateSchema } from "@/lib/server/validation";

export const runtime = "nodejs";

const NO_STORE = { headers: { "Cache-Control": "no-store" } };

export async function GET(request: NextRequest) {
  const guard = await requireStaff(request);
  if (guard.response) return guard.response;

  try {
    const settings = await getAdminSettings(guard.staff);
    if (!settings) {
      return jsonError(
        "SERVICE_UNAVAILABLE",
        "Settings are temporarily unavailable — the database is not configured.",
        undefined,
        NO_STORE,
      );
    }
    return jsonOk({ settings }, NO_STORE);
  } catch (error) {
    if (error instanceof AdminError) {
      return jsonError(error.code, error.message, error.fields, NO_STORE);
    }
    return handleRouteError(error, "admin/settings");
  }
}

export async function PATCH(request: NextRequest) {
  const guard = await requireRole(request, ["ADMIN"]);
  if (guard.response) return guard.response;

  const body = parseJsonBody(await request.text());
  if (body === undefined) return jsonError("VALIDATION_ERROR", "Invalid request body.", undefined, NO_STORE);
  const parsed = safeParseWith(updateReminderTemplateSchema, body);
  if (!parsed.ok) {
    return jsonError("VALIDATION_ERROR", "Please review the highlighted fields.", parsed.fields, NO_STORE);
  }

  try {
    const reminderTemplate = await updateReminderTemplate(
      parsed.data.reminderTemplate,
      guard.staff.id,
    );
    return jsonOk({ reminderTemplate }, NO_STORE);
  } catch (error) {
    if (error instanceof AdminError) {
      return jsonError(error.code, error.message, error.fields, NO_STORE);
    }
    return handleRouteError(error, "admin/settings");
  }
}

export async function POST() {
  return NextResponse.json(
    { error: { code: "NOT_FOUND", message: "Use GET to read settings, PATCH to update the reminder template." } },
    { status: 405, headers: { Allow: "GET, PATCH", "Cache-Control": "no-store" } },
  );
}

export async function DELETE() {
  return NextResponse.json(
    { error: { code: "NOT_FOUND", message: "Use GET to read settings, PATCH to update the reminder template." } },
    { status: 405, headers: { Allow: "GET, PATCH", "Cache-Control": "no-store" } },
  );
}
