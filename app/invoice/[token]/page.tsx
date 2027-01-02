/**
 * /invoice/[token] — patient-facing invoice behind the signed, expiring
 * share link (Module 5). PUBLIC: no session, no admin data beyond this
 * one invoice; the token is verified server-side (HMAC + expiry,
 * constant-time compare) before a single row is loaded.
 *
 * Invalid/expired tokens render a friendly expiry card (noindex) —
 * never leaking whether an invoice id exists.
 */

import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import { getPrisma } from "@/lib/server/db";
import { getSessionSecret } from "@/lib/server/env";
import { verifyInvoiceShareTokenNow } from "@/lib/server/invoice-share";
import { getInvoice, type AdminInvoiceDetail } from "@/lib/server/admin/invoices";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Invoice",
  robots: { index: false, follow: false },
};

type PageProps = { params: Promise<{ token: string }> };

const STATUS_LABEL: Record<string, string> = {
  DRAFT: "Draft",
  UNPAID: "Unpaid",
  PARTIALLY_PAID: "Partially Paid",
  PAID: "Paid",
  VOID: "Void",
};

function formatRs(paise: number): string {
  return (paise / 100).toLocaleString("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function formatDate(dateKey: string): string {
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const [y, m, d] = dateKey.split("-");
  const month = months[Number(m) - 1];
  return y && m && d && month ? `${Number(d)} ${month} ${y}` : dateKey;
}

function ExpiredCard(): React.ReactElement {
  return (
    <main className="flex min-h-screen items-center justify-center bg-surface px-4">
      <div className="w-full max-w-md rounded-2xl border border-line bg-card p-8 text-center shadow-soft">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/images/logo.jpeg" alt="The Good Dentist" className="mx-auto mb-4 size-14 rounded-full object-cover" />
        <h1 className="text-lg font-semibold text-ink">This link is no longer valid</h1>
        <p className="mt-2 text-sm text-muted">
          Invoice links are secure and expire after a while. Please contact the clinic for a
          fresh copy of your invoice.
        </p>
        <Link
          href="/"
          className="mt-6 inline-block rounded-full bg-primary px-6 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-primary-deep"
        >
          Visit The Good Dentist
        </Link>
      </div>
    </main>
  );
}

function SectionTitle({ children }: { children: React.ReactNode }) {
  return (
    <div className="mt-6 rounded-t-xl border-y border-primary-soft bg-mint px-4 py-2">
      <h2 className="text-sm font-bold text-primary-deep">{children}</h2>
    </div>
  );
}

export default async function InvoicePage({ params }: PageProps) {
  const { token } = await params;

  const secret = getSessionSecret();
  if (!secret) notFound();
  const verification = verifyInvoiceShareTokenNow(token, secret);
  if (!verification.ok) return <ExpiredCard />;

  let invoice: AdminInvoiceDetail;
  try {
    invoice = await getInvoice(verification.invoiceId);
  } catch {
    return <ExpiredCard />;
  }

  const prisma = getPrisma();
  const config = prisma
    ? await prisma.clinicConfig.findUnique({
        where: { id: "singleton" },
        select: { clinicName: true, address: true, phone: true, email: true, whatsappNumber: true },
      })
    : null;
  if (!config) return <ExpiredCard />;

  const labLines = invoice.items.filter((item) => item.kind === "LAB");
  const dentistLines = invoice.items.filter((item) => item.kind === "DENTIST");
  const discountLabel =
    invoice.discountType === "PERCENT"
      ? `Discount (${(invoice.discountValue / 100).toFixed(2).replace(/\.00$/, "")}%)`
      : "Discount";

  return (
    <main className="min-h-screen bg-surface px-4 py-8">
      <div className="mx-auto max-w-3xl">
        <div className="mb-4 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/images/logo.jpeg" alt="" className="size-10 rounded-full object-cover" />
            <span className="text-sm font-semibold text-primary-deep">{config.clinicName}</span>
          </div>
          <a
            href={`/invoice/${encodeURIComponent(token)}/pdf`}
            className="rounded-full bg-primary px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-primary-deep"
          >
            Download PDF
          </a>
        </div>

        <article className="overflow-hidden rounded-2xl border border-line bg-card shadow-soft">
          <div className="h-1.5 bg-primary" />

          {/* Header */}
          <div className="flex flex-col gap-4 border-b border-line px-6 py-5 sm:flex-row sm:items-start sm:justify-between">
            <div>
              <h1 className="text-xl font-bold text-primary-deep">{config.clinicName}</h1>
              <p className="mt-1 text-xs leading-5 text-muted">
                {config.address}
                <br />
                Phone: {config.phone} · WhatsApp: {config.whatsappNumber}
                <br />
                {config.email}
              </p>
            </div>
            <div className="text-left sm:text-right">
              <span className="rounded-full border border-primary/25 bg-mint px-3 py-1 text-xs font-semibold text-primary">
                {STATUS_LABEL[invoice.status] ?? invoice.status}
              </span>
              <p className="mt-2 text-lg font-bold tabular-nums text-ink">{invoice.invoiceNumber}</p>
              <p className="text-xs text-muted">{formatDate(invoice.invoiceDate)}</p>
            </div>
          </div>

          {/* Bill to / doctor */}
          <div className="grid gap-4 px-6 py-5 sm:grid-cols-2">
            <div className="rounded-xl bg-surface p-4">
              <p className="text-[11px] uppercase tracking-wide text-muted">Bill To</p>
              <p className="mt-1 font-semibold text-ink">{invoice.patientName}</p>
              <p className="text-sm text-muted">{invoice.patientPhone}</p>
            </div>
            <div className="rounded-xl bg-surface p-4">
              <p className="text-[11px] uppercase tracking-wide text-muted">Treating Doctor</p>
              <p className="mt-1 font-semibold text-ink">
                {invoice.doctorName ?? "—"}
                {invoice.doctorQualifications ? (
                  <span className="font-normal text-muted">, {invoice.doctorQualifications}</span>
                ) : null}
              </p>
            </div>
          </div>

          {/* Laboratory charges */}
          {labLines.length > 0 ? (
            <div className="px-6 pb-2">
              <SectionTitle>Laboratory Charges</SectionTitle>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[560px] text-left text-sm">
                  <thead>
                    <tr className="bg-primary text-white">
                      <th className="px-3 py-2 font-semibold">Description</th>
                      <th className="px-3 py-2 font-semibold">Tooth No.</th>
                      <th className="px-3 py-2 font-semibold">Lab Name</th>
                      <th className="px-3 py-2 text-right font-semibold">Qty</th>
                      <th className="px-3 py-2 text-right font-semibold">Rate</th>
                      <th className="px-3 py-2 text-right font-semibold">Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {labLines.map((line) => (
                      <tr key={line.id} className="border-b border-line">
                        <td className="px-3 py-2 text-ink">{line.description}</td>
                        <td className="px-3 py-2 text-muted">{line.toothNumber ?? "—"}</td>
                        <td className="px-3 py-2 text-muted">{line.labName ?? "—"}</td>
                        <td className="px-3 py-2 text-right tabular-nums">{line.quantity}</td>
                        <td className="px-3 py-2 text-right tabular-nums">₹{formatRs(line.unitPricePaise)}</td>
                        <td className="px-3 py-2 text-right font-medium tabular-nums">₹{formatRs(line.amountPaise)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          ) : null}

          {/* Dentist / hospital charges */}
          {dentistLines.length > 0 ? (
            <div className="px-6 pb-2">
              <SectionTitle>Dentist / Hospital Charges</SectionTitle>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[560px] text-left text-sm">
                  <thead>
                    <tr className="bg-primary text-white">
                      <th className="px-3 py-2 font-semibold">Description</th>
                      <th className="px-3 py-2 text-right font-semibold">Qty</th>
                      <th className="px-3 py-2 text-right font-semibold">Rate</th>
                      <th className="px-3 py-2 text-right font-semibold">Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {dentistLines.map((line) => (
                      <tr key={line.id} className="border-b border-line">
                        <td className="px-3 py-2 text-ink">{line.description}</td>
                        <td className="px-3 py-2 text-right tabular-nums">{line.quantity}</td>
                        <td className="px-3 py-2 text-right tabular-nums">₹{formatRs(line.unitPricePaise)}</td>
                        <td className="px-3 py-2 text-right font-medium tabular-nums">₹{formatRs(line.amountPaise)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          ) : null}

          {/* Summary */}
          <div className="flex justify-end px-6 py-5">
            <div className="w-full max-w-xs overflow-hidden rounded-xl border border-line text-sm">
              <div className="flex justify-between px-4 py-2">
                <span className="text-muted">Subtotal</span>
                <span className="font-medium tabular-nums text-ink">₹{formatRs(invoice.subtotalPaise)}</span>
              </div>
              {invoice.discountPaise > 0 ? (
                <div className="flex justify-between bg-mint px-4 py-2">
                  <span className="text-muted">{discountLabel}</span>
                  <span className="font-medium tabular-nums text-ink">− ₹{formatRs(invoice.discountPaise)}</span>
                </div>
              ) : null}
              {invoice.previousOutstandingPaise > 0 ? (
                <div className="flex justify-between px-4 py-2">
                  <span className="text-muted">Previous Outstanding</span>
                  <span className="font-medium tabular-nums text-ink">₹{formatRs(invoice.previousOutstandingPaise)}</span>
                </div>
              ) : null}
              <div className="flex justify-between bg-primary px-4 py-2.5 font-bold text-white">
                <span>Grand Total</span>
                <span className="tabular-nums">₹{formatRs(invoice.totalPaise)}</span>
              </div>
              <div className="flex justify-between bg-mint px-4 py-2">
                <span className="text-muted">Advance Payment</span>
                <span className="font-medium tabular-nums text-ink">− ₹{formatRs(invoice.advancePaise)}</span>
              </div>
              {invoice.paidPaise > 0 ? (
                <div className="flex justify-between px-4 py-2">
                  <span className="text-muted">Payments Received</span>
                  <span className="font-medium tabular-nums text-ink">− ₹{formatRs(invoice.paidPaise)}</span>
                </div>
              ) : null}
              <div className="flex justify-between bg-primary-deep px-4 py-2.5 font-bold text-white">
                <span>Balance Due</span>
                <span className="tabular-nums">₹{formatRs(invoice.balancePaise)}</span>
              </div>
            </div>
          </div>

          {/* Signature */}
          <div className="flex justify-end px-6 pb-4">
            <div className="w-56 text-center">
              <p className="text-xs text-muted">For {config.clinicName}</p>
              <div className="mt-8 border-t border-ink" />
              <p className="mt-1.5 text-sm font-semibold text-ink">
                {invoice.doctorName ?? config.clinicName}
              </p>
              <p className="text-xs text-muted">{invoice.doctorQualifications ?? "Authorised Signatory"}</p>
            </div>
          </div>

          {/* Footer */}
          <div className="border-t border-primary-soft bg-mint px-6 py-3 text-center text-sm font-semibold text-primary-deep">
            Thank you for trusting The Good Dentist. Your smile is our priority.
          </div>
        </article>

        <p className="mt-4 text-center text-xs text-muted">
          This is a secure link — it expires automatically. Need a copy? Call {config.phone}.
        </p>
      </div>
    </main>
  );
}
