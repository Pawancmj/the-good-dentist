/**
 * /api/admin/lab/payments — laboratory expenses (Module 1).
 *
 * GET  → 200 { payments, totalPaise, pagination } — newest first, with
 *        filters (lab / method / date range) and a filtered-set total.
 *        400 invalid query · 401 · 403 · 503 no DB.
 * POST → 201 { payment } — ADMIN only — immutable once created (there is
 *        deliberately no PATCH/DELETE); exact duplicates (same lab, date,
 *        amount, method, reference) are rejected with 409 and every
 *        create is audited in the same transaction. Completely separate
 *        from patient invoice payments.
 * DELETE → 405 (expense rows are immutable).
 *
 * All responses are Cache-Control: no-store.
 */

import { NextRequest, NextResponse } from "next/server";

import { handleRouteError, jsonCreated, jsonError, jsonOk } from "@/lib/server/api";
import {
  AdminError,
  createLaboratoryPayment,
  listLaboratoryPayments,
} from "@/lib/server/admin/laboratory-payments";
import { requireRole } from "@/lib/server/guard";
import {
  adminLabPaymentsQuerySchema,
  createLaboratoryPaymentSchema,
  parseJsonBody,
  safeParseWith,
} from "@/lib/server/validation";

export const runtime = "nodejs";

const NO_STORE = { headers: { "Cache-Control": "no-store" } };

export async function GET(request: NextRequest) {
  const guard = await requireRole(request, ["ADMIN"]);
  if (guard.response) return guard.response;

  const query = Object.fromEntries(request.nextUrl.searchParams.entries());
  const parsed = safeParseWith(adminLabPaymentsQuerySchema, query);
  if (!parsed.ok) {
    return jsonError("VALIDATION_ERROR", "Please review the highlighted fields.", parsed.fields);
  }

  try {
    const page = await listLaboratoryPayments(parsed.data);
    if (!page) {
      return jsonError(
        "SERVICE_UNAVAILABLE",
        "Laboratory payments are temporarily unavailable — the database is not configured.",
      );
    }
    return jsonOk(page, NO_STORE);
  } catch (error) {
    if (error instanceof AdminError) {
      return jsonError(error.code, error.message, error.fields);
    }
    return handleRouteError(error, "admin/lab/payments");
  }
}

export async function POST(request: NextRequest) {
  const guard = await requireRole(request, ["ADMIN"]);
  if (guard.response) return guard.response;

  const body = parseJsonBody(await request.text());
  if (body === undefined) return jsonError("VALIDATION_ERROR", "Invalid request body.");
  const parsed = safeParseWith(createLaboratoryPaymentSchema, body);
  if (!parsed.ok) {
    return jsonError("VALIDATION_ERROR", "Please review the highlighted fields.", parsed.fields);
  }

  try {
    const payment = await createLaboratoryPayment(parsed.data, guard.staff.id);
    return jsonCreated({ payment }, NO_STORE);
  } catch (error) {
    if (error instanceof AdminError) {
      return jsonError(error.code, error.message, error.fields);
    }
    return handleRouteError(error, "admin/lab/payments");
  }
}

export async function DELETE() {
  return NextResponse.json(
    { error: { code: "NOT_FOUND", message: "Laboratory payments are immutable." } },
    { status: 405, headers: { Allow: "GET, POST", "Cache-Control": "no-store" } },
  );
}
