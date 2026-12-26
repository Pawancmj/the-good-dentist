/**
 * /api/admin/lab-work/[id] — edit one lab work order (Phase C).
 *
 * PATCH → 200 { labWork } — ADMIN only (requireRole). Field edits and/or a
 *          status advance; a status change APPENDS a history row (never a
 *          rewrite) and is audited `labwork.update` in the same transaction
 *          as the change. Sending only an unchanged status is a no-op that
 *          returns the current row (no audit spam). 400 validation / empty
 *          patch · 404 · 401 · 403 · 503.
 * GET/DELETE → 405.
 *
 * All responses are Cache-Control: no-store.
 */

import { NextRequest, NextResponse } from "next/server";

import { handleRouteError, jsonError, jsonOk } from "@/lib/server/api";
import { AdminError, updateLabWork } from "@/lib/server/admin/lab-work";
import { requireRole } from "@/lib/server/guard";
import { parseJsonBody, safeParseWith, updateLabWorkSchema } from "@/lib/server/validation";

export const runtime = "nodejs";

type RouteContext = { params: Promise<{ id: string }> };

const NO_STORE = { headers: { "Cache-Control": "no-store" } };

export async function PATCH(request: NextRequest, context: RouteContext) {
  const guard = await requireRole(request, ["ADMIN"]);
  if (guard.response) return guard.response;

  const body = parseJsonBody(await request.text());
  if (body === undefined) return jsonError("VALIDATION_ERROR", "Invalid request body.");
  const parsed = safeParseWith(updateLabWorkSchema, body);
  if (!parsed.ok) {
    return jsonError("VALIDATION_ERROR", "Please review the highlighted fields.", parsed.fields);
  }

  const { id } = await context.params;
  try {
    const labWork = await updateLabWork(id, parsed.data, guard.staff.id);
    return jsonOk({ labWork }, NO_STORE);
  } catch (error) {
    if (error instanceof AdminError) {
      return jsonError(error.code, error.message, error.fields);
    }
    return handleRouteError(error, "admin/lab-work/[id]");
  }
}

export async function GET() {
  return NextResponse.json(
    { error: { code: "NOT_FOUND", message: "Lab work orders are edited through PATCH." } },
    { status: 405, headers: { Allow: "PATCH", "Cache-Control": "no-store" } },
  );
}

export async function DELETE() {
  return NextResponse.json(
    { error: { code: "NOT_FOUND", message: "Lab work orders are never deleted." } },
    { status: 405, headers: { Allow: "PATCH", "Cache-Control": "no-store" } },
  );
}
