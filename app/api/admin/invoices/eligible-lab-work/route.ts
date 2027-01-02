/**
 * /api/admin/invoices/eligible-lab-work — wizard step 3 (Module 4).
 *
 * GET ?patientId=…[&invoiceId=…] → 200 { eligible, invoiced } — samples
 *        for the patient split into billable vs already invoiced by
 *        ANOTHER invoice (the duplicate-billing guard's read side).
 *        Passing `invoiceId` (the draft being edited) makes that
 *        invoice's own claims count as eligible with their saved
 *        quantity/price, so the wizard restores the selection.
 *        400 invalid query · 404 unknown patient · 401 · 403 · 503.
 *
 * All responses are Cache-Control: no-store.
 */

import { NextRequest } from "next/server";

import { handleRouteError, jsonError, jsonOk } from "@/lib/server/api";
import { AdminError, getEligibleLabWork } from "@/lib/server/admin/invoices";
import { requireRole } from "@/lib/server/guard";
import { eligibleLabWorkQuerySchema, safeParseWith } from "@/lib/server/validation";

export const runtime = "nodejs";

const NO_STORE = { headers: { "Cache-Control": "no-store" } };

export async function GET(request: NextRequest) {
  const guard = await requireRole(request, ["ADMIN"]);
  if (guard.response) return guard.response;

  const query = Object.fromEntries(request.nextUrl.searchParams.entries());
  const parsed = safeParseWith(eligibleLabWorkQuerySchema, query);
  if (!parsed.ok) {
    return jsonError("VALIDATION_ERROR", "Please review the highlighted fields.", parsed.fields);
  }

  try {
    const result = await getEligibleLabWork(parsed.data);
    return jsonOk(result, NO_STORE);
  } catch (error) {
    if (error instanceof AdminError) {
      return jsonError(error.code, error.message, error.fields);
    }
    return handleRouteError(error, "admin/invoices/eligible-lab-work");
  }
}
