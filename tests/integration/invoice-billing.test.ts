/**
 * Modules 2–4 + 6 integration tests — the advanced billing wizard:
 * draft creation with server-computed totals, the one-invoice-per-sample
 * guard, generate (DRAFT → UNPAID with a full recompute) and invoice
 * history — against a REAL PostgreSQL database (no network).
 *
 * Covers:
 *  - POST /api/admin/invoices (save as draft): 201, status DRAFT,
 *    TGD-YYYY-NNNN reserved at draft save, subtotal/discount/previous
 *    outstanding/grand total ALL server-computed (a client-sent total is
 *    rejected by the strict schema), lab snapshots on the items and an
 *    `invoice.draft` audit row
 *  - Duplicate billing: a second invoice claiming the same labWorkId →
 *    409; GET eligible-lab-work splits samples into eligible/invoiced;
 *    passing the draft's own invoiceId restores its claims as `eligible`
 *    with their saved quantity/price
 *  - POST /api/admin/invoices/[id]/generate: 200 UNPAID with items
 *    replaced and totals recomputed (the discount changes between draft
 *    and generate to prove it), 409 for non-drafts / patient mismatch,
 *    404 unknown id
 *  - GET /api/admin/invoices history: search by number and patient
 *    name, DRAFT status filter, totalPaise asc/desc, pageSize=1
 *    pagination, from > to → 400
 *  - Authorization: 401 no session / 403 STAFF everywhere, 405 + Allow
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

import { GET as doctorsGet, POST as doctorsPost } from "@/app/api/admin/doctors/route";
import {
  DELETE as invoicesDelete,
  GET as invoicesGet,
  POST as invoicesPost,
} from "@/app/api/admin/invoices/route";
import { GET as eligibleGet } from "@/app/api/admin/invoices/eligible-lab-work/route";
import { GET as invoiceGet } from "@/app/api/admin/invoices/[id]/route";
import { POST as generatePost } from "@/app/api/admin/invoices/[id]/generate/route";
import { POST as samplesPost } from "@/app/api/admin/lab/samples/route";
import { POST as legacyInvoicePost } from "@/app/api/admin/patients/[id]/invoices/route";
import { hashPassword } from "@/lib/server/auth";
import { getPrisma } from "@/lib/server/db";

import { authed, login, makeRequest, routeCtx, wipeAllData } from "./dental-helpers";

const prisma = getPrisma();
const describeDb = prisma ? describe : describe.skip;

let ipSeq = 800;
function nextIp(): string {
  ipSeq += 1;
  return `10.99.0.${ipSeq % 250}`;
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
const invoicesGetReq = (req: NextRequest) => invoicesGet(req);
const invoicesPostReq = (req: NextRequest) => invoicesPost(req);
const eligibleReq = (req: NextRequest) => eligibleGet(req);
const invoiceDetailReq = (req: NextRequest) => invoiceGet(req, routeCtx(req.nextUrl.pathname));
const generateReq = (req: NextRequest) => generatePost(req, routeCtx(req.nextUrl.pathname));

describeDb("Invoice wizard: draft → generate → history (real PostgreSQL)", () => {
  let adminCookie = "";
  let staffCookie = "";
  let patientAId = "";
  let patientBId = "";
  let sampleOneId = "";
  let sampleTwoId = "";
  let priorInvoiceNumber = "";
  let draftId = "";
  let draftNumber = "";

  /** Wizard payload helper — lab lines are explicit per call. */
  function wizardBody(patientId: string, overrides: Record<string, unknown> = {}) {
    return {
      patientId,
      invoiceDate: "2026-06-05",
      dentistItems: [{ description: "Consultation", quantity: 2, unitPricePaise: 2_500 }],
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
    const password = "invoice-wizard-test-pw-123";
    await prisma.staff.create({
      data: {
        email: `admin-wizard-${suffix}@example.test`,
        fullName: "Admin WizardTest",
        passwordHash: await hashPassword(password),
        role: "ADMIN",
        active: true,
      },
    });
    await prisma.staff.create({
      data: {
        email: `staff-wizard-${suffix}@example.test`,
        fullName: "Staff WizardTest",
        passwordHash: await hashPassword(password),
        role: "STAFF",
        active: true,
      },
    });
    adminCookie = await login(`admin-wizard-${suffix}@example.test`, password, nextIp());
    staffCookie = await login(`staff-wizard-${suffix}@example.test`, password, nextIp());

    const patientA = await prisma.patient.create({
      data: { fullName: "Meera Iyer", phone: "9845010101" },
    });
    patientAId = patientA.id;
    const patientB = await prisma.patient.create({
      data: { fullName: "Rohan Gupta", phone: "9845020202" },
    });
    patientBId = patientB.id;

    // Two billable samples for patient A (Module 1 route).
    const one = await samplesPost(
      request(
        "/api/admin/lab/samples",
        {
          method: "POST",
          body: {
            patientId: patientAId,
            labName: "Precision Dental Lab",
            instructions: "Zirconia crown 36 — shade A2",
            dateSent: "2026-06-01",
            toothNumber: "36",
            costPaise: 150_000,
          },
        },
        authed(adminCookie),
      ),
    );
    expect(one.status).toBe(201);
    const oneBody = await one.json();
    sampleOneId = oneBody.sample.id;
    expect(oneBody.sample.sampleId).toMatch(/^LAB-2026-\d{4}$/);

    const two = await samplesPost(
      request(
        "/api/admin/lab/samples",
        {
          method: "POST",
          body: {
            patientId: patientAId,
            labName: "City Dental Lab",
            instructions: "Denture reline",
            dateSent: "2026-06-02",
            costPaise: 50_000,
          },
        },
        authed(adminCookie),
      ),
    );
    expect(two.status).toBe(201);
    const twoBody = await two.json();
    sampleTwoId = twoBody.sample.id;

    // A PRIOR unpaid invoice → the patient's other-invoice balance that
    // the wizard must snapshot as previousOutstandingPaise.
    const prior = await legacyInvoicePost(
      request(
        `/api/admin/patients/${patientAId}/invoices`,
        {
          method: "POST",
          body: {
            invoiceDate: "2026-06-01",
            items: [{ description: "Scaling", quantity: 1, unitPricePaise: 10_000 }],
          },
        },
        authed(adminCookie),
      ),
      { params: Promise.resolve({ id: patientAId }) },
    );
    expect(prior.status).toBe(201);
    const priorBody = await prior.json();
    expect(priorBody.invoice.status).toBe("UNPAID");
    expect(priorBody.invoice.totalPaise).toBe(10_000);
    priorInvoiceNumber = priorBody.invoice.invoiceNumber;
    expect(priorInvoiceNumber).toBe("TGD-2026-0001");
  });

  afterAll(async () => {
    if (!prisma) return;
    await wipeAllData(prisma);
  });

  /* ---------------- save as draft ---------------- */

  it("saves a draft with server-computed totals and a reserved number", async () => {
    const response = await saveDraft(
      wizardBody(patientAId, {
        labItems: [{ labWorkId: sampleOneId, quantity: 1, unitPricePaise: 150_000 }],
        discountType: "PERCENT",
        discountValue: 1_000, // 10% of 155000 = 15500
      }),
    );
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const { invoice } = await response.json();

    expect(invoice.status).toBe("DRAFT");
    expect(invoice.invoiceNumber).toMatch(/^TGD-2026-\d{4}$/);
    expect(invoice.invoiceNumber).not.toBe(priorInvoiceNumber);
    draftId = invoice.id;
    draftNumber = invoice.invoiceNumber;

    // Server-computed money: 150000 (lab) + 2×2500 (dentist) = 155000,
    // −10% discount, + the patient's other-invoice balance of 10000.
    expect(invoice.subtotalPaise).toBe(155_000);
    expect(invoice.discountPaise).toBe(15_500);
    expect(invoice.discountType).toBe("PERCENT");
    expect(invoice.discountValue).toBe(1_000);
    expect(invoice.previousOutstandingPaise).toBe(10_000);
    expect(invoice.advancePaise).toBe(0);
    expect(invoice.totalPaise).toBe(149_500);
    expect(invoice.paidPaise).toBe(0);
    expect(invoice.balancePaise).toBe(149_500);

    // Lab line carries the immutable snapshots; amounts are qty × price.
    expect(invoice.items).toHaveLength(2);
    const labLine = invoice.items.find((item: { kind: string }) => item.kind === "LAB");
    expect(labLine).toMatchObject({
      kind: "LAB",
      labWorkId: sampleOneId,
      toothNumber: "36",
      labName: "Precision Dental Lab",
      quantity: 1,
      unitPricePaise: 150_000,
      amountPaise: 150_000,
    });
    expect(labLine.description).toContain("LAB-2026-");
    const dentistLine = invoice.items.find((item: { kind: string }) => item.kind === "DENTIST");
    expect(dentistLine).toMatchObject({
      kind: "DENTIST",
      labWorkId: null,
      description: "Consultation",
      quantity: 2,
      unitPricePaise: 2_500,
      amountPaise: 5_000,
    });

    const audit = await prisma!.auditLog.findFirst({
      where: { action: "invoice.draft", entityId: draftId },
      orderBy: { createdAt: "desc" },
    });
    expect(audit).not.toBeNull();
    expect((audit?.metadata as { totalPaise?: number })?.totalPaise).toBe(149_500);

    // A client-sent total cannot override the server (strict schema).
    const spoofed = await saveDraft({
      ...wizardBody(patientAId, {
        dentistItems: [{ description: "x", quantity: 1, unitPricePaise: 50_000 }],
      }),
      totalPaise: 1,
    });
    expect(spoofed.status).toBe(400);

    // Validation: zero lines / percent above 10000 bps / unknown patient.
    const zeroLines = await saveDraft({
      patientId: patientAId,
      invoiceDate: "2026-06-05",
      labItems: [],
      dentistItems: [],
    });
    expect(zeroLines.status).toBe(400);

    const overPercent = await saveDraft(
      wizardBody(patientAId, { discountType: "PERCENT", discountValue: 10_001 }),
    );
    expect(overPercent.status).toBe(400);

    const unknownPatient = await saveDraft(
      wizardBody("pat_missing", {
        dentistItems: [{ description: "x", quantity: 1, unitPricePaise: 100 }],
      }),
    );
    expect(unknownPatient.status).toBe(404);

    const noPatient = await saveDraft({
      invoiceDate: "2026-06-05",
      dentistItems: [{ description: "x", quantity: 1, unitPricePaise: 100 }],
    });
    expect(noPatient.status).toBe(400);
  });

  /* ---------------- duplicate billing guard ---------------- */

  it("blocks duplicate lab claims and reports them through eligible-lab-work", async () => {
    // The same sample on a SECOND invoice → 409 naming the first invoice.
    const duplicate = await saveDraft(
      wizardBody(patientAId, {
        labItems: [{ labWorkId: sampleOneId, quantity: 1, unitPricePaise: 150_000 }],
      }),
    );
    expect(duplicate.status).toBe(409);
    const dupBody = await duplicate.json();
    expect(dupBody.error.code).toBe("CONFLICT");
    expect(dupBody.error.message).toContain("already invoiced on");
    expect(dupBody.error.message).toContain(draftNumber);

    // The same sample TWICE in one payload → 409 too.
    const twice = await saveDraft(
      wizardBody(patientAId, {
        labItems: [
          { labWorkId: sampleTwoId, quantity: 1, unitPricePaise: 50_000 },
          { labWorkId: sampleTwoId, quantity: 1, unitPricePaise: 50_000 },
        ],
      }),
    );
    expect(twice.status).toBe(409);
    expect((await twice.json()).error.message).toContain("selected twice");

    // Another patient's sample → 409 (never silently billed elsewhere).
    const foreign = await saveDraft(
      wizardBody(patientBId, {
        labItems: [{ labWorkId: sampleOneId, quantity: 1, unitPricePaise: 150_000 }],
      }),
    );
    expect(foreign.status).toBe(409);
    expect((await foreign.json()).error.message).toContain("different patient");

    // Read side: without invoiceId the draft's claim shows as invoiced.
    const plain = await eligibleReq(
      request(
        `/api/admin/invoices/eligible-lab-work?patientId=${patientAId}`,
        {},
        authed(adminCookie),
      ),
    );
    expect(plain.status).toBe(200);
    expect(plain.headers.get("cache-control")).toBe("no-store");
    const plainBody = await plain.json();
    expect(plainBody.eligible).toHaveLength(1);
    expect(plainBody.eligible[0].labWorkId).toBe(sampleTwoId);
    expect(plainBody.eligible[0].selected).toBeNull();
    expect(plainBody.invoiced).toHaveLength(1);
    expect(plainBody.invoiced[0]).toMatchObject({
      labWorkId: sampleOneId,
      invoiceId: draftId,
      invoiceNumber: draftNumber,
      invoiceStatus: "DRAFT",
      quantity: 1,
      unitPricePaise: 150_000,
      amountPaise: 150_000,
    });

    // With the draft's own invoiceId its claims count as eligible again,
    // restored with their saved quantity/price for the wizard.
    const withDraft = await eligibleReq(
      request(
        `/api/admin/invoices/eligible-lab-work?patientId=${patientAId}&invoiceId=${draftId}`,
        {},
        authed(adminCookie),
      ),
    );
    expect(withDraft.status).toBe(200);
    const withDraftBody = await withDraft.json();
    expect(withDraftBody.invoiced).toHaveLength(0);
    expect(withDraftBody.eligible).toHaveLength(2);
    const restored = withDraftBody.eligible.find(
      (sample: { labWorkId: string }) => sample.labWorkId === sampleOneId,
    );
    expect(restored.selected).toMatchObject({ quantity: 1, unitPricePaise: 150_000 });
    expect(restored.selected.itemId).toBeTruthy();
    const untouched = withDraftBody.eligible.find(
      (sample: { labWorkId: string }) => sample.labWorkId === sampleTwoId,
    );
    expect(untouched.selected).toBeNull();

    // An unknown invoiceId simply means "no draft claims" — still 200.
    const unknownDraft = await eligibleReq(
      request(
        `/api/admin/invoices/eligible-lab-work?patientId=${patientAId}&invoiceId=inv_missing`,
        {},
        authed(adminCookie),
      ),
    );
    expect(unknownDraft.status).toBe(200);
    expect((await unknownDraft.json()).invoiced).toHaveLength(1);

    // Unknown patient → 404; missing patientId → 400.
    const unknownPatient = await eligibleReq(
      request(
        "/api/admin/invoices/eligible-lab-work?patientId=pat_missing",
        {},
        authed(adminCookie),
      ),
    );
    expect(unknownPatient.status).toBe(404);
    const noPatient = await eligibleReq(
      request("/api/admin/invoices/eligible-lab-work", {}, authed(adminCookie)),
    );
    expect(noPatient.status).toBe(400);
  });

  /* ---------------- generate ---------------- */

  it("generates a draft → UNPAID with items replaced and totals recomputed", async () => {
    const before = await invoiceDetailReq(
      request(`/api/admin/invoices/${draftId}`, {}, authed(adminCookie)),
    );
    const beforeBody = await before.json();
    expect(beforeBody.invoice.status).toBe("DRAFT");
    expect(beforeBody.invoice.discountPaise).toBe(15_500);

    // Re-generate with a DIFFERENT discount (FIXED 20000) and an extra
    // dentist line — proves every total is recomputed at this moment.
    const response = await generateReq(
      request(
        `/api/admin/invoices/${draftId}/generate`,
        {
          method: "POST",
          body: wizardBody(patientAId, {
            labItems: [{ labWorkId: sampleOneId, quantity: 1, unitPricePaise: 150_000 }],
            discountType: "FIXED",
            discountValue: 20_000,
            dentistItems: [{ description: "Consultation", quantity: 3, unitPricePaise: 2_500 }],
          }),
        },
        authed(adminCookie),
      ),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const { invoice } = await response.json();

    expect(invoice.status).toBe("UNPAID");
    expect(invoice.invoiceNumber).toBe(draftNumber); // number survives
    expect(invoice.subtotalPaise).toBe(157_500); // 150000 + 3×2500
    expect(invoice.discountPaise).toBe(20_000); // FIXED, re-applied
    expect(invoice.previousOutstandingPaise).toBe(10_000); // prior invoice only
    expect(invoice.totalPaise).toBe(147_500); // 157500 − 20000 + 10000
    expect(invoice.paidPaise).toBe(0);

    // Items were REPLACED atomically (same claims, new quantities).
    expect(invoice.items).toHaveLength(2);
    const dentistLine = invoice.items.find((item: { kind: string }) => item.kind === "DENTIST");
    expect(dentistLine).toMatchObject({ quantity: 3, amountPaise: 7_500 });
    const labLine = invoice.items.find((item: { kind: string }) => item.kind === "LAB");
    expect(labLine.labWorkId).toBe(sampleOneId);

    const audit = await prisma!.auditLog.findFirst({
      where: { action: "invoice.generate", entityId: draftId },
      orderBy: { createdAt: "desc" },
    });
    expect(audit).not.toBeNull();
    expect((audit?.metadata as { totalPaise?: number })?.totalPaise).toBe(147_500);

    // Only DRAFTs can be generated.
    const notDraft = await generateReq(
      request(
        `/api/admin/invoices/${draftId}/generate`,
        { method: "POST", body: wizardBody(patientAId) },
        authed(adminCookie),
      ),
    );
    expect(notDraft.status).toBe(409);
    expect((await notDraft.json()).error.message).toContain("Only draft invoices");

    // A draft of ANOTHER patient cannot be generated with this payload.
    const priorList = await invoicesGetReq(
      request(`/api/admin/invoices?q=${priorInvoiceNumber}`, {}, authed(adminCookie)),
    );
    const priorId = (await priorList.json()).invoices[0].id;
    const mismatch = await generateReq(
      request(
        `/api/admin/invoices/${priorId}/generate`,
        { method: "POST", body: wizardBody(patientAId) },
        authed(adminCookie),
      ),
    );
    expect(mismatch.status).toBe(409);

    const wrongPatient = await generateReq(
      request(
        `/api/admin/invoices/${draftId}/generate`,
        {
          method: "POST",
          body: wizardBody(patientBId, {
            dentistItems: [{ description: "x", quantity: 1, unitPricePaise: 100 }],
          }),
        },
        authed(adminCookie),
      ),
    );
    expect(wrongPatient.status).toBe(409);

    const unknown = await generateReq(
      request(
        "/api/admin/invoices/inv_missing/generate",
        { method: "POST", body: wizardBody(patientAId) },
        authed(adminCookie),
      ),
    );
    expect(unknown.status).toBe(404);
  });

  /* ---------------- history ---------------- */

  it("searches, filters, sorts and paginates invoice history", async () => {
    // Two more drafts (patient B) so the table has 4 rows with distinct
    // totals: 10000 (prior) < 20000 < 50000 < 147500 (draft → generate).
    const draftTwo = await saveDraft(
      wizardBody(patientBId, {
        invoiceDate: "2026-06-10",
        dentistItems: [{ description: "RCT 36", quantity: 1, unitPricePaise: 50_000 }],
      }),
    );
    expect(draftTwo.status).toBe(201);
    const draftTwoId = (await draftTwo.json()).invoice.id;

    const draftThree = await saveDraft(
      wizardBody(patientBId, {
        invoiceDate: "2026-06-11",
        dentistItems: [{ description: "Cleaning", quantity: 1, unitPricePaise: 20_000 }],
      }),
    );
    expect(draftThree.status).toBe(201);
    const draftThreeId = (await draftThree.json()).invoice.id;

    // Search by invoice number → exactly that invoice.
    const byNumber = await invoicesGetReq(
      request(`/api/admin/invoices?q=${draftNumber}`, {}, authed(adminCookie)),
    );
    expect(byNumber.status).toBe(200);
    expect(byNumber.headers.get("cache-control")).toBe("no-store");
    const byNumberBody = await byNumber.json();
    expect(byNumberBody.invoices).toHaveLength(1);
    expect(byNumberBody.invoices[0].invoiceNumber).toBe(draftNumber);

    // Search by patient name → all of that patient's invoices.
    const byName = await invoicesGetReq(
      request("/api/admin/invoices?q=rohan", {}, authed(adminCookie)),
    );
    const byNameBody = await byName.json();
    expect(byNameBody.invoices).toHaveLength(2);
    expect(
      byNameBody.invoices.every((row: { patientName: string }) => row.patientName === "Rohan Gupta"),
    ).toBe(true);

    // Status filter incl. DRAFT.
    const drafts = await invoicesGetReq(
      request("/api/admin/invoices?status=DRAFT", {}, authed(adminCookie)),
    );
    const draftsBody = await drafts.json();
    expect(draftsBody.invoices).toHaveLength(2);
    expect(
      draftsBody.invoices.map((row: { id: string }) => row.id).sort(),
    ).toEqual([draftTwoId, draftThreeId].sort());

    const unpaid = await invoicesGetReq(
      request("/api/admin/invoices?status=UNPAID", {}, authed(adminCookie)),
    );
    expect((await unpaid.json()).invoices).toHaveLength(2);

    // Sort by totalPaise ascending / descending.
    const asc = await invoicesGetReq(
      request("/api/admin/invoices?sort=totalPaise&dir=asc", {}, authed(adminCookie)),
    );
    const ascTotals = (await asc.json()).invoices.map(
      (row: { totalPaise: number }) => row.totalPaise,
    );
    expect(ascTotals).toEqual([10_000, 20_000, 50_000, 147_500]);

    const desc = await invoicesGetReq(
      request("/api/admin/invoices?sort=totalPaise&dir=desc", {}, authed(adminCookie)),
    );
    const descTotals = (await desc.json()).invoices.map(
      (row: { totalPaise: number }) => row.totalPaise,
    );
    expect(descTotals).toEqual([...ascTotals].reverse());

    // Pagination: pageSize=1 → 4 pages over 4 invoices.
    const paged = await invoicesGetReq(
      request("/api/admin/invoices?page=1&pageSize=1", {}, authed(adminCookie)),
    );
    const pagedBody = await paged.json();
    expect(pagedBody.invoices).toHaveLength(1);
    expect(pagedBody.pagination).toMatchObject({ page: 1, pageSize: 1, total: 4, totalPages: 4 });

    // from > to → 400.
    const backwards = await invoicesGetReq(
      request("/api/admin/invoices?from=2026-06-30&to=2026-06-01", {}, authed(adminCookie)),
    );
    expect(backwards.status).toBe(400);
  });

  /* ---------------- authorization + methods ---------------- */

  it("401s without a session, 403s STAFF, 405s wrong methods everywhere", async () => {
    const body = wizardBody(patientAId, {
      dentistItems: [{ description: "x", quantity: 1, unitPricePaise: 100 }],
    });

    // Collection.
    expect((await invoicesGetReq(request("/api/admin/invoices"))).status).toBe(401);
    expect(
      (await invoicesGetReq(request("/api/admin/invoices", {}, authed(staffCookie)))).status,
    ).toBe(403);
    expect((await invoicesPostReq(request("/api/admin/invoices", { method: "POST", body }))).status).toBe(
      401,
    );
    expect(
      (
        await invoicesPostReq(
          request("/api/admin/invoices", { method: "POST", body }, authed(staffCookie)),
        )
      ).status,
    ).toBe(403);
    expect((await invoicesDelete()).status).toBe(405);
    expect((await invoicesDelete()).headers.get("allow")).toBe("GET, POST");

    // Eligible lab work.
    expect(
      (await eligibleReq(request("/api/admin/invoices/eligible-lab-work?patientId=p"))).status,
    ).toBe(401);
    expect(
      (
        await eligibleReq(
          request("/api/admin/invoices/eligible-lab-work?patientId=p", {}, authed(staffCookie)),
        )
      ).status,
    ).toBe(403);

    // Generate.
    expect(
      (
        await generateReq(
          request("/api/admin/invoices/x/generate", { method: "POST", body }),
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await generateReq(
          request("/api/admin/invoices/x/generate", { method: "POST", body }, authed(staffCookie)),
        )
      ).status,
    ).toBe(403);

    // Doctors option list.
    expect((await doctorsGet(request("/api/admin/doctors"))).status).toBe(401);
    expect((await doctorsGet(request("/api/admin/doctors", {}, authed(staffCookie)))).status).toBe(403);
    expect((await doctorsPost()).status).toBe(405);
    expect((await doctorsPost()).headers.get("allow")).toBe("GET");
  });
});
