/**
 * /invoice/[token]/pdf — patient-facing invoice PDF behind the signed,
 * expiring share link (Modules 4 + 5).
 *
 * GET → 200 application/pdf — token verified server-side (HMAC over
 *       SESSION_SECRET + expiry, constant-time compare). No session and
 *       no token in any log line. 404 unknown/invalid/expired token ·
 *       404 unknown invoice · 503 not configured.
 *
 * All responses are Cache-Control: no-store (the link itself carries
 * the expiry; a shared cache must never pin the bytes).
 */

import { NextRequest } from "next/server";

import { jsonError } from "@/lib/server/api";
import { renderInvoicePdf } from "@/lib/server/admin/invoice-pdf";
import { getInvoice } from "@/lib/server/admin/invoices";
import { getPrisma } from "@/lib/server/db";
import { getSessionSecret } from "@/lib/server/env";
import { verifyInvoiceShareToken } from "@/lib/server/invoice-share";

export const runtime = "nodejs";

type RouteContext = { params: Promise<{ token: string }> };

export async function GET(request: NextRequest, context: RouteContext) {
  const { token } = await context.params;

  const secret = getSessionSecret();
  if (!secret) {
    return jsonError("SERVICE_UNAVAILABLE", "Invoice links are not configured.");
  }
  const verification = verifyInvoiceShareToken(token, secret, Math.floor(Date.now() / 1000));
  if (!verification.ok) {
    return jsonError("NOT_FOUND", "This invoice link is invalid or has expired.");
  }

  try {
    const invoice = await getInvoice(verification.invoiceId);
    const prisma = getPrisma();
    if (!prisma) {
      return jsonError("SERVICE_UNAVAILABLE", "Invoices are temporarily unavailable.");
    }
    const config = await prisma.clinicConfig.findUnique({
      where: { id: "singleton" },
      select: {
        clinicName: true,
        address: true,
        phone: true,
        email: true,
        whatsappNumber: true,
      },
    });
    if (!config) {
      return jsonError("SERVICE_UNAVAILABLE", "Clinic configuration is missing.");
    }

    const pdf = await renderInvoicePdf({ invoice, clinic: config });
    const filename = `${invoice.invoiceNumber || "invoice"}.pdf`;
    return new Response(new Uint8Array(pdf), {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `inline; filename="${filename}"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    console.error(`[api] invoice/token/pdf: ${error instanceof Error ? error.message : String(error)}`);
    return jsonError("NOT_FOUND", "This invoice link is invalid or has expired.");
  }
}
