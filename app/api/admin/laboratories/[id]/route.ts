/**
 * /api/admin/laboratories/[id] — one laboratory (Module 1).
 *
 * PATCH  → 200 { laboratory } — ADMIN only — rename / contact /
 *          activate / deactivate, audited in the same transaction.
 *          Duplicate names → 409. 400 · 404 · 401 · 403.
 * DELETE → 200 { ok: true } — ADMIN only — ONLY when nothing references
 *          the lab; samples or payment history → 409 with "deactivate
 *          instead" guidance (the FK Restrict is the hard backstop).
 *          Audited laboratory.delete.
 * GET    → 405 (the registry list is GET /api/admin/laboratories).
 *
 * All responses are Cache-Control: no-store.
 */

import { NextRequest, NextResponse } from "next/server";

import { handleRouteError, jsonError, jsonOk } from "@/lib/server/api";
import {
  AdminError,
  deleteLaboratory,
  updateLaboratory,
} from "@/lib/server/admin/laboratories";
import { requireRole } from "@/lib/server/guard";
import { parseJsonBody, safeParseWith, updateLaboratorySchema } from "@/lib/server/validation";

export const runtime = "nodejs";

type RouteContext = { params: Promise<{ id: string }> };

const NO_STORE = { headers: { "Cache-Control": "no-store" } };

export async function GET() {
  return NextResponse.json(
    { error: { code: "NOT_FOUND", message: "Use GET /api/admin/laboratories for the registry." } },
    { status: 405, headers: { Allow: "PATCH, DELETE", "Cache-Control": "no-store" } },
  );
}

export async function PATCH(request: NextRequest, context: RouteContext) {
  const guard = await requireRole(request, ["ADMIN"]);
  if (guard.response) return guard.response;

  const body = parseJsonBody(await request.text());
  if (body === undefined) return jsonError("VALIDATION_ERROR", "Invalid request body.");
  const parsed = safeParseWith(updateLaboratorySchema, body);
  if (!parsed.ok) {
    return jsonError("VALIDATION_ERROR", "Please review the highlighted fields.", parsed.fields);
  }

  const { id } = await context.params;
  try {
    const laboratory = await updateLaboratory(id, parsed.data, guard.staff.id);
    return jsonOk({ laboratory }, NO_STORE);
  } catch (error) {
    if (error instanceof AdminError) {
      return jsonError(error.code, error.message, error.fields);
    }
    return handleRouteError(error, "admin/laboratories/[id]");
  }
}

export async function DELETE(request: NextRequest, context: RouteContext) {
  const guard = await requireRole(request, ["ADMIN"]);
  if (guard.response) return guard.response;

  const { id } = await context.params;
  try {
    await deleteLaboratory(id, guard.staff.id);
    return jsonOk({ ok: true }, NO_STORE);
  } catch (error) {
    if (error instanceof AdminError) {
      return jsonError(error.code, error.message, error.fields);
    }
    return handleRouteError(error, "admin/laboratories/[id]");
  }
}
