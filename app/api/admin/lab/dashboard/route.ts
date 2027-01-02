/**
 * /api/admin/lab/dashboard — laboratory dashboard aggregates (Module 1).
 *
 * GET → 200 { dashboard } — total/pending/received samples, total clinic
 *       expenses, unpaid-to-labs cost and a per-lab breakdown — all
 *       computed from real DB rows (nothing mocked). 401 · 403 · 503.
 *
 * All responses are Cache-Control: no-store.
 */

import { NextRequest } from "next/server";

import { handleRouteError, jsonError, jsonOk } from "@/lib/server/api";
import { AdminError, getLabDashboard } from "@/lib/server/admin/lab-dashboard";
import { requireRole } from "@/lib/server/guard";

export const runtime = "nodejs";

const NO_STORE = { headers: { "Cache-Control": "no-store" } };

export async function GET(request: NextRequest) {
  const guard = await requireRole(request, ["ADMIN"]);
  if (guard.response) return guard.response;

  try {
    const dashboard = await getLabDashboard();
    return jsonOk({ dashboard }, NO_STORE);
  } catch (error) {
    if (error instanceof AdminError) {
      return jsonError(error.code, error.message, error.fields);
    }
    return handleRouteError(error, "admin/lab/dashboard");
  }
}
