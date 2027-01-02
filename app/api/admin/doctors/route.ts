/**
 * /api/admin/doctors — active clinicians for the invoice wizard's
 * treating-doctor step (Modules 2–3). Read-only, no patient data.
 *
 * GET → 200 { doctors: [{ id, name, qualifications }] } — active only,
 *       display order. 401 · 403 · 503 no DB.
 * POST → 405.
 *
 * All responses are Cache-Control: no-store.
 */

import { NextRequest, NextResponse } from "next/server";

import { handleRouteError, jsonOk } from "@/lib/server/api";
import { listInvoiceDoctors } from "@/lib/server/admin/invoices";
import { requireRole } from "@/lib/server/guard";

export const runtime = "nodejs";

const NO_STORE = { headers: { "Cache-Control": "no-store" } };

export async function GET(request: NextRequest) {
  const guard = await requireRole(request, ["ADMIN"]);
  if (guard.response) return guard.response;

  try {
    const doctors = await listInvoiceDoctors();
    return jsonOk({ doctors }, NO_STORE);
  } catch (error) {
    return handleRouteError(error, "admin/doctors");
  }
}

export async function POST() {
  return NextResponse.json(
    { error: { code: "NOT_FOUND", message: "Use GET to list doctors." } },
    { status: 405, headers: { Allow: "GET", "Cache-Control": "no-store" } },
  );
}
