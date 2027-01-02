/**
 * /api/admin/invoices/[id]/pdf — download/preview the invoice PDF
 * (Module 4). Session-authenticated (ADMIN), like every admin endpoint.
 *
 * GET → 200 application/pdf — A4, brand green/white, multi-page with
 *       repeated table headers; DRAFT invoices are watermarked.
 *       404 unknown invoice · 401 · 403 · 503 no DB.
 *
 * The PDF is rendered SERVER-SIDE from the stored invoice (never from
 * client input) and is always Cache-Control: no-store.
 */

import { NextRequest } from "next/server";

import { handleRouteError, jsonError } from "@/lib/server/api";
import { renderInvoicePdf } from "@/lib/server/admin/invoice-pdf";
import { AdminError, getInvoice } from "@/lib/server/admin/invoices";
import { getPrisma } from "@/lib/server/db";
import { requireRole } from "@/lib/server/guard";

export const runtime = "nodejs";

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(request: NextRequest, context: RouteContext) {
  const guard = await requireRole(request, ["ADMIN"]);
  if (guard.response) return guard.response;

  const { id } = await context.params;
  try {
    const invoice = await getInvoice(id);
    const prisma = getPrisma();
    if (!prisma) {
      return jsonError(
        "SERVICE_UNAVAILABLE",
        "Invoices are temporarily unavailable — the database is not configured.",
      );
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
    if (error instanceof AdminError) {
      return jsonError(error.code, error.message, error.fields);
    }
    return handleRouteError(error, "admin/invoices/[id]/pdf");
  }
}
