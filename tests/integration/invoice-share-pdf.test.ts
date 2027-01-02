/**
 * Modules 4–5 integration tests — invoice PDF, draft re-save, payment
 * gates, WhatsApp sharing and the PUBLIC token routes — against a REAL
 * PostgreSQL database (no network, no WhatsApp ever opened).
 *
 * Covers:
 *  - GET /api/admin/invoices/[id]/pdf: 200 application/pdf starting
 *    with `%PDF-`, 401 no session, 403 STAFF, 404 unknown invoice
 *  - POST /api/admin/invoices/[id]/draft (draft re-save): 200 stays
 *    DRAFT with the SAME reserved number and recomputed totals; 409 for
 *    a generated invoice
 *  - POST /api/admin/invoices/[id]/payments: DRAFT → 409 (generate it
 *    first), 405 on GET
 *  - POST /api/admin/invoices/[id]/share (consent fail-closed):
 *    DENIED → 409 + `invoice.share.denied` audit, UNKNOWN → 409 with a
 *    distinct message, GRANTED → 200 {url, waUrl, message, expiresAt}
 *    with url containing `/invoice/v1.` and waUrl `https://wa.me/…`,
 *    success audits `invoice.share`; DRAFT → 409; VOID → 409; unknown
 *    invoice → 404
 *  - GET /invoice/[token] (public page): a valid token renders the
 *    invoice number; expired and tampered tokens render the friendly
 *    expiry card WITHOUT leaking the invoice number
 *  - GET /invoice/[token]/pdf: 200 `%PDF-` for a valid token, 404 for
 *    expired or tampered tokens
 *
 * Gating + disposable-DB assumption identical to the other suites: the
 * suite WIPES all dental + booking + auth + lab + invoice rows — never
 * point it at production.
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

import InvoicePage from "@/app/invoice/[token]/page";
import { GET as publicPdfGet } from "@/app/invoice/[token]/pdf/route";
import { POST as draftPost } from "@/app/api/admin/invoices/[id]/draft/route";
import { PATCH as invoicePatch } from "@/app/api/admin/invoices/[id]/route";
import { GET as pdfGet } from "@/app/api/admin/invoices/[id]/pdf/route";
import {
  GET as paymentsGetStub,
  POST as paymentsPost,
} from "@/app/api/admin/invoices/[id]/payments/route";
import { POST as sharePost } from "@/app/api/admin/invoices/[id]/share/route";
import { POST as generatePost } from "@/app/api/admin/invoices/[id]/generate/route";
import { POST as invoicesPost } from "@/app/api/admin/invoices/route";
import { hashPassword } from "@/lib/server/auth";
import { getPrisma } from "@/lib/server/db";
import { getSessionSecret } from "@/lib/server/env";
import {
  INVOICE_SHARE_TTL_SECONDS,
  mintInvoiceShareToken,
} from "@/lib/server/invoice-share";

import { authed, login, makeRequest, routeCtx, wipeAllData } from "./dental-helpers";

const prisma = getPrisma();
const describeDb = prisma ? describe : describe.skip;

let ipSeq = 900;
function nextIp(): string {
  ipSeq += 1;
  return `10.99.1.${ipSeq % 250}`;
}

function request(
  path: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
  auth?: { headers: Record<string, string> },
) {
  const merged = auth ? { ...init, headers: { ...init.headers, ...auth.headers } } : init;
  return makeRequest(path, merged, nextIp());
}

const invoicesPostReq = (req: NextRequest) => invoicesPost(req);
const draftReq = (req: NextRequest) => draftPost(req, routeCtx(req.nextUrl.pathname));
const generateReq = (req: NextRequest) => generatePost(req, routeCtx(req.nextUrl.pathname));
const paymentsReq = (req: NextRequest) => paymentsPost(req, routeCtx(req.nextUrl.pathname));
const shareReq = (req: NextRequest) => sharePost(req, routeCtx(req.nextUrl.pathname));
const pdfReq = (req: NextRequest) => pdfGet(req, routeCtx(req.nextUrl.pathname));
const invoicePatchReq = (req: NextRequest) => invoicePatch(req, routeCtx(req.nextUrl.pathname));

const publicPdfReq = (token: string) =>
  publicPdfGet(
    makeRequest(`/invoice/${token}/pdf`, {}, nextIp()),
    { params: Promise.resolve({ token }) },
  );

/** Recursively flattens a JSX tree to plain text (no renderer needed).
 *  Function components are invoked directly so their inner text (e.g.
 *  the expiry card) is reached; hook-free in every path we assert. */
function jsxText(node: unknown): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(jsxText).join("");
  if (typeof node === "object") {
    const el = node as { type?: unknown; props?: Record<string, unknown> };
    if (el.props) {
      if (typeof el.type === "function") {
        try {
          return jsxText((el.type as (props: unknown) => unknown)(el.props));
        } catch {
          return jsxText(el.props.children);
        }
      }
      return jsxText(el.props.children);
    }
  }
  return "";
}

describeDb("Invoice PDF, payments gates, share consent + token routes (real PostgreSQL)", () => {
  let adminCookie = "";
  let staffCookie = "";
  let grantedId = "";
  let deniedId = "";
  let unknownId = "";
  let grantedInvoiceId = "";
  let grantedInvoiceNumber = "";
  let deniedInvoiceId = "";
  let unknownInvoiceId = "";
  let draftId = "";
  let draftNumber = "";

  /** Wizard payload helper — dentist-only lines keep this suite focused. */
  function wizardBody(patientId: string, overrides: Record<string, unknown> = {}) {
    return {
      patientId,
      invoiceDate: "2026-07-01",
      dentistItems: [{ description: "Consultation", quantity: 1, unitPricePaise: 50_000 }],
      ...overrides,
    };
  }

  function saveDraft(body: Record<string, unknown>, cookie: string = adminCookie) {
    return invoicesPostReq(
      request("/api/admin/invoices", { method: "POST", body }, authed(cookie)),
    );
  }

  beforeAll(async () => {
    if (!prisma) return;
    const config = await prisma.clinicConfig.findUnique({ where: { id: "singleton" } });
    if (!config) {
      throw new Error("Database is not seeded — run: npx prisma migrate deploy && npm run db:seed");
    }

    await wipeAllData(prisma);

    const suffix = Date.now();
    const password = "share-pdf-test-pw-123";
    await prisma.staff.create({
      data: {
        email: `admin-share-${suffix}@example.test`,
        fullName: "Admin ShareTest",
        passwordHash: await hashPassword(password),
        role: "ADMIN",
        active: true,
      },
    });
    await prisma.staff.create({
      data: {
        email: `staff-share-${suffix}@example.test`,
        fullName: "Staff ShareTest",
        passwordHash: await hashPassword(password),
        role: "STAFF",
        active: true,
      },
    });
    adminCookie = await login(`admin-share-${suffix}@example.test`, password, nextIp());
    staffCookie = await login(`staff-share-${suffix}@example.test`, password, nextIp());

    const granted = await prisma.patient.create({
      data: {
        fullName: "Kavya Rao",
        phone: "9845001111",
        messagingConsent: "GRANTED",
        messagingConsentAt: new Date(),
      },
    });
    grantedId = granted.id;
    const denied = await prisma.patient.create({
      data: {
        fullName: "Vikram Sen",
        phone: "9845002222",
        messagingConsent: "DENIED",
        messagingConsentAt: new Date(),
      },
    });
    deniedId = denied.id;
    const unknown = await prisma.patient.create({
      data: { fullName: "Nita Das", phone: "9845003333" }, // consent default: UNKNOWN
    });
    unknownId = unknown.id;

    /* -------- drafts, one per patient -------- */

    const grantedDraft = await saveDraft(wizardBody(grantedId));
    expect(grantedDraft.status).toBe(201);
    const grantedDraftBody = await grantedDraft.json();
    draftId = grantedDraftBody.invoice.id;
    draftNumber = grantedDraftBody.invoice.invoiceNumber;
    expect(grantedDraftBody.invoice.status).toBe("DRAFT");
    expect(draftNumber).toMatch(/^TGD-2026-\d{4}$/);

    const deniedDraft = await saveDraft(wizardBody(deniedId));
    expect(deniedDraft.status).toBe(201);
    deniedInvoiceId = (await deniedDraft.json()).invoice.id;

    const unknownDraft = await saveDraft(wizardBody(unknownId));
    expect(unknownDraft.status).toBe(201);
    unknownInvoiceId = (await unknownDraft.json()).invoice.id;
  });

  afterAll(async () => {
    if (!prisma) return;
    await wipeAllData(prisma);
  });

  /* ---------------- draft re-save + payment gate ---------------- */

  it("re-saves a draft in place (same number, recomputed totals) and refuses non-drafts", async () => {
    const res = await draftReq(
      request(
        `/api/admin/invoices/${draftId}/draft`,
        {
          method: "POST",
          body: wizardBody(grantedId, {
            dentistItems: [{ description: "Consultation", quantity: 2, unitPricePaise: 75_000 }],
            discountType: "FIXED",
            discountValue: 5_000, // ₹50 off ₹150
          }),
        },
        authed(adminCookie),
      ),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.invoice.status).toBe("DRAFT");
    expect(body.invoice.invoiceNumber).toBe(draftNumber); // reserved number untouched
    expect(body.invoice.subtotalPaise).toBe(150_000);
    expect(body.invoice.discountPaise).toBe(5_000);
    expect(body.invoice.totalPaise).toBe(145_000);

    const audit = await prisma?.auditLog.findFirst({
      where: { action: "invoice.draft.update", entityId: draftId },
    });
    expect(audit).not.toBeNull();

    // Generate it, then re-saving must be refused.
    const generated = await generateReq(
      request(
        `/api/admin/invoices/${draftId}/generate`,
        { method: "POST", body: wizardBody(grantedId) },
        authed(adminCookie),
      ),
    );
    expect(generated.status).toBe(200);
    const generatedBody = await generated.json();
    expect(generatedBody.invoice.status).toBe("UNPAID");
    grantedInvoiceId = generatedBody.invoice.id;
    grantedInvoiceNumber = generatedBody.invoice.invoiceNumber;
    expect(grantedInvoiceNumber).toBe(draftNumber); // number survives generation

    const notDraft = await draftReq(
      request(
        `/api/admin/invoices/${grantedInvoiceId}/draft`,
        { method: "POST", body: wizardBody(grantedId) },
        authed(adminCookie),
      ),
    );
    expect(notDraft.status).toBe(409);
    expect((await notDraft.json()).error.message).toContain("Only draft invoices");
  });

  it("refuses payments on a draft and answers GET with 405", async () => {
    const onDraft = await paymentsReq(
      request(
        `/api/admin/invoices/${deniedInvoiceId}/payments`,
        { method: "POST", body: { amountPaise: 1_000, paidAt: "2026-07-02", method: "CASH" } },
        authed(adminCookie),
      ),
    );
    expect(onDraft.status).toBe(409);
    expect((await onDraft.json()).error.message).toContain("draft invoice cannot receive payments");

    const viaGet = await paymentsGetStub();
    expect(viaGet.status).toBe(405);
    expect(viaGet.headers.get("allow")).toBe("POST");
  });

  /* ---------------- admin PDF (Module 4) ---------------- */

  it("serves the invoice PDF to ADMIN only", async () => {
    const ok = await pdfReq(
      request(`/api/admin/invoices/${grantedInvoiceId}/pdf`, {}, authed(adminCookie)),
    );
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("application/pdf");
    expect(ok.headers.get("cache-control")).toBe("no-store");
    const bytes = Buffer.from(await ok.arrayBuffer());
    expect(bytes.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    expect(bytes.length).toBeGreaterThan(1_000);
    // The content-disposition carries the invoice number as the filename.
    expect(ok.headers.get("content-disposition")).toContain(grantedInvoiceNumber);

    const noSession = await pdfReq(
      request(`/api/admin/invoices/${grantedInvoiceId}/pdf`, {}),
    );
    expect(noSession.status).toBe(401);

    const staff = await pdfReq(
      request(`/api/admin/invoices/${grantedInvoiceId}/pdf`, {}, authed(staffCookie)),
    );
    expect(staff.status).toBe(403);

    const missing = await pdfReq(
      request("/api/admin/invoices/doesnotexist/pdf", {}, authed(adminCookie)),
    );
    expect(missing.status).toBe(404);
  });

  /* ---------------- share consent (Module 5) ---------------- */

  it("blocks sharing while DENIED (409 + audit) and while UNKNOWN (409, distinct copy)", async () => {
    // DENIED — generated first so consent is the ONLY thing failing.
    const genDenied = await generateReq(
      request(
        `/api/admin/invoices/${deniedInvoiceId}/generate`,
        { method: "POST", body: wizardBody(deniedId) },
        authed(adminCookie),
      ),
    );
    expect(genDenied.status).toBe(200);

    const deniedRes = await shareReq(
      request(`/api/admin/invoices/${deniedInvoiceId}/share`, { method: "POST", body: {} }, authed(adminCookie)),
    );
    expect(deniedRes.status).toBe(409);
    expect((await deniedRes.json()).error.message).toBe(
      "The patient has declined WhatsApp messages — sharing is blocked.",
    );
    const deniedAudit = await prisma?.auditLog.findFirst({
      where: { action: "invoice.share.denied", entityId: deniedInvoiceId },
      orderBy: { createdAt: "desc" },
    });
    expect(deniedAudit).not.toBeNull();
    expect(JSON.stringify(deniedAudit?.metadata)).toContain("consent_denied");

    // UNKNOWN — distinct message so staff know to RECORD a decision.
    const genUnknown = await generateReq(
      request(
        `/api/admin/invoices/${unknownInvoiceId}/generate`,
        { method: "POST", body: wizardBody(unknownId) },
        authed(adminCookie),
      ),
    );
    expect(genUnknown.status).toBe(200);

    const unknownRes = await shareReq(
      request(`/api/admin/invoices/${unknownInvoiceId}/share`, { method: "POST", body: {} }, authed(adminCookie)),
    );
    expect(unknownRes.status).toBe(409);
    expect((await unknownRes.json()).error.message).toBe(
      "Messaging consent has not been recorded for this patient — record it first.",
    );
    const unknownAudit = await prisma?.auditLog.findFirst({
      where: { action: "invoice.share.denied", entityId: unknownInvoiceId },
    });
    expect(unknownAudit).not.toBeNull();
    expect(JSON.stringify(unknownAudit?.metadata)).toContain("consent_unknown");
  });

  it("mints a signed link for GRANTED consent and audits the success", async () => {
    const res = await shareReq(
      request(`/api/admin/invoices/${grantedInvoiceId}/share`, { method: "POST", body: {} }, authed(adminCookie)),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.url).toContain("/invoice/v1.");
    expect(body.url).toContain(grantedInvoiceId);
    expect(body.waUrl.startsWith("https://wa.me/")).toBe(true);
    expect(decodeURIComponent(body.waUrl)).toContain(grantedInvoiceNumber);
    expect(body.message).toContain(grantedInvoiceNumber);
    expect(body.message).toContain("You can view it securely here:");
    expect(new Date(body.expiresAt).getTime()).toBeGreaterThan(Date.now());

    const audit = await prisma?.auditLog.findFirst({
      where: { action: "invoice.share", entityId: grantedInvoiceId },
    });
    expect(audit).not.toBeNull();

    // Unknown invoice → 404.
    const missing = await shareReq(
      request("/api/admin/invoices/nope/share", { method: "POST", body: {} }, authed(adminCookie)),
    );
    expect(missing.status).toBe(404);
  });

  it("refuses to share drafts and void invoices", async () => {
    // A fresh draft (the granted invoice is already generated).
    const fresh = await saveDraft(wizardBody(grantedId));
    expect(fresh.status).toBe(201);
    const freshId = (await fresh.json()).invoice.id;

    const draftShare = await shareReq(
      request(`/api/admin/invoices/${freshId}/share`, { method: "POST", body: {} }, authed(adminCookie)),
    );
    expect(draftShare.status).toBe(409);
    expect((await draftShare.json()).error.message).toContain("Generate the invoice before sharing");

    // Void it, then sharing must still be refused.
    const voided = await invoicePatchReq(
      request(
        `/api/admin/invoices/${freshId}`,
        { method: "PATCH", body: { action: "void" } },
        authed(adminCookie),
      ),
    );
    expect(voided.status).toBe(200);

    const voidShare = await shareReq(
      request(`/api/admin/invoices/${freshId}/share`, { method: "POST", body: {} }, authed(adminCookie)),
    );
    expect(voidShare.status).toBe(409);
    expect((await voidShare.json()).error.message).toContain("void invoice cannot be shared");
  });

  it("401s without a session and 403s STAFF on share + draft", async () => {
    const cases = [
      { path: `/api/admin/invoices/${grantedInvoiceId}/share`, call: shareReq },
      { path: `/api/admin/invoices/${grantedInvoiceId}/draft`, call: draftReq },
    ];
    for (const { path, call } of cases) {
      expect((await call(request(path, { method: "POST", body: {} }))).status).toBe(401);
      expect(
        (await call(request(path, { method: "POST", body: {} }, authed(staffCookie)))).status,
      ).toBe(403);
    }
  });

  /* ---------------- public token routes ---------------- */

  it("renders the public invoice page for a valid token only", async () => {
    const secret = getSessionSecret();
    expect(secret).toBeTruthy();
    const now = Math.floor(Date.now() / 1000);
    const valid = mintInvoiceShareToken(grantedInvoiceId, now + INVOICE_SHARE_TTL_SECONDS, secret as string);
    const expired = mintInvoiceShareToken(grantedInvoiceId, now - 10, secret as string);
    // Flip one signature byte — the HMAC check must reject it.
    const tampered =
      valid.slice(0, -1) + (valid.endsWith("A") ? "B" : "A");

    const validTree = await InvoicePage({ params: Promise.resolve({ token: valid }) });
    const validText = jsxText(validTree);
    expect(validText).toContain(grantedInvoiceNumber);
    expect(validText).toContain("Kavya Rao");
    expect(validText).not.toContain("no longer valid");

    const expiredText = jsxText(await InvoicePage({ params: Promise.resolve({ token: expired }) }));
    expect(expiredText).toContain("This link is no longer valid");
    expect(expiredText).not.toContain(grantedInvoiceNumber); // never leak the id/number

    const tamperedText = jsxText(await InvoicePage({ params: Promise.resolve({ token: tampered }) }));
    expect(tamperedText).toContain("This link is no longer valid");
    expect(tamperedText).not.toContain(grantedInvoiceNumber);
  });

  it("serves the public PDF for a valid token, 404 otherwise", async () => {
    const secret = getSessionSecret();
    const now = Math.floor(Date.now() / 1000);
    const valid = mintInvoiceShareToken(grantedInvoiceId, now + INVOICE_SHARE_TTL_SECONDS, secret as string);
    const expired = mintInvoiceShareToken(grantedInvoiceId, now - 10, secret as string);
    const tampered = valid.slice(0, -1) + (valid.endsWith("A") ? "B" : "A");

    const ok = await publicPdfReq(valid);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("application/pdf");
    expect(ok.headers.get("cache-control")).toBe("no-store");
    const bytes = Buffer.from(await ok.arrayBuffer());
    expect(bytes.subarray(0, 5).toString("latin1")).toBe("%PDF-");

    expect((await publicPdfReq(expired)).status).toBe(404);
    expect((await publicPdfReq(tampered)).status).toBe(404);
    expect((await publicPdfReq("v1.nope.x.y")).status).toBe(404);
  });
});
