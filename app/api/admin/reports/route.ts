/**
 * /api/admin/reports — clinic report over a date range (Phase D).
 *
 * GET → 200 { report: { timezone, from, to, billing{}, lab{} } } — ADMIN
 *        only (money + lab figures; the dashboard hides the card for
 *        STAFF and the API re-checks here). Query is `?from=YYYY-MM-DD&
 *        to=YYYY-MM-DD`, both optional: a missing `to` resolves to the
 *        clinic's today, a missing `from` to 30 days earlier.
 *        400 invalid dates / from > to · 401 · 403 (STAFF) · 503 no DB.
 * POST/DELETE → 405.
 *
 * Read-only — no writes, no audit rows (reads are not audited anywhere
 * in this codebase). All responses are Cache-Control: no-store.
 */

import { NextRequest, NextResponse } from "next/server";

import { handleRouteError, jsonError, jsonOk } from "@/lib/server/api";
import { AdminError, getClinicReport } from "@/lib/server/admin/reports";
import { requireRole } from "@/lib/server/guard";
import { reportsQuerySchema, safeParseWith } from "@/lib/server/validation";

export const runtime = "nodejs";

const NO_STORE = { headers: { "Cache-Control": "no-store" } };

export async function GET(request: NextRequest) {
  const guard = await requireRole(request, ["ADMIN"]);
  if (guard.response) return guard.response;

  const params = request.nextUrl.searchParams;
  const raw: { from?: string; to?: string } = {};
  const from = params.get("from");
  const to = params.get("to");
  if (from) raw.from = from;
  if (to) raw.to = to;

  const parsed = safeParseWith(reportsQuerySchema, raw);
  if (!parsed.ok) {
    return jsonError("VALIDATION_ERROR", "Please review the highlighted fields.", parsed.fields);
  }

  try {
    const report = await getClinicReport(parsed.data);
    return jsonOk({ report }, NO_STORE);
  } catch (error) {
    if (error instanceof AdminError) {
      return jsonError(error.code, error.message, error.fields);
    }
    return handleRouteError(error, "admin/reports");
  }
}

export async function POST() {
  return NextResponse.json(
    { error: { code: "NOT_FOUND", message: "Reports are read-only." } },
    { status: 405, headers: { Allow: "GET", "Cache-Control": "no-store" } },
  );
}

export async function DELETE() {
  return NextResponse.json(
    { error: { code: "NOT_FOUND", message: "Reports are read-only." } },
    { status: 405, headers: { Allow: "GET", "Cache-Control": "no-store" } },
  );
}
