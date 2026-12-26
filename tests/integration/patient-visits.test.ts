/**
 * Phase B integration tests — patient profile fields + visit records on the
 * profile against a REAL PostgreSQL database.
 *
 * Covers:
 *  - PATCH /api/admin/patients/[id] with address / gender / dateOfBirth
 *    (200 + audited patient.update naming the changed fields, clearing with
 *    null, invalid gender 400, STAFF 403, unauthenticated 401)
 *  - GET /api/admin/patients/[id]: ADMIN receives visit records
 *    (`dentalRecords`) newest-first with chief complaints + treatment plan;
 *    STAFF receives `null` (content never leaves the server); no session 401
 *  - Visit record round-trip: chiefComplaints / treatmentPlan on create,
 *    detail read, and null-clearing on edit
 *
 * Gating + disposable-DB assumption identical to the other suites: the suite
 * WIPES all dental + booking + auth rows — never point it at production.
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

import { GET as profileGet, PATCH as profilePatch } from "@/app/api/admin/patients/[id]/route";
import { POST as recordsPost } from "@/app/api/admin/dental-records/route";
import {
  GET as recordDetailGet,
  PATCH as recordDetailPatch,
} from "@/app/api/admin/dental-records/[id]/route";
import { hashPassword } from "@/lib/server/auth";
import { getPrisma } from "@/lib/server/db";

import { authed, login, makeRequest, routeCtx, wipeAllData } from "./dental-helpers";

const prisma = getPrisma();
const describeDb = prisma ? describe : describe.skip;

let ipSeq = 800;
function nextIp(): string {
  ipSeq += 1;
  return `10.95.0.${ipSeq % 250}`;
}

function request(
  path: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
  auth?: { headers: Record<string, string> },
) {
  const merged = auth ? { ...init, headers: { ...init.headers, ...auth.headers } } : init;
  return makeRequest(path, merged, nextIp());
}

/* `[id]` handlers take (request, context) — the context is derived from
 * the request path so call sites stay readable. */
const profileGetReq = (req: NextRequest) =>
  profileGet(req, { params: Promise.resolve({ id: req.nextUrl.pathname.split("/").pop() ?? "" }) });
const profilePatchReq = (req: NextRequest) =>
  profilePatch(req, {
    params: Promise.resolve({ id: req.nextUrl.pathname.split("/").pop() ?? "" }),
  });
const recordDetailGetReq = (req: NextRequest) => recordDetailGet(req, routeCtx(req.nextUrl.pathname));
const recordDetailPatchReq = (req: NextRequest) =>
  recordDetailPatch(req, routeCtx(req.nextUrl.pathname));

describeDb("Patient profile fields + visit records (real PostgreSQL)", () => {
  let adminCookie = "";
  let staffCookie = "";
  let patientId = "";

  beforeAll(async () => {
    if (!prisma) return;
    const config = await prisma.clinicConfig.findUnique({ where: { id: "singleton" } });
    if (!config) {
      throw new Error("Database is not seeded — run: npx prisma migrate deploy && npm run db:seed");
    }

    await wipeAllData(prisma);

    const suffix = Date.now();
    const password = "patient-visits-test-pw-123";
    await prisma.staff.create({
      data: {
        email: `admin-visit-${suffix}@example.test`,
        fullName: "Admin VisitTest",
        passwordHash: await hashPassword(password),
        role: "ADMIN",
        active: true,
      },
    });
    await prisma.staff.create({
      data: {
        email: `staff-visit-${suffix}@example.test`,
        fullName: "Staff VisitTest",
        passwordHash: await hashPassword(password),
        role: "STAFF",
        active: true,
      },
    });
    adminCookie = await login(`admin-visit-${suffix}@example.test`, password, nextIp());
    staffCookie = await login(`staff-visit-${suffix}@example.test`, password, nextIp());

    const patient = await prisma.patient.create({
      data: { fullName: "Meera Iyer", phone: "9845012345" },
    });
    patientId = patient.id;
  });

  afterAll(async () => {
    if (!prisma) return;
    await wipeAllData(prisma);
  });

  /* ---------------- profile fields (address / gender / dateOfBirth) ---------------- */

  it("saves profile fields (200) with an audited patient.update", async () => {
    const response = await profilePatchReq(
      request(
        `/api/admin/patients/${patientId}`,
        {
          method: "PATCH",
          body: {
            address: "12, 4th Cross\nIndiranagar, Bengaluru 560038",
            gender: "FEMALE",
            dateOfBirth: "1995-04-12",
          },
        },
        authed(adminCookie),
      ),
    );
    expect(response.status).toBe(200);

    const audit = await prisma!.auditLog.findFirst({
      where: { action: "patient.update", entityId: patientId },
      orderBy: { createdAt: "desc" },
    });
    expect(audit).not.toBeNull();
    const fields = (audit?.metadata as { fields?: string[] })?.fields ?? [];
    expect(fields).toEqual(expect.arrayContaining(["address", "gender", "dateOfBirth"]));

    // Round-trip through the ADMIN profile payload.
    const get = await profileGetReq(request(`/api/admin/patients/${patientId}`, {}, authed(adminCookie)));
    expect(get.status).toBe(200);
    const body = await get.json();
    expect(body.patient.address).toContain("Indiranagar");
    expect(body.patient.gender).toBe("FEMALE");
    expect(body.patient.dateOfBirth).toBe("1995-04-12");
    expect(get.headers.get("cache-control")).toBe("no-store");
  });

  it("clears profile fields with null", async () => {
    const response = await profilePatchReq(
      request(
        `/api/admin/patients/${patientId}`,
        { method: "PATCH", body: { address: null, gender: null, dateOfBirth: null } },
        authed(adminCookie),
      ),
    );
    expect(response.status).toBe(200);

    const get = await profileGetReq(request(`/api/admin/patients/${patientId}`, {}, authed(adminCookie)));
    const body = await get.json();
    expect(body.patient.address).toBeNull();
    expect(body.patient.gender).toBeNull();
    expect(body.patient.dateOfBirth).toBeNull();
  });

  it("rejects an invalid gender with a field error (400)", async () => {
    const response = await profilePatchReq(
      request(
        `/api/admin/patients/${patientId}`,
        { method: "PATCH", body: { gender: "NOT_A_GENDER" } },
        authed(adminCookie),
      ),
    );
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error.fields.gender).toBeTruthy();
  });

  it("403s profile edits for STAFF and 401s without a session", async () => {
    const staff = await profilePatchReq(
      request(
        `/api/admin/patients/${patientId}`,
        { method: "PATCH", body: { address: "Should not save" } },
        authed(staffCookie),
      ),
    );
    expect(staff.status).toBe(403);

    const anon = await profilePatchReq(
      request(`/api/admin/patients/${patientId}`, {
        method: "PATCH",
        body: { address: "Should not save" },
      }),
    );
    expect(anon.status).toBe(401);
  });

  /* ---------------- visit records on the profile ---------------- */

  it("returns visit records to ADMIN, newest first", async () => {
    // Older visit first, newer second — the profile must still list the
    // newer one first (service orders by treatmentDate desc).
    const older = await recordsPost(
      request(
        "/api/admin/dental-records",
        {
          method: "POST",
          body: {
            patientId,
            treatmentDate: "2026-01-10",
            chiefComplaints: "Cold sensitivity, lower left molar",
            diagnosis: "Dental caries — 36 MO",
            treatmentPlan: "Composite restoration; review in 2 weeks",
            treatmentDetails: "Excavation and composite restoration completed.",
          },
        },
        authed(adminCookie),
      ),
    );
    expect(older.status).toBe(201);

    const newer = await recordsPost(
      request(
        "/api/admin/dental-records",
        {
          method: "POST",
          body: {
            patientId,
            treatmentDate: "2026-02-10",
            diagnosis: "Gingivitis — generalized",
            treatmentDetails: "Scaling and polishing completed.",
          },
        },
        authed(adminCookie),
      ),
    );
    expect(newer.status).toBe(201);

    const response = await profileGetReq(
      request(`/api/admin/patients/${patientId}`, {}, authed(adminCookie)),
    );
    expect(response.status).toBe(200);
    const body = await response.json();

    expect(body.dentalRecordsTotal).toBe(2);
    expect(body.dentalRecords).toHaveLength(2);
    // Newest first.
    expect(body.dentalRecords[0].treatmentDate).toBe("2026-02-10");
    expect(body.dentalRecords[1].treatmentDate).toBe("2026-01-10");
    // Visit detail carried through.
    expect(body.dentalRecords[1].chiefComplaints).toContain("sensitivity");
    expect(body.dentalRecords[1].treatmentPlan).toContain("Composite");
    expect(body.dentalRecords[1].diagnosis).toBe("Dental caries — 36 MO");
    expect(body.dentalRecords[1].author).toBe("Admin VisitTest");
    expect(body.dentalRecords[1].fileCount).toBe(0);
    expect(body.dentalRecords[1].availableFileCount).toBe(0);
    // The newer visit has no chief complaints recorded.
    expect(body.dentalRecords[0].chiefComplaints).toBeNull();
  });

  it("strips visit records from the STAFF profile (content never sent)", async () => {
    const response = await profileGetReq(
      request(`/api/admin/patients/${patientId}`, {}, authed(staffCookie)),
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.dentalRecords).toBeNull();
    expect(body.dentalRecordsTotal).toBeNull();

    const raw = JSON.stringify(body);
    expect(raw).not.toMatch(/Dental caries/);
    expect(raw).not.toMatch(/sensitivity/i);
    expect(raw).not.toMatch(/Scaling and polishing/);
  });

  it("401s the profile without a session", async () => {
    const response = await profileGetReq(request(`/api/admin/patients/${patientId}`));
    expect(response.status).toBe(401);
  });

  /* ---------------- chief complaints / treatment plan round-trip ---------------- */

  it("round-trips chief complaints and treatment plan through create + edit", async () => {
    const detailGet = async (id: string, cookie: string) => {
      const response = await recordDetailGetReq(
        request(`/api/admin/dental-records/${id}`, {}, authed(cookie)),
      );
      expect(response.status).toBe(200);
      return (await response.json()).record;
    };

    const created = await recordsPost(
      request(
        "/api/admin/dental-records",
        {
          method: "POST",
          body: {
            patientId,
            treatmentDate: "2026-03-05",
            chiefComplaints: "Broken filling, upper right",
            diagnosis: "Fractured restoration — 15 DO",
            treatmentPlan: "Crown preparation next visit",
            treatmentDetails: "Temporary filling placed.",
          },
        },
        authed(adminCookie),
      ),
    );
    expect(created.status).toBe(201);
    const recordId = (await created.json()).record.id as string;

    const record = await detailGet(recordId, adminCookie);
    expect(record.chiefComplaints).toBe("Broken filling, upper right");
    expect(record.treatmentPlan).toBe("Crown preparation next visit");

    // Clearing with null empties only that field.
    const patched = await recordDetailPatchReq(
      request(
        `/api/admin/dental-records/${recordId}`,
        { method: "PATCH", body: { treatmentPlan: null } },
        authed(adminCookie),
      ),
    );
    expect(patched.status).toBe(200);

    const after = await detailGet(recordId, adminCookie);
    expect(after.treatmentPlan).toBeNull();
    expect(after.chiefComplaints).toBe("Broken filling, upper right");
    expect(after.diagnosis).toBe("Fractured restoration — 15 DO");

    // The audit names the changed field.
    const audit = await prisma!.auditLog.findFirst({
      where: { action: "dentalrecord.update", entityId: recordId },
      orderBy: { createdAt: "desc" },
    });
    const fields = (audit?.metadata as { fields?: string[] })?.fields ?? [];
    expect(fields).toContain("treatmentPlan");
  });
});
