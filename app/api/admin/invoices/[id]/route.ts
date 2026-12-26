/**
 * /api/admin/invoices/[id] — one invoice: read, void, edit notes
 * (Phase D).
 *
 * GET   → 200 { invoice } — ADMIN only; line items + full payment history
 *         (voided rows included, marked). 404 · 401 · 403 · 503.
 * PATCH → 200 { invoice } — ADMIN only. `{ action: "void" }` and/or
 *         `{ notes }`. Void is refused (409) when the invoice has money
 *         recorded — correct the payments first — and is FINAL (no
 *         un-void in V1). Audited `invoice.update` naming the fields in
 *         the same transaction. 400 empty/invalid patch · 404 · 409.
 * DELETE → 405 (void, never delete).
 *
 * All responses are Cache-Control: no-store.
 */

import { NextRequest, NextResponse } from "next/server";

import { handleRouteError, jsonError, jsonOk } from "@/lib/server/api";
import { AdminError, getInvoice, updateInvoice } from "@/lib/server/admin/invoices";
import { requireRole } from "@/lib/server/guard";
import { parseJsonBody, safeParseWith, updateInvoiceSchema } from "@/lib/server/validation";

export const runtime = "nodejs";

type RouteContext = { params: Promise<{ id: string }> };

const NO_STORE = { headers: { "Cache-Control": "no-store" } };

export async function GET(request: NextRequest, context: RouteContext) {
  const guard = await requireRole(request, ["ADMIN"]);
  if (guard.response) return guard.response;

  const { id } = await context.params;
  try {
    const invoice = await getInvoice(id);
    return jsonOk({ invoice }, NO_STORE);
  } catch (error) {
    if (error instanceof AdminError) {
      return jsonError(error.code, error.message, error.fields);
    }
    return handleRouteError(error, "admin/invoices/[id]");
  }
}

export async function PATCH(request: NextRequest, context: RouteContext) {
  const guard = await requireRole(request, ["ADMIN"]);
  if (guard.response) return guard.response;

  const body = parseJsonBody(await request.text());
  if (body === undefined) return jsonError("VALIDATION_ERROR", "Invalid request body.");
  const parsed = safeParseWith(updateInvoiceSchema, body);
  if (!parsed.ok) {
    return jsonError("VALIDATION_ERROR", "Please review the highlighted fields.", parsed.fields);
  }

  const { id } = await context.params;
  try {
    const invoice = await updateInvoice(id, parsed.data, guard.staff.id);
    return jsonOk({ invoice }, NO_STORE);
  } catch (error) {
    if (error instanceof AdminError) {
      return jsonError(error.code, error.message, error.fields);
    }
    return handleRouteError(error, "admin/invoices/[id]");
  }
}

export async function DELETE() {
  return NextResponse.json(
    { error: { code: "NOT_FOUND", message: "Invoices are voided, never deleted." } },
    { status: 405, headers: { Allow: "GET, PATCH", "Cache-Control": "no-store" } },
  );
}
