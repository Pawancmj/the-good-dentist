/**
 * /api/admin/patients/[id]/lab-work — lab work orders for one patient
 * (Phase C).
 *
 * GET  → 200 { labWorks[] } — orders newest sent first, each with its
 *         append-only status history. 404 unknown patient · 401 · 403 ·
 *         503 no DB.
 * POST → 201 { labWork } — ADMIN only (requireRole) — audited labwork.create
 *         in the same transaction as the insert (status starts PENDING with
 *         an initial history entry). 400 validation · 404 · 401 · 403.
 * DELETE → 405 (lab orders are never deleted through the panel).
 *
 * All responses are Cache-Control: no-store.
 */

import { NextRequest, NextResponse } from "next/server";

import { handleRouteError, jsonCreated, jsonError, jsonOk } from "@/lib/server/api";
import {
  AdminError,
  createPatientLabWork,
  listPatientLabWorks,
} from "@/lib/server/admin/lab-work";
import { requireRole } from "@/lib/server/guard";
import { createLabWorkSchema, parseJsonBody, safeParseWith } from "@/lib/server/validation";

export const runtime = "nodejs";

type RouteContext = { params: Promise<{ id: string }> };

const NO_STORE = { headers: { "Cache-Control": "no-store" } };

export async function GET(request: NextRequest, context: RouteContext) {
  const guard = await requireRole(request, ["ADMIN"]);
  if (guard.response) return guard.response;

  const { id } = await context.params;
  try {
    const labWorks = await listPatientLabWorks(id);
    return jsonOk({ labWorks }, NO_STORE);
  } catch (error) {
    if (error instanceof AdminError) {
      return jsonError(error.code, error.message, error.fields);
    }
    return handleRouteError(error, "admin/patients/[id]/lab-work");
  }
}

export async function POST(request: NextRequest, context: RouteContext) {
  const guard = await requireRole(request, ["ADMIN"]);
  if (guard.response) return guard.response;

  const body = parseJsonBody(await request.text());
  if (body === undefined) return jsonError("VALIDATION_ERROR", "Invalid request body.");
  const parsed = safeParseWith(createLabWorkSchema, body);
  if (!parsed.ok) {
    return jsonError("VALIDATION_ERROR", "Please review the highlighted fields.", parsed.fields);
  }

  const { id } = await context.params;
  try {
    const labWork = await createPatientLabWork(id, parsed.data, guard.staff.id);
    return jsonCreated({ labWork }, NO_STORE);
  } catch (error) {
    if (error instanceof AdminError) {
      return jsonError(error.code, error.message, error.fields);
    }
    return handleRouteError(error, "admin/patients/[id]/lab-work");
  }
}

export async function DELETE() {
  return NextResponse.json(
    { error: { code: "NOT_FOUND", message: "Lab work orders are never deleted." } },
    { status: 405, headers: { Allow: "GET, POST", "Cache-Control": "no-store" } },
  );
}
