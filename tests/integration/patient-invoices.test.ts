/**
 * Phase D integration tests — invoices, payments and the clinic report
 * against a REAL PostgreSQL database (no network, no R2).
 *
 * Covers:
 *  - POST /api/admin/patients/[id]/invoices: 201 with TGD-YYYY-NNNN
 *    numbering from InvoiceCounter, SERVER-computed total (a client-sent
 *    total is rejected 400 by the strict schema), line amounts computed
 *    as quantity × unitPrice, `invoice.create` audit, 400 validation,
 *    404 unknown patient
 *  - GET list (newest issue date first, items + payments) and GET detail
 *  - POST /api/admin/invoices/[id]/payments: partial → PARTIALLY_PAID,
 *    balance re-check server-side (overpayment 409), full → PAID,
 *    payment on a zero balance 409, CORRECTION flow (original row marked
 *    voided, never edited; paidPaise recomputed; audit names correctsId),
 *    correcting an already-corrected payment 409
 *  - PATCH invoice: void refused while money is recorded (409), void
 *    works on an unpaid invoice, void is final (409 twice), payments on
 *    a VOID invoice 409, notes edit audited by name, empty patch 400
 *  - GET /api/admin/reports: invoiced vs received vs outstanding over a
 *    date range with VOID invoices and voided payments excluded, lab
 *    spend/open/completed, default window, from > to 400
 *  - Authorization on every endpoint: 401 no session, 403 STAFF,
 *    405 wrong methods with Allow headers
 *
 * Gating + disposable-DB assumption identical to the other suites: the
 * suite WIPES all dental + booking + auth rows — never point it at
 * production.
 */

import "dotenv/config";

if (process.env.TEST_DATABASE_URL) {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
}

// Refuse — loudly, before any query runs — to touch anything that is not a
// disposable database (see tests/integration/db-guard.ts).
import { assertDisposableDatabase } from "./db-guard";
assertDisposableDatabase(process.env.DATABASE_URL);

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NextRequest } from "next/server";

import {
  DELETE as invoiceItemDelete,
  GET as invoiceItemGet,
  PATCH as invoiceItemPatch,
} from "@/app/api/admin/invoices/[id]/route";
import {
  DELETE as paymentsDelete,
  GET as paymentsGet,
  POST as paymentsPost,
} from "@/app/api/admin/invoices/[id]/payments/route";
import {
  DELETE as invoiceListDelete,
  GET as invoiceListGet,
  POST as invoiceListPost,
} from "@/app/api/admin/patients/[id]/invoices/route";
import {
  DELETE as reportsDelete,
  GET as reportsGet,
  POST as reportsPost,
} from "@/app/api/admin/reports/route";
import { POST as labPost } from "@/app/api/admin/patients/[id]/lab-work/route";
import { PATCH as labItemPatch } from "@/app/api/admin/lab-work/[id]/route";
import { hashPassword } from "@/lib/server/auth";
import { getPrisma } from "@/lib/server/db";

import { authed, login, makeRequest, routeCtx, wipeAllData } from "./dental-helpers";

const prisma = getPrisma();
const describeDb = prisma ? describe : describe.skip;

let ipSeq = 800;
function nextIp(): string {
  ipSeq += 1;
  return `10.97.0.${ipSeq % 250}`;
}

function request(
  path: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
  auth?: { headers: Record<string, string> },
) {
  const merged = auth ? { ...init, headers: { ...init.headers, ...auth.headers } } : init;
  return makeRequest(path, merged, nextIp());
}

/* Handlers that take (request, context) — context derived from the path;
 * the wrong-method handlers take no arguments at all. */
const invoiceListGetReq = (req: NextRequest) =>
  invoiceListGet(req, routeCtx(req.nextUrl.pathname));
const invoiceListPostReq = (req: NextRequest) =>
  invoiceListPost(req, routeCtx(req.nextUrl.pathname));
const invoiceGetReq = (req: NextRequest) => invoiceItemGet(req, routeCtx(req.nextUrl.pathname));
const invoicePatchReq = (req: NextRequest) =>
  invoiceItemPatch(req, routeCtx(req.nextUrl.pathname));
const paymentPostReq = (req: NextRequest) =>
  paymentsPost(req, routeCtx(req.nextUrl.pathname));
const labPostReq = (req: NextRequest) => labPost(req, routeCtx(req.nextUrl.pathname));
const labItemPatchReq = (req: NextRequest) =>
  labItemPatch(req, routeCtx(req.nextUrl.pathname));

describeDb("Invoices, payments + clinic report (real PostgreSQL)", () => {
  let adminCookie = "";
  let staffCookie = "";
  let patientId = "";

  /** Creates an invoice through the real route and returns its body. */
  async function createInvoice(
    body: Record<string, unknown>,
    cookie: string,
  ): Promise<{ status: number; invoice: { id: string } & Record<string, unknown> }> {
    const response = await invoiceListPostReq(
      request(
        `/api/admin/patients/${patientId}/invoices`,
        { method: "POST", body },
        authed(cookie),
      ),
    );
    const json = response.status === 201 ? await response.json() : { invoice: null };
    return { status: response.status, invoice: json.invoice };
  }

  beforeAll(async () => {
    if (!prisma) return;
    const config = await prisma.clinicConfig.findUnique({ where: { id: "singleton" } });
    if (!config) {
      throw new Error("Database is not seeded — run: npx prisma migrate deploy && npm run db:seed");
    }

    await wipeAllData(prisma);

    const suffix = Date.now();
    const password = "invoices-test-pw-123";
    await prisma.staff.create({
      data: {
        email: `admin-invoices-${suffix}@example.test`,
        fullName: "Admin InvoiceTest",
        passwordHash: await hashPassword(password),
        role: "ADMIN",
        active: true,
      },
    });
    await prisma.staff.create({
      data: {
        email: `staff-invoices-${suffix}@example.test`,
        fullName: "Staff InvoiceTest",
        passwordHash: await hashPassword(password),
        role: "STAFF",
        active: true,
      },
    });
    adminCookie = await login(`admin-invoices-${suffix}@example.test`, password, nextIp());
    staffCookie = await login(`staff-invoices-${suffix}@example.test`, password, nextIp());

    const patient = await prisma.patient.create({
      data: { fullName: "Anita Desai", phone: "9845011122" },
    });
    patientId = patient.id;
  });

  afterAll(async () => {
    if (!prisma) return;
    await wipeAllData(prisma);
  });

  /* ---------------- invoice creation ---------------- */

  it("creates an invoice with server-computed totals and yearly numbering", async () => {
    const response = await invoiceListPostReq(
      request(
        `/api/admin/patients/${patientId}/invoices`,
        {
          method: "POST",
          body: {
            invoiceDate: "2026-04-01",
            notes: "Crown case",
            items: [
              { description: "Zirconia crown 36", quantity: 2, unitPricePaise: 50000 },
              { description: "Impression", quantity: 1, unitPricePaise: 25000 },
            ],
          },
        },
        authed(adminCookie),
      ),
    );
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const { invoice } = await response.json();

    expect(invoice.invoiceNumber).toBe("TGD-2026-0001");
    expect(invoice.status).toBe("UNPAID");
    expect(invoice.invoiceDate).toBe("2026-04-01");
    // Server-computed: 2×50000 + 1×25000 — never from the client.
    expect(invoice.totalPaise).toBe(125000);
    expect(invoice.paidPaise).toBe(0);
    expect(invoice.balancePaise).toBe(125000);
    expect(invoice.author).toBe("Admin InvoiceTest");
    expect(invoice.items).toHaveLength(2);
    expect(invoice.items[0]).toMatchObject({
      description: "Zirconia crown 36",
      quantity: 2,
      unitPricePaise: 50000,
      amountPaise: 100000,
    });
    expect(invoice.payments).toHaveLength(0);

    const audit = await prisma!.auditLog.findFirst({
      where: { action: "invoice.create", entityId: invoice.id },
      orderBy: { createdAt: "desc" },
    });
    expect(audit).not.toBeNull();
    expect((audit?.metadata as { totalPaise?: number })?.totalPaise).toBe(125000);

    // A client-sent TOTAL is rejected outright (strict schema).
    const spoofed = await invoiceListPostReq(
      request(
        `/api/admin/patients/${patientId}/invoices`,
        {
          method: "POST",
          body: {
            invoiceDate: "2026-04-01",
            totalPaise: 1,
            items: [{ description: "x", quantity: 1, unitPricePaise: 50000 }],
          },
        },
        authed(adminCookie),
      ),
    );
    expect(spoofed.status).toBe(400);

    // Validation: no lines / zero quantity / bad date.
    const noItems = await invoiceListPostReq(
      request(
        `/api/admin/patients/${patientId}/invoices`,
        { method: "POST", body: { invoiceDate: "2026-04-01", items: [] } },
        authed(adminCookie),
      ),
    );
    expect(noItems.status).toBe(400);

    const badQty = await invoiceListPostReq(
      request(
        `/api/admin/patients/${patientId}/invoices`,
        {
          method: "POST",
          body: {
            invoiceDate: "2026-04-01",
            items: [{ description: "x", quantity: 0, unitPricePaise: 100 }],
          },
        },
        authed(adminCookie),
      ),
    );
    expect(badQty.status).toBe(400);

    const badDate = await invoiceListPostReq(
      request(
        `/api/admin/patients/${patientId}/invoices`,
        {
          method: "POST",
          body: {
            invoiceDate: "not-a-date",
            items: [{ description: "x", quantity: 1, unitPricePaise: 100 }],
          },
        },
        authed(adminCookie),
      ),
    );
    expect(badDate.status).toBe(400);

    // Unknown patient → 404.
    const unknown = await invoiceListPostReq(
      request(
        "/api/admin/patients/pat_missing/invoices",
        {
          method: "POST",
          body: {
            invoiceDate: "2026-04-01",
            items: [{ description: "x", quantity: 1, unitPricePaise: 100 }],
          },
        },
        authed(adminCookie),
      ),
    );
    expect(unknown.status).toBe(404);
  });

  /* ---------------- payments ---------------- */

  it("records a partial payment, refuses overpayment, then completes to PAID", async () => {
    const list = await invoiceListGetReq(
      request(`/api/admin/patients/${patientId}/invoices`, {}, authed(adminCookie)),
    );
    expect(list.status).toBe(200);
    const { invoices } = await list.json();
    const invoice = invoices[0];
    expect(invoice.invoiceNumber).toBe("TGD-2026-0001");

    // Partial payment → PARTIALLY_PAID.
    const partial = await paymentPostReq(
      request(
        `/api/admin/invoices/${invoice.id}/payments`,
        {
          method: "POST",
          body: { amountPaise: 50000, paidAt: "2026-04-02", method: "UPI" },
        },
        authed(adminCookie),
      ),
    );
    expect(partial.status).toBe(200);
    const partialBody = await partial.json();
    expect(partialBody.paidPaise).toBe(50000);
    expect(partialBody.status).toBe("PARTIALLY_PAID");
    expect(partialBody.payment).toMatchObject({
      amountPaise: 50000,
      paidAt: "2026-04-02",
      method: "UPI",
      kind: "PAYMENT",
      correctsId: null,
      voidedAt: null,
    });

    const audit = await prisma!.auditLog.findFirst({
      where: { action: "payment.create", entityId: partialBody.payment.id },
      orderBy: { createdAt: "desc" },
    });
    expect((audit?.metadata as { invoiceNumber?: string })?.invoiceNumber).toBe("TGD-2026-0001");

    // Balance is now 75000 — anything above it is refused SERVER-side.
    const overpay = await paymentPostReq(
      request(
        `/api/admin/invoices/${invoice.id}/payments`,
        {
          method: "POST",
          body: { amountPaise: 75001, paidAt: "2026-04-03", method: "CASH" },
        },
        authed(adminCookie),
      ),
    );
    expect(overpay.status).toBe(409);

    // Zero amount is a validation error, not a payment.
    const zero = await paymentPostReq(
      request(
        `/api/admin/invoices/${invoice.id}/payments`,
        {
          method: "POST",
          body: { amountPaise: 0, paidAt: "2026-04-03", method: "CASH" },
        },
        authed(adminCookie),
      ),
    );
    expect(zero.status).toBe(400);

    // Settle the balance exactly → PAID.
    const settle = await paymentPostReq(
      request(
        `/api/admin/invoices/${invoice.id}/payments`,
        {
          method: "POST",
          body: { amountPaise: 75000, paidAt: "2026-04-05", method: "CASH" },
        },
        authed(adminCookie),
      ),
    );
    expect(settle.status).toBe(200);
    const settleBody = await settle.json();
    expect(settleBody.paidPaise).toBe(125000);
    expect(settleBody.status).toBe("PAID");

    // Nothing left to collect → 409 even for ₹1.
    const afterPaid = await paymentPostReq(
      request(
        `/api/admin/invoices/${invoice.id}/payments`,
        {
          method: "POST",
          body: { amountPaise: 100, paidAt: "2026-04-06", method: "CASH" },
        },
        authed(adminCookie),
      ),
    );
    expect(afterPaid.status).toBe(409);

    // The detail endpoint shows both payments and the derived totals.
    const detail = await invoiceGetReq(
      request(`/api/admin/invoices/${invoice.id}`, {}, authed(adminCookie)),
    );
    expect(detail.status).toBe(200);
    const detailBody = await detail.json();
    expect(detailBody.invoice.paidPaise).toBe(125000);
    expect(detailBody.invoice.balancePaise).toBe(0);
    expect(detailBody.invoice.status).toBe("PAID");
    expect(detailBody.invoice.payments).toHaveLength(2);
  });

  it("corrects a payment immutably (original voided, CORRECTION appended)", async () => {
    // Fresh invoice so the arithmetic is isolated.
    const created = await createInvoice(
      {
        invoiceDate: "2026-04-10",
        items: [{ description: "Scaling", quantity: 1, unitPricePaise: 30000 }],
      },
      adminCookie,
    );
    expect(created.status).toBe(201);
    const invoiceId = created.invoice.id;

    const first = await paymentPostReq(
      request(
        `/api/admin/invoices/${invoiceId}/payments`,
        {
          method: "POST",
          body: { amountPaise: 20000, paidAt: "2026-04-11", method: "CASH", note: "miscounted" },
        },
        authed(adminCookie),
      ),
    );
    expect(first.status).toBe(200);
    const firstBody = await first.json();

    // Correct 20000 → 25000: the original row is NEVER edited.
    const correction = await paymentPostReq(
      request(
        `/api/admin/invoices/${invoiceId}/payments`,
        {
          method: "POST",
          body: {
            amountPaise: 25000,
            paidAt: "2026-04-11",
            method: "CASH",
            correctsId: firstBody.payment.id,
          },
        },
        authed(adminCookie),
      ),
    );
    expect(correction.status).toBe(200);
    const correctionBody = await correction.json();
    expect(correctionBody.payment.kind).toBe("CORRECTION");
    expect(correctionBody.payment.correctsId).toBe(firstBody.payment.id);
    expect(correctionBody.paidPaise).toBe(25000);
    expect(correctionBody.status).toBe("PARTIALLY_PAID");

    const detail = await invoiceGetReq(
      request(`/api/admin/invoices/${invoiceId}`, {}, authed(adminCookie)),
    );
    const detailBody = await detail.json();
    expect(detailBody.invoice.payments).toHaveLength(2);
    const original = detailBody.invoice.payments.find(
      (payment: { id: string }) => payment.id === firstBody.payment.id,
    );
    // Original: kept, amount unchanged, marked voided.
    expect(original.amountPaise).toBe(20000);
    expect(original.voidedAt).not.toBeNull();

    // The audit names the correction target.
    const audit = await prisma!.auditLog.findFirst({
      where: { action: "payment.create", entityId: correctionBody.payment.id },
      orderBy: { createdAt: "desc" },
    });
    const metadata = audit?.metadata as { correctsId?: string; kind?: string };
    expect(metadata.kind).toBe("CORRECTION");
    expect(metadata.correctsId).toBe(firstBody.payment.id);

    // An already-voided payment cannot be corrected twice.
    const twice = await paymentPostReq(
      request(
        `/api/admin/invoices/${invoiceId}/payments`,
        {
          method: "POST",
          body: {
            amountPaise: 10000,
            paidAt: "2026-04-12",
            method: "CASH",
            correctsId: firstBody.payment.id,
          },
        },
        authed(adminCookie),
      ),
    );
    expect(twice.status).toBe(409);

    // A correction target from ANOTHER invoice is refused.
    const wrongTarget = await paymentPostReq(
      request(
        `/api/admin/invoices/${invoiceId}/payments`,
        {
          method: "POST",
          body: {
            amountPaise: 10000,
            paidAt: "2026-04-12",
            method: "CASH",
            correctsId: "pay_from_nowhere",
          },
        },
        authed(adminCookie),
      ),
    );
    expect(wrongTarget.status).toBe(409);
  });

  /* ---------------- void + notes ---------------- */

  it("voids only unpaid invoices, finally, and blocks payments after", async () => {
    const created = await createInvoice(
      {
        invoiceDate: "2026-04-15",
        items: [{ description: "Consultation", quantity: 1, unitPricePaise: 20000 }],
      },
      adminCookie,
    );
    expect(created.status).toBe(201);
    const invoiceId = created.invoice.id;

    // The PAID invoice from the earlier test cannot be voided.
    const list = await invoiceListGetReq(
      request(`/api/admin/patients/${patientId}/invoices`, {}, authed(adminCookie)),
    );
    const { invoices } = await list.json();
    const paidInvoice = invoices.find(
      (invoice: { invoiceNumber: string }) => invoice.invoiceNumber === "TGD-2026-0001",
    );
    const voidPaid = await invoicePatchReq(
      request(
        `/api/admin/invoices/${paidInvoice.id}`,
        { method: "PATCH", body: { action: "void" } },
        authed(adminCookie),
      ),
    );
    expect(voidPaid.status).toBe(409);

    // Notes edit is audited by name.
    const notes = await invoicePatchReq(
      request(
        `/api/admin/invoices/${invoiceId}`,
        { method: "PATCH", body: { notes: "Follow-up due" } },
        authed(adminCookie),
      ),
    );
    expect(notes.status).toBe(200);
    expect((await notes.json()).invoice.notes).toBe("Follow-up due");
    const notesAudit = await prisma!.auditLog.findFirst({
      where: { action: "invoice.update", entityId: invoiceId },
      orderBy: { createdAt: "desc" },
    });
    expect((notesAudit?.metadata as { fields?: string[] })?.fields).toContain("notes");

    // Empty patch → 400.
    const empty = await invoicePatchReq(
      request(
        `/api/admin/invoices/${invoiceId}`,
        { method: "PATCH", body: {} },
        authed(adminCookie),
      ),
    );
    expect(empty.status).toBe(400);

    // Void the unpaid invoice.
    const voided = await invoicePatchReq(
      request(
        `/api/admin/invoices/${invoiceId}`,
        { method: "PATCH", body: { action: "void" } },
        authed(adminCookie),
      ),
    );
    expect(voided.status).toBe(200);
    expect((await voided.json()).invoice.status).toBe("VOID");

    // Void is final.
    const again = await invoicePatchReq(
      request(
        `/api/admin/invoices/${invoiceId}`,
        { method: "PATCH", body: { action: "void" } },
        authed(adminCookie),
      ),
    );
    expect(again.status).toBe(409);

    // A void invoice refuses payments.
    const pay = await paymentPostReq(
      request(
        `/api/admin/invoices/${invoiceId}/payments`,
        {
          method: "POST",
          body: { amountPaise: 100, paidAt: "2026-04-16", method: "CASH" },
        },
        authed(adminCookie),
      ),
    );
    expect(pay.status).toBe(409);

    // Unknown invoice → 404 on read and patch.
    const missingGet = await invoiceGetReq(
      request("/api/admin/invoices/inv_missing", {}, authed(adminCookie)),
    );
    expect(missingGet.status).toBe(404);
    const missingPatch = await invoicePatchReq(
      request(
        "/api/admin/invoices/inv_missing",
        { method: "PATCH", body: { action: "void" } },
        authed(adminCookie),
      ),
    );
    expect(missingPatch.status).toBe(404);
  });

  /* ---------------- clinic report ---------------- */

  it("aggregates billing + lab over a date range with voids excluded", async () => {
    // Lab orders inside the April range (one open, one completed).
    const open = await labPostReq(
      request(
        `/api/admin/patients/${patientId}/lab-work`,
        {
          method: "POST",
          body: {
            labName: "Precision Dental Lab",
            instructions: "Crown 36",
            dateSent: "2026-04-05",
            costPaise: 150000,
          },
        },
        authed(adminCookie),
      ),
    );
    expect(open.status).toBe(201);
    const completed = await labPostReq(
      request(
        `/api/admin/patients/${patientId}/lab-work`,
        {
          method: "POST",
          body: {
            labName: "City Dental Lab",
            instructions: "Denture",
            dateSent: "2026-04-08",
            costPaise: 50000,
          },
        },
        authed(adminCookie),
      ),
    );
    expect(completed.status).toBe(201);
    const doneId = (await completed.json()).labWork.id as string;
    const advanced = await labItemPatchReq(
      request(
        `/api/admin/lab-work/${doneId}`,
        { method: "PATCH", body: { status: "COMPLETED" } },
        authed(adminCookie),
      ),
    );
    expect(advanced.status).toBe(200);

    const response = await reportsGet(
      request("/api/admin/reports?from=2026-04-01&to=2026-04-30", {}, authed(adminCookie)),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const { report } = await response.json();

    expect(report.from).toBe("2026-04-01");
    expect(report.to).toBe("2026-04-30");
    // Invoiced: TGD-2026-0001 (125000) + scaling invoice (30000) —
    // the VOID consultation invoice (20000) is excluded.
    expect(report.billing.invoicedPaise).toBe(155000);
    expect(report.billing.invoiceCount).toBe(2);
    expect(report.billing.voidCount).toBe(1);
    // Received: the 25000 correction + the 125000 across the paid
    // invoice — the voided 20000 original never counts.
    expect(report.billing.receivedPaise).toBe(150000);
    expect(report.billing.paymentCount).toBe(3);
    // Outstanding: paid invoice 0 + scaling invoice (30000 − 25000).
    expect(report.billing.outstandingPaise).toBe(5000);
    // Lab: 150000 + 50000, one completed (City), one open (Precision).
    expect(report.lab.spendPaise).toBe(200000);
    expect(report.lab.orderCount).toBe(2);
    expect(report.lab.completedCount).toBe(1);
    expect(report.lab.openCount).toBe(1);

    // A window with no activity is a clean zero, not an error.
    const empty = await reportsGet(
      request("/api/admin/reports?from=2025-01-01&to=2025-01-31", {}, authed(adminCookie)),
    );
    expect(empty.status).toBe(200);
    const emptyBody = await empty.json();
    expect(emptyBody.report.billing).toEqual({
      invoicedPaise: 0,
      receivedPaise: 0,
      outstandingPaise: 0,
      invoiceCount: 0,
      voidCount: 0,
      paymentCount: 0,
    });
    expect(emptyBody.report.lab).toEqual({
      spendPaise: 0,
      orderCount: 0,
      openCount: 0,
      completedCount: 0,
    });

    // Default window (no params) resolves both bounds server-side.
    const defaults = await reportsGet(request("/api/admin/reports", {}, authed(adminCookie)));
    expect(defaults.status).toBe(200);
    const defaultsBody = await defaults.json();
    expect(defaultsBody.report.from).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(defaultsBody.report.to).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(defaultsBody.report.from <= defaultsBody.report.to).toBe(true);

    // from > to → 400.
    const backwards = await reportsGet(
      request("/api/admin/reports?from=2026-05-01&to=2026-04-01", {}, authed(adminCookie)),
    );
    expect(backwards.status).toBe(400);
  });

  /* ---------------- authorization + methods ---------------- */

  it("401s without a session, 403s STAFF, 405s wrong methods everywhere", async () => {
    const invoicePath = `/api/admin/patients/${patientId}/invoices`;
    const paymentPath = "/api/admin/invoices/x/payments";

    // Collection.
    expect((await invoiceListGetReq(request(invoicePath))).status).toBe(401);
    expect(
      (
        await invoiceListPostReq(
          request(
            invoicePath,
            {
              method: "POST",
              body: {
                invoiceDate: "2026-04-01",
                items: [{ description: "x", quantity: 1, unitPricePaise: 100 }],
              },
            },
          ),
        )
      ).status,
    ).toBe(401);
    expect((await invoiceListGetReq(request(invoicePath, {}, authed(staffCookie)))).status).toBe(403);
    expect(
      (
        await invoiceListPostReq(
          request(
            invoicePath,
            {
              method: "POST",
              body: {
                invoiceDate: "2026-04-01",
                items: [{ description: "x", quantity: 1, unitPricePaise: 100 }],
              },
            },
            authed(staffCookie),
          ),
        )
      ).status,
    ).toBe(403);
    expect((await invoiceListDelete()).status).toBe(405);
    expect((await invoiceListDelete()).headers.get("allow")).toBe("GET, POST");

    // Item.
    expect((await invoiceGetReq(request("/api/admin/invoices/x"))).status).toBe(401);
    expect(
      (await invoiceGetReq(request("/api/admin/invoices/x", {}, authed(staffCookie)))).status,
    ).toBe(403);
    expect(
      (
        await invoicePatchReq(
          request(
            "/api/admin/invoices/x",
            { method: "PATCH", body: { action: "void" } },
            authed(staffCookie),
          ),
        )
      ).status,
    ).toBe(403);
    expect((await invoiceItemDelete()).status).toBe(405);
    expect((await invoiceItemDelete()).headers.get("allow")).toBe("GET, PATCH");

    // Payments.
    expect(
      (
        await paymentPostReq(
          request(
            paymentPath,
            { method: "POST", body: { amountPaise: 100, paidAt: "2026-04-01", method: "CASH" } },
          ),
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await paymentPostReq(
          request(
            paymentPath,
            { method: "POST", body: { amountPaise: 100, paidAt: "2026-04-01", method: "CASH" } },
            authed(staffCookie),
          ),
        )
      ).status,
    ).toBe(403);
    expect((await paymentsGet()).status).toBe(405);
    expect((await paymentsGet()).headers.get("allow")).toBe("POST");
    expect((await paymentsDelete()).status).toBe(405);

    // Reports.
    expect((await reportsGet(request("/api/admin/reports"))).status).toBe(401);
    expect(
      (await reportsGet(request("/api/admin/reports", {}, authed(staffCookie)))).status,
    ).toBe(403);
    expect((await reportsPost()).status).toBe(405);
    expect((await reportsPost()).headers.get("allow")).toBe("GET");
    expect((await reportsDelete()).status).toBe(405);
  });
});
