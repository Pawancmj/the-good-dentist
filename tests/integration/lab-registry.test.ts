/**
 * Module 1 integration tests — laboratory registry, sample ids, the
 * receivedOn ⇔ RECEIVED invariant, the immutable expense ledger and the
 * lab dashboard, against a REAL PostgreSQL database (no network).
 *
 * Covers:
 *  - POST /api/admin/lab/samples: 201 with a server-allocated
 *    LAB-YYYY-NNNN id (0001 → 0002 after the fixture resets the
 *    counter), 400 validation, 404 unknown patient
 *  - PATCH /api/admin/lab-work/[id]: entering receivedOn flips the
 *    sample to RECEIVED with an appended history row, clearing it
 *    reverts to PENDING (per spec), and a manual status change while a
 *    received date is set → 409 "Clear the received date before
 *    changing this sample's status."
 *  - Lab registry: create, case-insensitive duplicate → 409, rename /
 *    activate / deactivate, deactivated lab blocks new samples (409),
 *    unknown lab → 404, DELETE only when unused (409 otherwise with
 *    "Deactivate it instead."), active-first listing with sampleCount
 *  - Lab payments: create → 201, exact duplicate → 409, different
 *    reference allowed, no PATCH/DELETE route exists (fs + 405 on the
 *    collection), GET filters + filtered totalPaise
 *  - Dashboard: exact pending/received partition (pending + received =
 *    total), totalExpensesPaise = Σ ledger, per-lab rows
 *  - Authorization: 401 no session / 403 STAFF on every endpoint,
 *    405 + Allow headers on wrong methods
 *
 * Gating + disposable-DB assumption identical to the other suites: the
 * suite WIPES all dental + booking + auth + lab rows — never point it
 * at production.
 */

import "dotenv/config";

if (process.env.TEST_DATABASE_URL) {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
}

// Refuse — loudly, before any query runs — to touch anything that is not a
// disposable database (see tests/integration/db-guard.ts).
import { assertDisposableDatabase } from "./db-guard";
assertDisposableDatabase(process.env.DATABASE_URL);

import { existsSync } from "node:fs";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NextRequest } from "next/server";

import { GET as doctorsGet, POST as doctorsPost } from "@/app/api/admin/doctors/route";
import { GET as labDashboardGet } from "@/app/api/admin/lab/dashboard/route";
import {
  DELETE as labPaymentsDelete,
  GET as labPaymentsGet,
  POST as labPaymentsPost,
} from "@/app/api/admin/lab/payments/route";
import {
  DELETE as labSamplesDelete,
  GET as labSamplesGet,
  POST as labSamplesPost,
} from "@/app/api/admin/lab/samples/route";
import {
  DELETE as labWorkDelete,
  GET as labWorkGet,
  PATCH as labWorkPatch,
} from "@/app/api/admin/lab-work/[id]/route";
import {
  DELETE as labsDelete,
  GET as labsGet,
  POST as labsPost,
} from "@/app/api/admin/laboratories/route";
import {
  DELETE as labIdDelete,
  GET as labIdGet,
  PATCH as labIdPatch,
} from "@/app/api/admin/laboratories/[id]/route";
import { hashPassword } from "@/lib/server/auth";
import { getPrisma } from "@/lib/server/db";

import { authed, login, makeRequest, routeCtx, wipeAllData } from "./dental-helpers";

const prisma = getPrisma();
const describeDb = prisma ? describe : describe.skip;

let ipSeq = 800;
function nextIp(): string {
  ipSeq += 1;
  return `10.98.0.${ipSeq % 250}`;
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
 * the wrong-method / collection handlers take no arguments at all. */
const samplesGetReq = (req: NextRequest) => labSamplesGet(req);
const samplesPostReq = (req: NextRequest) => labSamplesPost(req);
const labPatchReq = (req: NextRequest) => labWorkPatch(req, routeCtx(req.nextUrl.pathname));
const labsGetReq = (req: NextRequest) => labsGet(req);
const labsPostReq = (req: NextRequest) => labsPost(req);
const labIdPatchReq = (req: NextRequest) => labIdPatch(req, routeCtx(req.nextUrl.pathname));
const labIdDeleteReq = (req: NextRequest) => labIdDelete(req, routeCtx(req.nextUrl.pathname));
const paymentsGetReq = (req: NextRequest) => labPaymentsGet(req);
const paymentsPostReq = (req: NextRequest) => labPaymentsPost(req);
const dashboardGetReq = (req: NextRequest) => labDashboardGet(req);

describeDb("Laboratory registry + lab dashboard (real PostgreSQL)", () => {
  let adminCookie = "";
  let staffCookie = "";
  let patientId = "";
  let firstSampleId = "";
  /** The sample linked to shivprasadId (registry snapshot test). */
  let linkedSampleId = "";
  let shivprasadId = "";
  let cityId = "";
  let tempPayLabId = "";
  let sampleOneDbId = "";
  let sampleTwoDbId = "";

  /** Creates a sample through the real route and returns its body. */
  async function createSample(
    body: Record<string, unknown>,
    cookie: string = adminCookie,
  ): Promise<{ status: number; sample: Record<string, unknown> }> {
    const response = await samplesPostReq(
      request("/api/admin/lab/samples", { method: "POST", body }, authed(cookie)),
    );
    const json = await response.json();
    return { status: response.status, sample: json.sample ?? json };
  }

  function patchSample(id: string, body: Record<string, unknown>, cookie: string = adminCookie) {
    return labPatchReq(
      request(`/api/admin/lab-work/${id}`, { method: "PATCH", body }, authed(cookie)),
    );
  }

  function createLab(name: string, cookie: string = adminCookie) {
    return labsPostReq(
      request("/api/admin/laboratories", { method: "POST", body: { name } }, authed(cookie)),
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
    const password = "lab-registry-test-pw-123";
    await prisma.staff.create({
      data: {
        email: `admin-labreg-${suffix}@example.test`,
        fullName: "Admin LabRegistry",
        passwordHash: await hashPassword(password),
        role: "ADMIN",
        active: true,
      },
    });
    await prisma.staff.create({
      data: {
        email: `staff-labreg-${suffix}@example.test`,
        fullName: "Staff LabRegistry",
        passwordHash: await hashPassword(password),
        role: "STAFF",
        active: true,
      },
    });
    adminCookie = await login(`admin-labreg-${suffix}@example.test`, password, nextIp());
    staffCookie = await login(`staff-labreg-${suffix}@example.test`, password, nextIp());

    const patient = await prisma.patient.create({
      data: { fullName: "Sunita Rao", phone: "9845001122" },
    });
    patientId = patient.id;
  });

  afterAll(async () => {
    if (!prisma) return;
    await wipeAllData(prisma);
  });

  /* ---------------- sample id allocation ---------------- */

  it("allocates sequential LAB-YYYY-NNNN sample ids inside the create transaction", async () => {
    // Deterministic fixture: no counter rows → the first sample is 0001.
    await prisma!.labSampleCounter.deleteMany({});

    const first = await createSample({
      patientId,
      labName: "Precision Dental Lab",
      instructions: "Zirconia crown 36 — shade A2",
      dateSent: "2026-05-01",
      toothNumber: "36",
      costPaise: 150_000,
    });
    expect(first.status).toBe(201);
    expect(first.sample.sampleId).toBe("LAB-2026-0001");
    expect(first.sample.status).toBe("PENDING");
    expect(first.sample.receivedOn).toBeNull();
    expect(first.sample.history).toHaveLength(1);
    expect((first.sample.history as { to: string }[])[0]).toMatchObject({
      from: null,
      to: "PENDING",
      note: "Order created",
    });
    firstSampleId = first.sample.sampleId as string;
    sampleOneDbId = first.sample.id as string;

    const second = await createSample({
      patientId,
      labName: "Precision Dental Lab",
      instructions: "Denture reline",
      dateSent: "2026-05-01",
    });
    expect(second.status).toBe(201);
    expect(second.sample.sampleId).toBe("LAB-2026-0002");
    // The id differs AND increments — no reuse of0001.
    expect(second.sample.sampleId).not.toBe(firstSampleId);
    sampleTwoDbId = second.sample.id as string;

    const audit = await prisma!.auditLog.findFirst({
      where: { action: "labwork.create", entityId: sampleTwoDbId },
      orderBy: { createdAt: "desc" },
    });
    expect(audit).not.toBeNull();
    expect((audit?.metadata as { sampleId?: string })?.sampleId).toBe("LAB-2026-0002");

    // Validation: patientId is required; an unknown patient is 404.
    const missingPatient = await createSample({
      labName: "L",
      instructions: "i",
      dateSent: "2026-05-01",
    });
    expect(missingPatient.status).toBe(400);

    const unknownPatient = await createSample({
      patientId: "pat_does_not_exist",
      labName: "L",
      instructions: "i",
      dateSent: "2026-05-01",
    });
    expect(unknownPatient.status).toBe(404);
  });

  /* ---------------- receivedOn ⇔ RECEIVED invariant ---------------- */

  it("flips to RECEIVED on a received date, refuses status changes while set, reverts to PENDING", async () => {
    // Entering a received date derives RECEIVED and appends history.
    const received = await patchSample(sampleOneDbId, { receivedOn: "2026-05-10" });
    expect(received.status).toBe(200);
    let body = await received.json();
    expect(body.labWork.status).toBe("RECEIVED");
    expect(body.labWork.receivedOn).toBe("2026-05-10");
    expect(body.labWork.history).toHaveLength(2);
    expect(body.labWork.history[0]).toMatchObject({
      from: "PENDING",
      to: "RECEIVED",
      note: "Received on 2026-05-10",
    });

    // Invariant: a manual status change cannot disagree with the date.
    const blocked = await patchSample(sampleOneDbId, { status: "COMPLETED" });
    expect(blocked.status).toBe(409);
    const blockedBody = await blocked.json();
    expect(blockedBody.error.code).toBe("CONFLICT");
    expect(blockedBody.error.message).toBe(
      "Clear the received date before changing this sample's status.",
    );
    // Nothing changed — status is still RECEIVED.
    const still = await patchSample(sampleOneDbId, { notes: "unchanged" });
    expect((await still.json()).labWork.status).toBe("RECEIVED");

    // Clearing the date reverts to PENDING (per spec) with a history row.
    const cleared = await patchSample(sampleOneDbId, { receivedOn: null });
    expect(cleared.status).toBe(200);
    body = await cleared.json();
    expect(body.labWork.status).toBe("PENDING");
    expect(body.labWork.receivedOn).toBeNull();
    expect(body.labWork.history).toHaveLength(3);
    expect(body.labWork.history[0]).toMatchObject({
      from: "RECEIVED",
      to: "PENDING",
      note: "Received date cleared",
    });

    // History is append-only: the original "Order created" row survives.
    expect(body.labWork.history[2]).toMatchObject({ from: null, to: "PENDING" });

    const audit = await prisma!.auditLog.findFirst({
      where: { action: "labwork.update", entityId: sampleOneDbId },
      orderBy: { createdAt: "desc" },
    });
    expect(audit).not.toBeNull();
  });

  /* ---------------- laboratory registry ---------------- */

  it("creates labs, rejects case-insensitive duplicates, renames and deactivates", async () => {
    const created = await createLab("Shivprasad Lab");
    expect(created.status).toBe(201);
    const lab = (await created.json()).laboratory;
    expect(lab).toMatchObject({ name: "Shivprasad Lab", active: true, sampleCount: 0 });
    shivprasadId = lab.id;

    const audit = await prisma!.auditLog.findFirst({
      where: { action: "laboratory.create", entityId: shivprasadId },
      orderBy: { createdAt: "desc" },
    });
    expect(audit).not.toBeNull();

    // Case-insensitive duplicate → 409 with a field error.
    const duplicate = await createLab("SHIVPRASAD LAB");
    expect(duplicate.status).toBe(409);
    const dupBody = await duplicate.json();
    expect(dupBody.error.code).toBe("CONFLICT");
    expect(dupBody.error.fields.name).toBeTruthy();

    const city = await createLab("City Dental Lab");
    expect(city.status).toBe(201);
    cityId = (await city.json()).laboratory.id;

    // Rename…
    const renamed = await labIdPatchReq(
      request(
        `/api/admin/laboratories/${shivprasadId}`,
        { method: "PATCH", body: { name: "Shivprasad Dental Lab", contact: "080 4000 2222" } },
        authed(adminCookie),
      ),
    );
    expect(renamed.status).toBe(200);
    expect((await renamed.json()).laboratory).toMatchObject({
      name: "Shivprasad Dental Lab",
      contact: "080 4000 2222",
      active: true,
    });

    // …but not onto another lab's name (still case-insensitive).
    const collide = await labIdPatchReq(
      request(
        `/api/admin/laboratories/${cityId}`,
        { method: "PATCH", body: { name: "SHIVPRASAD DENTAL LAB" } },
        authed(adminCookie),
      ),
    );
    expect(collide.status).toBe(409);

    // Deactivate.
    const deactivated = await labIdPatchReq(
      request(
        `/api/admin/laboratories/${cityId}`,
        { method: "PATCH", body: { active: false } },
        authed(adminCookie),
      ),
    );
    expect(deactivated.status).toBe(200);
    expect((await deactivated.json()).laboratory.active).toBe(false);

    // Listing: active first, then alphabetical, each with its sampleCount.
    const list = await labsGetReq(request("/api/admin/laboratories", {}, authed(adminCookie)));
    expect(list.status).toBe(200);
    expect(list.headers.get("cache-control")).toBe("no-store");
    const { laboratories } = await list.json();
    expect(laboratories).toHaveLength(2);
    expect(laboratories[0]).toMatchObject({ id: shivprasadId, active: true, sampleCount: 0 });
    expect(laboratories[1]).toMatchObject({ id: cityId, active: false, sampleCount: 0 });

    // A linked sample bumps sampleCount and the registry name wins the
    // snapshot (the client-sent labName can never disagree).
    const linked = await createSample({
      patientId,
      labId: shivprasadId,
      labName: "Client sent a stale name",
      instructions: "Bridge 11,12",
      dateSent: "2026-05-02",
      toothNumber: "11,12",
    });
    expect(linked.status).toBe(201);
    expect(linked.sample.labId).toBe(shivprasadId);
    expect(linked.sample.labName).toBe("Shivprasad Dental Lab");
    linkedSampleId = linked.sample.sampleId as string;

    const after = await labsGetReq(request("/api/admin/laboratories", {}, authed(adminCookie)));
    const { laboratories: refreshed } = await after.json();
    expect(refreshed[0].sampleCount).toBe(1);

    // A deactivated lab cannot receive new samples; unknown lab → 404.
    const blockedLab = await createSample({
      patientId,
      labId: cityId,
      labName: "City Dental Lab",
      instructions: "i",
      dateSent: "2026-05-02",
    });
    expect(blockedLab.status).toBe(409);
    expect((blockedLab.sample as { error?: { message: string } }).error?.message).toContain(
      "deactivated",
    );

    const unknownLab = await createSample({
      patientId,
      labId: "lab_missing",
      labName: "L",
      instructions: "i",
      dateSent: "2026-05-02",
    });
    expect(unknownLab.status).toBe(404);

    // Empty patch → 400; GET on the item route → 405.
    const emptyPatch = await labIdPatchReq(
      request(
        `/api/admin/laboratories/${shivprasadId}`,
        { method: "PATCH", body: {} },
        authed(adminCookie),
      ),
    );
    expect(emptyPatch.status).toBe(400);
    expect((await labIdGet()).status).toBe(405);
    expect((await labIdGet()).headers.get("allow")).toBe("PATCH, DELETE");
  });

  /* ---------------- delete rules ---------------- */

  it("deletes only unused laboratories — history is 409 with deactivation guidance", async () => {
    // Samples reference the lab → never delete.
    const withSamples = await labIdDeleteReq(
      request(`/api/admin/laboratories/${shivprasadId}`, { method: "DELETE" }, authed(adminCookie)),
    );
    expect(withSamples.status).toBe(409);
    const withSamplesBody = await withSamples.json();
    expect(withSamplesBody.error.message).toContain("Deactivate it instead.");

    // A lab with expense history is equally undeletable.
    const tempPay = await createLab("Temp Pay Lab");
    tempPayLabId = (await tempPay.json()).laboratory.id;
    const expense = await paymentsPostReq(
      request(
        "/api/admin/lab/payments",
        {
          method: "POST",
          body: {
            laboratoryId: tempPayLabId,
            paidOn: "2026-05-05",
            amountPaise: 10_000,
            method: "BANK_TRANSFER",
            reference: "NEFT-0001",
          },
        },
        authed(adminCookie),
      ),
    );
    expect(expense.status).toBe(201);

    const withPayment = await labIdDeleteReq(
      request(`/api/admin/laboratories/${tempPayLabId}`, { method: "DELETE" }, authed(adminCookie)),
    );
    expect(withPayment.status).toBe(409);
    expect((await withPayment.json()).error.message).toContain("Deactivate it instead.");

    // A never-used lab deletes cleanly — and is gone for good.
    const temp = await createLab("Temp Lab");
    const tempId = (await temp.json()).laboratory.id;
    const deleted = await labIdDeleteReq(
      request(`/api/admin/laboratories/${tempId}`, { method: "DELETE" }, authed(adminCookie)),
    );
    expect(deleted.status).toBe(200);
    expect((await deleted.json()).ok).toBe(true);

    const list = await labsGetReq(request("/api/admin/laboratories", {}, authed(adminCookie)));
    const { laboratories } = await list.json();
    expect(laboratories.find((lab: { id: string }) => lab.id === tempId)).toBeUndefined();

    const again = await labIdDeleteReq(
      request(`/api/admin/laboratories/${tempId}`, { method: "DELETE" }, authed(adminCookie)),
    );
    expect(again.status).toBe(404);

    const deleteAudit = await prisma!.auditLog.findFirst({
      where: { action: "laboratory.delete", entityId: tempId },
      orderBy: { createdAt: "desc" },
    });
    expect(deleteAudit).not.toBeNull();
  });

  /* ---------------- expense ledger ---------------- */

  it("records immutable lab expenses: dedupe 409, distinct reference allowed, filtered totals", async () => {
    const base = {
      laboratoryId: shivprasadId,
      paidOn: "2026-05-02",
      amountPaise: 50_000,
      method: "UPI",
    };

    const first = await paymentsPostReq(
      request(
        "/api/admin/lab/payments",
        { method: "POST", body: { ...base, reference: "UPI-001" } },
        authed(adminCookie),
      ),
    );
    expect(first.status).toBe(201);
    expect(first.headers.get("cache-control")).toBe("no-store");
    const payment = (await first.json()).payment;
    expect(payment).toMatchObject({
      laboratoryId: shivprasadId,
      laboratoryName: "Shivprasad Dental Lab",
      paidOn: "2026-05-02",
      amountPaise: 50_000,
      method: "UPI",
      reference: "UPI-001",
      actor: "Admin LabRegistry",
    });

    const audit = await prisma!.auditLog.findFirst({
      where: { action: "laboratorypayment.create", entityId: payment.id },
      orderBy: { createdAt: "desc" },
    });
    expect(audit).not.toBeNull();

    // Exact duplicate (same lab/date/amount/method/reference) → 409.
    const duplicate = await paymentsPostReq(
      request(
        "/api/admin/lab/payments",
        { method: "POST", body: { ...base, reference: "UPI-001" } },
        authed(adminCookie),
      ),
    );
    expect(duplicate.status).toBe(409);
    expect((await duplicate.json()).error.message).toContain("already exists");

    // Same everything EXCEPT the reference → allowed.
    const distinct = await paymentsPostReq(
      request(
        "/api/admin/lab/payments",
        { method: "POST", body: { ...base, reference: "UPI-002" } },
        authed(adminCookie),
      ),
    );
    expect(distinct.status).toBe(201);

    const cash = await paymentsPostReq(
      request(
        "/api/admin/lab/payments",
        {
          method: "POST",
          body: {
            laboratoryId: shivprasadId,
            paidOn: "2026-05-03",
            amountPaise: 75_000,
            method: "CASH",
          },
        },
        authed(adminCookie),
      ),
    );
    expect(cash.status).toBe(201);

    const cityPayment = await paymentsPostReq(
      request(
        "/api/admin/lab/payments",
        {
          method: "POST",
          body: {
            laboratoryId: cityId,
            paidOn: "2026-05-04",
            amountPaise: 25_000,
            method: "CASH",
          },
        },
        authed(adminCookie),
      ),
    );
    expect(cityPayment.status).toBe(201);

    // Zero/negative amounts are validation errors, never ledger rows.
    const zero = await paymentsPostReq(
      request(
        "/api/admin/lab/payments",
        {
          method: "POST",
          body: { laboratoryId: shivprasadId, paidOn: "2026-05-02", amountPaise: 0, method: "CASH" },
        },
        authed(adminCookie),
      ),
    );
    expect(zero.status).toBe(400);

    // Unfiltered ledger: 5 rows (incl. Temp Pay Lab's NEFT), exact total.
    const all = await paymentsGetReq(request("/api/admin/lab/payments", {}, authed(adminCookie)));
    expect(all.status).toBe(200);
    const allBody = await all.json();
    expect(allBody.payments).toHaveLength(5);
    expect(allBody.totalPaise).toBe(50_000 + 50_000 + 75_000 + 25_000 + 10_000);
    expect(allBody.pagination).toMatchObject({ page: 1, total: 5 });

    // laboratoryId filter.
    const byLab = await paymentsGetReq(
      request(`/api/admin/lab/payments?laboratoryId=${shivprasadId}`, {}, authed(adminCookie)),
    );
    const byLabBody = await byLab.json();
    expect(byLabBody.payments).toHaveLength(3);
    expect(byLabBody.totalPaise).toBe(175_000);
    expect(
      byLabBody.payments.every(
        (row: { laboratoryId: string }) => row.laboratoryId === shivprasadId,
      ),
    ).toBe(true);

    // method filter.
    const byMethod = await paymentsGetReq(
      request("/api/admin/lab/payments?method=CASH", {}, authed(adminCookie)),
    );
    const byMethodBody = await byMethod.json();
    expect(byMethodBody.payments).toHaveLength(2);
    expect(byMethodBody.totalPaise).toBe(100_000);

    // Date-range filters (single day / two days) + exact filtered sums.
    const singleDay = await paymentsGetReq(
      request("/api/admin/lab/payments?from=2026-05-03&to=2026-05-03", {}, authed(adminCookie)),
    );
    const singleDayBody = await singleDay.json();
    expect(singleDayBody.payments).toHaveLength(1);
    expect(singleDayBody.totalPaise).toBe(75_000);

    const twoDays = await paymentsGetReq(
      request("/api/admin/lab/payments?from=2026-05-04&to=2026-05-05", {}, authed(adminCookie)),
    );
    const twoDaysBody = await twoDays.json();
    expect(twoDaysBody.payments).toHaveLength(2);
    expect(twoDaysBody.totalPaise).toBe(35_000);

    // from > to → 400.
    const backwards = await paymentsGetReq(
      request("/api/admin/lab/payments?from=2026-05-10&to=2026-05-01", {}, authed(adminCookie)),
    );
    expect(backwards.status).toBe(400);

    // Immutability: there is deliberately NO /api/admin/lab/payments/[id]
    // route at all (no handler to PATCH/DELETE an expense row)…
    expect(
      existsSync(path.join(process.cwd(), "app", "api", "admin", "lab", "payments", "[id]")),
    ).toBe(false);
    // …and the collection itself refuses DELETE with an Allow header.
    expect((await labPaymentsDelete()).status).toBe(405);
    expect((await labPaymentsDelete()).headers.get("allow")).toBe("GET, POST");
  });

  /* ---------------- registry search + filters ---------------- */

  it("searches by sample id or patient name and filters the registry", async () => {
    const byId = await samplesGetReq(
      request(`/api/admin/lab/samples?q=${firstSampleId}`, {}, authed(adminCookie)),
    );
    expect(byId.status).toBe(200);
    expect(byId.headers.get("cache-control")).toBe("no-store");
    const byIdBody = await byId.json();
    expect(byIdBody.samples).toHaveLength(1);
    expect(byIdBody.samples[0].sampleId).toBe(firstSampleId);

    const byName = await samplesGetReq(
      request("/api/admin/lab/samples?q=sunita", {}, authed(adminCookie)),
    );
    const byNameBody = await byName.json();
    expect(byNameBody.samples).toHaveLength(3);

    const byLab = await samplesGetReq(
      request(`/api/admin/lab/samples?labId=${shivprasadId}`, {}, authed(adminCookie)),
    );
    const byLabBody = await byLab.json();
    expect(byLabBody.samples).toHaveLength(1);
    expect(byLabBody.samples[0].sampleId).toBe(linkedSampleId);

    const byStatus = await samplesGetReq(
      request("/api/admin/lab/samples?status=RECEIVED", {}, authed(adminCookie)),
    );
    expect((await byStatus.json()).samples).toHaveLength(0);

    // Coerced pagination.
    const paged = await samplesGetReq(
      request("/api/admin/lab/samples?page=1&pageSize=1", {}, authed(adminCookie)),
    );
    const pagedBody = await paged.json();
    expect(pagedBody.samples).toHaveLength(1);
    expect(pagedBody.pagination).toMatchObject({ page: 1, pageSize: 1, total: 3 });

    // Inverted ranges → 400.
    const sentBackwards = await samplesGetReq(
      request("/api/admin/lab/samples?sentFrom=2026-05-10&sentTo=2026-05-01", {}, authed(adminCookie)),
    );
    expect(sentBackwards.status).toBe(400);
    const receivedBackwards = await samplesGetReq(
      request(
        "/api/admin/lab/samples?receivedFrom=2026-05-10&receivedTo=2026-05-01",
        {},
        authed(adminCookie),
      ),
    );
    expect(receivedBackwards.status).toBe(400);
  });

  /* ---------------- dashboard ---------------- */

  it("aggregates an exact pending/received partition with per-lab rows", async () => {
    // Fresh fixture so the numbers are exact regardless of earlier tests.
    await prisma!.labWorkStatusChange.deleteMany({});
    await prisma!.labWork.deleteMany({});
    await prisma!.laboratoryPayment.deleteMany({});

    const labA = await createLab("Dash Lab A");
    const labAId = (await labA.json()).laboratory.id;
    const labB = await createLab("Dash Lab B");
    const labBId = (await labB.json()).laboratory.id;

    // Lab A: one sample already received. Lab B: one still pending.
    const receivedSample = await createSample({
      patientId,
      labId: labAId,
      labName: "Dash Lab A",
      instructions: "Crown 36",
      dateSent: "2026-05-06",
      receivedOn: "2026-05-09",
      costPaise: 15_000,
    });
    expect(receivedSample.status).toBe(201);
    expect(receivedSample.sample.status).toBe("RECEIVED");

    const pendingSample = await createSample({
      patientId,
      labId: labBId,
      labName: "Dash Lab B",
      instructions: "Denture",
      dateSent: "2026-05-07",
      costPaise: 5_000,
    });
    expect(pendingSample.status).toBe(201);
    expect(pendingSample.sample.status).toBe("PENDING");

    const expense = await paymentsPostReq(
      request(
        "/api/admin/lab/payments",
        {
          method: "POST",
          body: {
            laboratoryId: labAId,
            paidOn: "2026-05-09",
            amountPaise: 40_000,
            method: "UPI",
            reference: "DASH-1",
          },
        },
        authed(adminCookie),
      ),
    );
    expect(expense.status).toBe(201);

    const response = await dashboardGetReq(
      request("/api/admin/lab/dashboard", {}, authed(adminCookie)),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const { dashboard } = await response.json();

    // Exact partition: every sample is pending OR received, never neither.
    expect(dashboard.totalSamples).toBe(2);
    expect(dashboard.pendingSamples).toBe(1);
    expect(dashboard.receivedSamples).toBe(1);
    expect(dashboard.pendingSamples + dashboard.receivedSamples).toBe(dashboard.totalSamples);

    // Expenses come straight from the (reset) ledger; unpaid-to-labs is
    // the Σ costPaise of samples flagged UNPAID.
    expect(dashboard.totalExpensesPaise).toBe(40_000);
    expect(dashboard.unpaidToLabsPaise).toBe(20_000);

    const rowA = dashboard.labs.find((lab: { labName: string }) => lab.labName === "Dash Lab A");
    const rowB = dashboard.labs.find((lab: { labName: string }) => lab.labName === "Dash Lab B");
    expect(rowA).toMatchObject({
      labId: labAId,
      active: true,
      total: 1,
      pending: 0,
      received: 1,
      sampleCostPaise: 15_000,
      expensesPaise: 40_000,
    });
    expect(rowB).toMatchObject({
      labId: labBId,
      active: true,
      total: 1,
      pending: 1,
      received: 0,
      sampleCostPaise: 5_000,
      expensesPaise: 0,
    });

    // Registry rows with no samples still render (zeroed), active first
    // then alphabetical.
    const zeroRow = dashboard.labs.find(
      (lab: { labName: string }) => lab.labName === "Shivprasad Dental Lab",
    );
    expect(zeroRow).toMatchObject({ total: 0, pending: 0, received: 0, expensesPaise: 0 });
    expect(dashboard.labs[0].labName).toBe("Dash Lab A");
    expect(dashboard.labs[dashboard.labs.length - 1]).toMatchObject({
      labName: "City Dental Lab",
      active: false,
    });
  });

  /* ---------------- authorization + methods ---------------- */

  it("401s without a session, 403s STAFF, 405s wrong methods everywhere", async () => {
    const sampleBody = { patientId, labName: "L", instructions: "i", dateSent: "2026-05-01" };
    const paymentBody = {
      laboratoryId: shivprasadId,
      paidOn: "2026-05-02",
      amountPaise: 1_000,
      method: "CASH",
    };

    // Dashboard.
    expect((await dashboardGetReq(request("/api/admin/lab/dashboard"))).status).toBe(401);
    expect(
      (await dashboardGetReq(request("/api/admin/lab/dashboard", {}, authed(staffCookie)))).status,
    ).toBe(403);

    // Laboratories.
    expect((await labsGetReq(request("/api/admin/laboratories"))).status).toBe(401);
    expect(
      (await labsGetReq(request("/api/admin/laboratories", {}, authed(staffCookie)))).status,
    ).toBe(403);
    expect(
      (await labsPostReq(request("/api/admin/laboratories", { method: "POST", body: { name: "X" } })))
        .status,
    ).toBe(401);
    expect(
      (
        await labsPostReq(
          request(
            "/api/admin/laboratories",
            { method: "POST", body: { name: "X" } },
            authed(staffCookie),
          ),
        )
      ).status,
    ).toBe(403);
    expect((await labsDelete()).status).toBe(405);
    expect((await labsDelete()).headers.get("allow")).toBe("GET, POST");

    // Laboratory item.
    expect(
      (await labIdPatchReq(request("/api/admin/laboratories/x", { method: "PATCH", body: { active: false } })))
        .status,
    ).toBe(401);
    expect(
      (
        await labIdPatchReq(
          request(
            "/api/admin/laboratories/x",
            { method: "PATCH", body: { active: false } },
            authed(staffCookie),
          ),
        )
      ).status,
    ).toBe(403);
    expect(
      (await labIdDeleteReq(request("/api/admin/laboratories/x", { method: "DELETE" }))).status,
    ).toBe(401);
    expect(
      (await labIdDeleteReq(request("/api/admin/laboratories/x", { method: "DELETE" }, authed(staffCookie))))
        .status,
    ).toBe(403);

    // Samples.
    expect((await samplesGetReq(request("/api/admin/lab/samples"))).status).toBe(401);
    expect(
      (await samplesGetReq(request("/api/admin/lab/samples", {}, authed(staffCookie)))).status,
    ).toBe(403);
    expect(
      (await samplesPostReq(request("/api/admin/lab/samples", { method: "POST", body: sampleBody })))
        .status,
    ).toBe(401);
    expect(
      (
        await samplesPostReq(
          request("/api/admin/lab/samples", { method: "POST", body: sampleBody }, authed(staffCookie)),
        )
      ).status,
    ).toBe(403);
    expect((await labSamplesDelete()).status).toBe(405);
    expect((await labSamplesDelete()).headers.get("allow")).toBe("GET, POST");

    // Lab expenses.
    expect((await paymentsGetReq(request("/api/admin/lab/payments"))).status).toBe(401);
    expect(
      (await paymentsGetReq(request("/api/admin/lab/payments", {}, authed(staffCookie)))).status,
    ).toBe(403);
    expect(
      (
        await paymentsPostReq(
          request("/api/admin/lab/payments", { method: "POST", body: paymentBody }),
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await paymentsPostReq(
          request(
            "/api/admin/lab/payments",
            { method: "POST", body: paymentBody },
            authed(staffCookie),
          ),
        )
      ).status,
    ).toBe(403);

    // Lab-work item (sample edits live here).
    expect(
      (await labPatchReq(request("/api/admin/lab-work/x", { method: "PATCH", body: { notes: "n" } })))
        .status,
    ).toBe(401);
    expect(
      (await labPatchReq(
        request("/api/admin/lab-work/x", { method: "PATCH", body: { notes: "n" } }, authed(staffCookie)),
      )).status,
    ).toBe(403);
    expect((await labWorkGet()).status).toBe(405);
    expect((await labWorkGet()).headers.get("allow")).toBe("PATCH");
    expect((await labWorkDelete()).status).toBe(405);

    // Doctors (wizard option list).
    expect((await doctorsGet(request("/api/admin/doctors"))).status).toBe(401);
    expect((await doctorsGet(request("/api/admin/doctors", {}, authed(staffCookie)))).status).toBe(403);
    expect((await doctorsPost()).status).toBe(405);
    expect((await doctorsPost()).headers.get("allow")).toBe("GET");
  });
});
