/**
 * /api/admin/patients/[id]/invoices — invoices for one patient
 * (Phase D).
 *
 * GET  → 200 { invoices[] } — newest issue date first, each with its
 *         line items and payment history (voided payments included and
 *         marked — the money trail is never hidden). 404 unknown patient
 *         · 401 · 403 · 503 no DB.
 * POST → 201 { invoice } — ADMIN only (requireRole). The TOTAL is
 *         computed server-side from the line items (a client-sent total
 *         does not exist in the schema) and the number TGD-YYYY-NNNN is
 *         allocated inside the same transaction as the insert + the
 *         `invoice.create` audit row. 400 validation · 404 · 401 · 403 ·
 *         409 number-allocation race (unique constraint).
 * DELETE → 405 (invoices are voided, never deleted).
 *
 * All responses are Cache-Control: no-store (patient PII + money).
 */

import { NextRequest, NextResponse } from "next/server";

import { handleRouteError, jsonCreated, jsonError, jsonOk } from "@/lib/server/api";
import {
  AdminError,
  createPatientInvoice,
  listPatientInvoices,
} from "@/lib/server/admin/invoices";
import { requireRole } from "@/lib/server/guard";
import { createInvoiceSchema, parseJsonBody, safeParseWith } from "@/lib/server/validation";

export const runtime = "nodejs";

type RouteContext = { params: Promise<{ id: string }> };

const NO_STORE = { headers: { "Cache-Control": "no-store" } };

export async function GET(request: NextRequest, context: RouteContext) {
  const guard = await requireRole(request, ["ADMIN"]);
  if (guard.response) return guard.response;

  const { id } = await context.params;
  try {
    const invoices = await listPatientInvoices(id);
    return jsonOk({ invoices }, NO_STORE);
  } catch (error) {
    if (error instanceof AdminError) {
      return jsonError(error.code, error.message, error.fields);
    }
    return handleRouteError(error, "admin/patients/[id]/invoices");
  }
}

export async function POST(request: NextRequest, context: RouteContext) {
  const guard = await requireRole(request, ["ADMIN"]);
  if (guard.response) return guard.response;

  const body = parseJsonBody(await request.text());
  if (body === undefined) return jsonError("VALIDATION_ERROR", "Invalid request body.");
  const parsed = safeParseWith(createInvoiceSchema, body);
  if (!parsed.ok) {
    return jsonError("VALIDATION_ERROR", "Please review the highlighted fields.", parsed.fields);
  }

  const { id } = await context.params;
  try {
    const invoice = await createPatientInvoice(id, parsed.data, guard.staff.id);
    return jsonCreated({ invoice }, NO_STORE);
  } catch (error) {
    if (error instanceof AdminError) {
      return jsonError(error.code, error.message, error.fields);
    }
    return handleRouteError(error, "admin/patients/[id]/invoices");
  }
}

export async function DELETE() {
  return NextResponse.json(
    { error: { code: "NOT_FOUND", message: "Invoices are voided, never deleted." } },
    { status: 405, headers: { Allow: "GET, POST", "Cache-Control": "no-store" } },
  );
}
