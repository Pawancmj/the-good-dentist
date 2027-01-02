/**
 * /api/admin/laboratories — laboratory registry (Module 1).
 *
 * GET  → 200 { laboratories[] } — active labs first, then alphabetical,
 *         each with its sample count. 401 · 403 · 503 no DB.
 * POST → 201 { laboratory } — ADMIN only — case-insensitive duplicate
 *         names are rejected (409) and the create is audited in the same
 *         transaction. 400 validation · 401 · 403.
 * DELETE → 405 (labs are edited/deleted through the [id] route).
 *
 * All responses are Cache-Control: no-store.
 */

import { NextRequest, NextResponse } from "next/server";

import { handleRouteError, jsonCreated, jsonError, jsonOk } from "@/lib/server/api";
import {
  AdminError,
  createLaboratory,
  listLaboratories,
} from "@/lib/server/admin/laboratories";
import { requireRole } from "@/lib/server/guard";
import { createLaboratorySchema, parseJsonBody, safeParseWith } from "@/lib/server/validation";

export const runtime = "nodejs";

const NO_STORE = { headers: { "Cache-Control": "no-store" } };

export async function GET(request: NextRequest) {
  const guard = await requireRole(request, ["ADMIN"]);
  if (guard.response) return guard.response;

  try {
    const laboratories = await listLaboratories();
    return jsonOk({ laboratories }, NO_STORE);
  } catch (error) {
    if (error instanceof AdminError) {
      return jsonError(error.code, error.message, error.fields);
    }
    return handleRouteError(error, "admin/laboratories");
  }
}

export async function POST(request: NextRequest) {
  const guard = await requireRole(request, ["ADMIN"]);
  if (guard.response) return guard.response;

  const body = parseJsonBody(await request.text());
  if (body === undefined) return jsonError("VALIDATION_ERROR", "Invalid request body.");
  const parsed = safeParseWith(createLaboratorySchema, body);
  if (!parsed.ok) {
    return jsonError("VALIDATION_ERROR", "Please review the highlighted fields.", parsed.fields);
  }

  try {
    const laboratory = await createLaboratory(parsed.data, guard.staff.id);
    return jsonCreated({ laboratory }, NO_STORE);
  } catch (error) {
    if (error instanceof AdminError) {
      return jsonError(error.code, error.message, error.fields);
    }
    return handleRouteError(error, "admin/laboratories");
  }
}

export async function DELETE() {
  return NextResponse.json(
    { error: { code: "NOT_FOUND", message: "Laboratories are edited through /api/admin/laboratories/[id]." } },
    { status: 405, headers: { Allow: "GET, POST", "Cache-Control": "no-store" } },
  );
}
