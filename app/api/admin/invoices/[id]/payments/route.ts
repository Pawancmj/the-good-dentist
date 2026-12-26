/**
 * /api/admin/invoices/[id]/payments — record a payment (Phase D).
 *
 * POST → 200 { payment, paidPaise, status } — ADMIN only (requireRole).
 *         Amount/date/method are validated by zod; the invoice row is
 *         then locked FOR UPDATE and the balance re-checked SERVER-side
 *         (projected paid ≤ total, VOID invoices refuse payments), so a
 *         racing double-payment can never overdraw an invoice. The
 *         derived `paidPaise` + `status` are rewritten in the SAME
 *         transaction as the insert + `payment.create` audit row.
 *         `correctsId` records a CORRECTION: the original row is marked
 *         voided (never edited) and the new row references it.
 *         400 validation · 404 unknown invoice · 401 · 403 (STAFF) ·
 *         409 overpayment / void invoice / bad correction target · 503.
 * GET/DELETE → 405 (payments are immutable — read them through the
 *         invoice detail; corrections are how an error is fixed).
 *
 * All responses are Cache-Control: no-store (money).
 */

import { NextRequest, NextResponse } from "next/server";

import { handleRouteError, jsonError, jsonOk } from "@/lib/server/api";
import { AdminError, recordPayment } from "@/lib/server/admin/invoices";
import { requireRole } from "@/lib/server/guard";
import { parseJsonBody, recordPaymentSchema, safeParseWith } from "@/lib/server/validation";

export const runtime = "nodejs";

type RouteContext = { params: Promise<{ id: string }> };

const NO_STORE = { headers: { "Cache-Control": "no-store" } };

export async function POST(request: NextRequest, context: RouteContext) {
  const guard = await requireRole(request, ["ADMIN"]);
  if (guard.response) return guard.response;

  const body = parseJsonBody(await request.text());
  if (body === undefined) return jsonError("VALIDATION_ERROR", "Invalid request body.");
  const parsed = safeParseWith(recordPaymentSchema, body);
  if (!parsed.ok) {
    return jsonError("VALIDATION_ERROR", "Please review the highlighted fields.", parsed.fields);
  }

  const { id } = await context.params;
  try {
    const result = await recordPayment(id, parsed.data, guard.staff.id);
    return jsonOk(result, NO_STORE);
  } catch (error) {
    if (error instanceof AdminError) {
      return jsonError(error.code, error.message, error.fields);
    }
    return handleRouteError(error, "admin/invoices/[id]/payments");
  }
}

export async function GET() {
  return NextResponse.json(
    {
      error: {
        code: "NOT_FOUND",
        message: "Payments are read through the invoice detail route.",
      },
    },
    { status: 405, headers: { Allow: "POST", "Cache-Control": "no-store" } },
  );
}

export async function DELETE() {
  return NextResponse.json(
    {
      error: {
        code: "NOT_FOUND",
        message: "Payments are immutable — record a correction instead.",
      },
    },
    { status: 405, headers: { Allow: "POST", "Cache-Control": "no-store" } },
  );
}
