/**
 * /api/admin/invoices/[id]/generate — finalise a draft (Module 3).
 *
 * POST → 200 { invoice } — ADMIN only — the wizard payload is
 *        re-validated and EVERY total recomputed at this moment; items
 *        are replaced atomically, lab claims re-checked against other
 *        invoices (409 on duplicate billing) and the status flips
 *        DRAFT → UNPAID with an invoice.generate audit row in the same
 *        transaction. 400 validation · 404 · 409 (not a draft / patient
 *        mismatch / sample already invoiced) · 401 · 403.
 *
 * All responses are Cache-Control: no-store.
 */

import { NextRequest } from "next/server";

import { handleRouteError, jsonError, jsonOk } from "@/lib/server/api";
import { AdminError, generateInvoice } from "@/lib/server/admin/invoices";
import { requireRole } from "@/lib/server/guard";
import { invoiceWizardSchema, parseJsonBody, safeParseWith } from "@/lib/server/validation";

export const runtime = "nodejs";

type RouteContext = { params: Promise<{ id: string }> };

const NO_STORE = { headers: { "Cache-Control": "no-store" } };

export async function POST(request: NextRequest, context: RouteContext) {
  const guard = await requireRole(request, ["ADMIN"]);
  if (guard.response) return guard.response;

  const body = parseJsonBody(await request.text());
  if (body === undefined) return jsonError("VALIDATION_ERROR", "Invalid request body.");
  const parsed = safeParseWith(invoiceWizardSchema, body);
  if (!parsed.ok) {
    return jsonError("VALIDATION_ERROR", "Please review the highlighted fields.", parsed.fields);
  }

  const { id } = await context.params;
  try {
    const invoice = await generateInvoice(id, parsed.data, guard.staff.id);
    return jsonOk({ invoice }, NO_STORE);
  } catch (error) {
    if (error instanceof AdminError) {
      return jsonError(error.code, error.message, error.fields);
    }
    return handleRouteError(error, "admin/invoices/[id]/generate");
  }
}
