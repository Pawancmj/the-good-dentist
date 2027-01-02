/**
 * /api/admin/invoices/[id]/draft — save changes to an existing draft
 * (Module 3). POST only.
 *
 * POST → 200 { invoice } — ADMIN only — re-validates the wizard payload,
 *        recomputes EVERY total server-side and replaces the items
 *        atomically; the invoice stays DRAFT (its reserved number is
 *        untouched) with an invoice.draft.update audit row in the same
 *        transaction. 400 validation · 404 · 409 (not a draft / patient
 *        mismatch / sample claimed elsewhere) · 401 · 403.
 *
 * All responses are Cache-Control: no-store.
 */

import { NextRequest } from "next/server";

import { handleRouteError, jsonError, jsonOk } from "@/lib/server/api";
import { AdminError, updateDraftInvoice } from "@/lib/server/admin/invoices";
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
    const invoice = await updateDraftInvoice(id, parsed.data, guard.staff.id);
    return jsonOk({ invoice }, NO_STORE);
  } catch (error) {
    if (error instanceof AdminError) {
      return jsonError(error.code, error.message, error.fields);
    }
    return handleRouteError(error, "admin/invoices/[id]/draft");
  }
}
