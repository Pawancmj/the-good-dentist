/**
 * /api/admin/invoices — invoice history + draft creation (Modules 2–3, 6).
 *
 * GET  → 200 { invoices, pagination } — server-side search (invoice
 *        number OR patient name), filters (status incl. DRAFT / doctor /
 *        invoice-date range), sort and pagination. DRAFT rows appear
 *        here (they are excluded from reports only). 400 · 401 · 403 ·
 *        503 no DB.
 * POST → 201 { invoice } — ADMIN only — Save as draft: the wizard
 *        payload is re-validated and EVERY total recomputed server-side
 *        (subtotal / discount / previous outstanding / grand total), the
 *        TGD-YYYY-NNNN number is reserved, lab samples are claimed
 *        (one invoice per sample — 409 on duplicates) and the create is
 *        audited (invoice.draft) in the same transaction.
 * DELETE → 405 (invoices are voided through /api/admin/invoices/[id]).
 *
 * All responses are Cache-Control: no-store.
 */

import { NextRequest, NextResponse } from "next/server";

import { handleRouteError, jsonCreated, jsonError, jsonOk } from "@/lib/server/api";
import {
  AdminError,
  createDraftInvoice,
  listInvoiceHistory,
} from "@/lib/server/admin/invoices";
import { requireRole } from "@/lib/server/guard";
import {
  adminInvoiceHistoryQuerySchema,
  invoiceWizardSchema,
  parseJsonBody,
  safeParseWith,
} from "@/lib/server/validation";

export const runtime = "nodejs";

const NO_STORE = { headers: { "Cache-Control": "no-store" } };

export async function GET(request: NextRequest) {
  const guard = await requireRole(request, ["ADMIN"]);
  if (guard.response) return guard.response;

  const query = Object.fromEntries(request.nextUrl.searchParams.entries());
  const parsed = safeParseWith(adminInvoiceHistoryQuerySchema, query);
  if (!parsed.ok) {
    return jsonError("VALIDATION_ERROR", "Please review the highlighted fields.", parsed.fields);
  }

  try {
    const page = await listInvoiceHistory(parsed.data);
    if (!page) {
      return jsonError(
        "SERVICE_UNAVAILABLE",
        "Invoices are temporarily unavailable — the database is not configured.",
      );
    }
    return jsonOk(page, NO_STORE);
  } catch (error) {
    if (error instanceof AdminError) {
      return jsonError(error.code, error.message, error.fields);
    }
    return handleRouteError(error, "admin/invoices");
  }
}

export async function POST(request: NextRequest) {
  const guard = await requireRole(request, ["ADMIN"]);
  if (guard.response) return guard.response;

  const body = parseJsonBody(await request.text());
  if (body === undefined) return jsonError("VALIDATION_ERROR", "Invalid request body.");
  const parsed = safeParseWith(invoiceWizardSchema, body);
  if (!parsed.ok) {
    return jsonError("VALIDATION_ERROR", "Please review the highlighted fields.", parsed.fields);
  }

  try {
    const invoice = await createDraftInvoice(parsed.data, guard.staff.id);
    return jsonCreated({ invoice }, NO_STORE);
  } catch (error) {
    if (error instanceof AdminError) {
      return jsonError(error.code, error.message, error.fields);
    }
    return handleRouteError(error, "admin/invoices");
  }
}

export async function DELETE() {
  return NextResponse.json(
    { error: { code: "NOT_FOUND", message: "Invoices are voided through /api/admin/invoices/[id]." } },
    { status: 405, headers: { Allow: "GET, POST", "Cache-Control": "no-store" } },
  );
}
