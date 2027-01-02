/**
 * /api/admin/invoices/[id]/share — WhatsApp click-to-chat link (Module 5).
 *
 * POST → 200 { url, waUrl, message, expiresAt } — ADMIN only — mints a
 *        signed, expiring invoice link (HMAC over SESSION_SECRET) and
 *        returns a wa.me click-to-chat URL with a pre-filled message.
 *        Consent is enforced SERVER-SIDE (fail closed: DENIED or UNKNOWN
 *        → 409) and every attempt — allowed or denied — is audited.
 *        The response NEVER claims the message was delivered: WhatsApp
 *        opens with the text pre-filled, sending is the staff member's
 *        action. 404 · 409 (draft / void / consent / no phone) · 401 ·
 *        403 · 503 (SESSION_SECRET missing).
 *
 * All responses are Cache-Control: no-store.
 */

import { NextRequest } from "next/server";

import { handleRouteError, jsonError, jsonOk } from "@/lib/server/api";
import { AdminError, shareInvoice } from "@/lib/server/admin/invoices";
import { requireRole } from "@/lib/server/guard";

export const runtime = "nodejs";

type RouteContext = { params: Promise<{ id: string }> };

const NO_STORE = { headers: { "Cache-Control": "no-store" } };

export async function POST(request: NextRequest, context: RouteContext) {
  const guard = await requireRole(request, ["ADMIN"]);
  if (guard.response) return guard.response;

  const { id } = await context.params;
  try {
    const share = await shareInvoice(id, guard.staff.id);
    return jsonOk(share, NO_STORE);
  } catch (error) {
    if (error instanceof AdminError) {
      return jsonError(error.code, error.message, error.fields);
    }
    return handleRouteError(error, "admin/invoices/[id]/share");
  }
}
