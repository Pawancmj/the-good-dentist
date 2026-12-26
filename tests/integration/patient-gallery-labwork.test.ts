/**
 * Phase C integration tests — patient image gallery + lab work orders
 * against a REAL PostgreSQL database with the in-memory storage adapter
 * (no network, no R2).
 *
 * Covers:
 *  - GET /api/admin/patients/[id]/images: groups newest visit first, only
 *    AVAILABLE images on non-deleted records (REJECTED + soft-deleted
 *    excluded), category filter runs server-side, `counts` always reflects
 *    ALL categories, Cache-Control: no-store
 *  - POST /api/admin/dental-records/files/urls: batch presigned URLs (one
 *    `dentalfile.download` audit row PER issued URL with `via: "gallery"`),
 *    unknown/unavailable ids skipped, ≤100 id cap, 400 on an empty batch
 *  - Lab work: POST create → 201 + initial PENDING history entry +
 *    `labwork.create` audit; GET list newest dateSent first; PATCH status
 *    advance appends (never rewrites) history + audited `labwork.update`
 *    naming statusFrom/statusTo; field edits audited by name; same-status
 *    patch is a silent no-op; empty patch 400; validation 400s
 *  - Authorization on every new endpoint: 401 no session, 403 STAFF,
 *    404 unknown patient/lab, 405 wrong methods with Allow headers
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

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { NextRequest } from "next/server";

import { GET as galleryGet, POST as galleryPost } from "@/app/api/admin/patients/[id]/images/route";
import {
  DELETE as labCollectionDelete,
  GET as labCollectionGet,
  POST as labCollectionPost,
} from "@/app/api/admin/patients/[id]/lab-work/route";
import {
  DELETE as labItemDelete,
  GET as labItemGet,
  PATCH as labItemPatch,
} from "@/app/api/admin/lab-work/[id]/route";
import {
  DELETE as urlsDelete,
  GET as urlsGet,
  POST as urlsPost,
} from "@/app/api/admin/dental-records/files/urls/route";
import { POST as recordsPost } from "@/app/api/admin/dental-records/route";
import { hashPassword } from "@/lib/server/auth";
import { getPrisma } from "@/lib/server/db";
import { resetRateLimits } from "@/lib/server/rate-limit";
import { setStorageForTests } from "@/lib/server/storage";
import { MemoryStorage } from "@/lib/server/storage/memory";

import { authed, login, makeRequest, routeCtx, wipeAllData } from "./dental-helpers";

const prisma = getPrisma();
const describeDb = prisma ? describe : describe.skip;

let ipSeq = 800;
function nextIp(): string {
  ipSeq += 1;
  return `10.96.0.${ipSeq % 250}`;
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
const galleryGetReq = (req: NextRequest) => galleryGet(req, routeCtx(req.nextUrl.pathname));
const labListGet = (req: NextRequest) => labCollectionGet(req, routeCtx(req.nextUrl.pathname));
const labListPost = (req: NextRequest) => labCollectionPost(req, routeCtx(req.nextUrl.pathname));
const labPatch = (req: NextRequest) => labItemPatch(req, routeCtx(req.nextUrl.pathname));

describeDb("Patient gallery + lab work (real PostgreSQL)", () => {
  let adminCookie = "";
  let staffCookie = "";
  let patientId = "";
  let olderRecordId = "";
  let newerRecordId = "";
  let xrayFileId = "";

  /** Creates a record through the real route and returns its id. */
  async function seedRecord(treatmentDate: string, diagnosis: string): Promise<string> {
    const response = await recordsPost(
      request(
        "/api/admin/dental-records",
        {
          method: "POST",
          body: { patientId, treatmentDate, diagnosis, treatmentDetails: "details" },
        },
        authed(adminCookie),
      ),
    );
    expect(response.status).toBe(201);
    return (await response.json()).record.id as string;
  }

  /** Seeds an AVAILABLE (or custom-status) file row directly — no R2. */
  async function seedFile(
    recordId: string,
    index: number,
    overrides: {
      status?: "AVAILABLE" | "REJECTED";
      category?: "XRAY" | "OPG" | "INTRAORAL" | "EXTRAORAL" | "OTHER";
    } = {},
  ): Promise<string> {
    const id = `gal${String(index).padStart(4, "0")}`;
    await prisma!.dentalFile.create({
      data: {
        id,
        recordId,
        r2Key: `dental/${patientId}/${recordId}/${id}.jpg`,
        originalName: `image-${index}.jpg`,
        contentType: "image/jpeg",
        byteSize: 1024,
        status: overrides.status ?? "AVAILABLE",
        ...(overrides.category ? { category: overrides.category } : {}),
        cleanupAfter: new Date(Date.now() + 600_000),
      },
    });
    return id;
  }

  beforeAll(async () => {
    if (!prisma) return;
    const config = await prisma.clinicConfig.findUnique({ where: { id: "singleton" } });
    if (!config) {
      throw new Error("Database is not seeded — run: npx prisma migrate deploy && npm run db:seed");
    }

    await wipeAllData(prisma);

    const suffix = Date.now();
    const password = "gallery-lab-test-pw-123";
    await prisma.staff.create({
      data: {
        email: `admin-gallery-${suffix}@example.test`,
        fullName: "Admin GalleryTest",
        passwordHash: await hashPassword(password),
        role: "ADMIN",
        active: true,
      },
    });
    await prisma.staff.create({
      data: {
        email: `staff-gallery-${suffix}@example.test`,
        fullName: "Staff GalleryTest",
        passwordHash: await hashPassword(password),
        role: "STAFF",
        active: true,
      },
    });
    adminCookie = await login(`admin-gallery-${suffix}@example.test`, password, nextIp());
    staffCookie = await login(`staff-gallery-${suffix}@example.test`, password, nextIp());

    const patient = await prisma.patient.create({
      data: { fullName: "Ravi Kumar", phone: "9845098765" },
    });
    patientId = patient.id;

    // Older visit: 1 XRAY (AVAILABLE) + 1 OTHER (AVAILABLE) + 1 REJECTED.
    olderRecordId = await seedRecord("2026-01-10", "Dental caries — 36 MO");
    await seedFile(olderRecordId, 1, { category: "XRAY" });
    await seedFile(olderRecordId, 2, { category: "OTHER" });
    await seedFile(olderRecordId, 3, { status: "REJECTED", category: "XRAY" });

    // Newer visit: 2 XRAY (AVAILABLE).
    newerRecordId = await seedRecord("2026-02-10", "Gingivitis — generalized");
    xrayFileId = await seedFile(newerRecordId, 4, { category: "XRAY" });
    await seedFile(newerRecordId, 5, { category: "XRAY" });

    // A third visit whose record is soft-deleted — its files must never
    // surface in the gallery.
    const ghostRecordId = await seedRecord("2026-03-10", "Soft-deleted visit");
    await seedFile(ghostRecordId, 6, { category: "OPG" });
    await prisma.dentalRecord.update({
      where: { id: ghostRecordId },
      data: { deletedAt: new Date() },
    });
  });

  afterAll(async () => {
    if (!prisma) return;
    setStorageForTests(null);
    await wipeAllData(prisma);
  });

  beforeEach(() => {
    // The batch URL endpoint presigns through the storage adapter.
    setStorageForTests(new MemoryStorage());
    resetRateLimits();
  });

  afterEach(() => {
    setStorageForTests(null);
  });

  /* ---------------- image gallery ---------------- */

  it("groups AVAILABLE images by visit, newest first, excluding rejected + soft-deleted", async () => {
    const response = await galleryGetReq(
      request(`/api/admin/patients/${patientId}/images`, {}, authed(adminCookie)),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const { gallery } = await response.json();

    expect(gallery.groups).toHaveLength(2);
    expect(gallery.groups[0].recordId).toBe(newerRecordId);
    expect(gallery.groups[0].treatmentDate).toBe("2026-02-10");
    expect(gallery.groups[0].images).toHaveLength(2);
    expect(gallery.groups[1].recordId).toBe(olderRecordId);
    expect(gallery.groups[1].treatmentDate).toBe("2026-01-10");
    // REJECTED excluded → 2 of the 3 seeded files.
    expect(gallery.groups[1].images).toHaveLength(2);

    // Counts reflect the WHOLE patient (ALL categories), not the filter:
    // 3 XRAY AVAILABLE + 1 OTHER; REJECTED + soft-deleted OPG excluded.
    expect(gallery.counts).toEqual({ XRAY: 3, OPG: 0, INTRAORAL: 0, EXTRAORAL: 0, OTHER: 1 });
    expect(gallery.total).toBe(4);

    // Metadata only — no storage keys or credentials ever serialized.
    const raw = JSON.stringify(gallery);
    expect(raw).not.toContain("r2Key");
    expect(raw).not.toContain("dental/");
  });

  it("filters by category server-side while counts stay global", async () => {
    const response = await galleryGetReq(
      request(`/api/admin/patients/${patientId}/images?category=XRAY`, {}, authed(adminCookie)),
    );
    expect(response.status).toBe(200);
    const { gallery } = await response.json();

    expect(gallery.groups).toHaveLength(2);
    expect(gallery.groups[0].images).toHaveLength(2);
    expect(gallery.groups[1].images).toHaveLength(1);
    expect(gallery.total).toBe(3);
    // Chips keep the full-picture numbers.
    expect(gallery.counts.XRAY).toBe(3);
    expect(gallery.counts.OTHER).toBe(1);

    // An empty category is a valid, empty result (not an error).
    const empty = await galleryGetReq(
      request(`/api/admin/patients/${patientId}/images?category=INTRAORAL`, {}, authed(adminCookie)),
    );
    expect(empty.status).toBe(200);
    const emptyBody = await empty.json();
    expect(emptyBody.gallery.groups).toHaveLength(0);
    expect(emptyBody.gallery.total).toBe(0);
  });

  it("400s an unknown category, 404s an unknown patient, 405s POST", async () => {
    const bad = await galleryGetReq(
      request(`/api/admin/patients/${patientId}/images?category=NOPE`, {}, authed(adminCookie)),
    );
    expect(bad.status).toBe(400);

    const missing = await galleryGetReq(
      request("/api/admin/patients/pat_missing/images", {}, authed(adminCookie)),
    );
    expect(missing.status).toBe(404);

    const wrongMethod = await galleryPost();
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get("allow")).toBe("GET");
  });

  it("401s the gallery without a session and 403s STAFF", async () => {
    const anon = await galleryGetReq(request(`/api/admin/patients/${patientId}/images`));
    expect(anon.status).toBe(401);

    const staff = await galleryGetReq(
      request(`/api/admin/patients/${patientId}/images`, {}, authed(staffCookie)),
    );
    expect(staff.status).toBe(403);
  });

  /* ---------------- batch presigned URLs ---------------- */

  it("issues batch URLs with one download audit row per image", async () => {
    const before = await prisma!.auditLog.count({
      where: { action: "dentalfile.download", entityId: xrayFileId },
    });
    expect(before).toBe(0);

    const response = await urlsPost(
      request(
        "/api/admin/dental-records/files/urls",
        { method: "POST", body: { fileIds: [xrayFileId, "gal_does_not_exist"] } },
        authed(adminCookie),
      ),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const { files } = await response.json();

    // The unknown id is skipped silently; the valid one is signed.
    expect(files).toHaveLength(1);
    expect(files[0].fileId).toBe(xrayFileId);
    expect(typeof files[0].url).toBe("string");
    expect(files[0].url.length).toBeGreaterThan(0);
    expect(typeof files[0].expiresAt).toBe("string");
    // No R2 credentials in the payload.
    expect(JSON.stringify(files)).not.toContain("R2_SECRET");

    // Exactly ONE audit row for the issued image, tagged as a gallery
    // issuance; the unknown id is never audited.
    const audits = await prisma!.auditLog.findMany({
      where: { action: "dentalfile.download", entityId: xrayFileId },
    });
    expect(audits).toHaveLength(1);
    const metadata = audits[0].metadata as { via?: string };
    expect(metadata.via).toBe("gallery");
  });

  it("validates the batch body and gates methods/auth", async () => {
    const empty = await urlsPost(
      request(
        "/api/admin/dental-records/files/urls",
        { method: "POST", body: { fileIds: [] } },
        authed(adminCookie),
      ),
    );
    expect(empty.status).toBe(400);

    const tooMany = await urlsPost(
      request(
        "/api/admin/dental-records/files/urls",
        { method: "POST", body: { fileIds: Array.from({ length: 101 }, (_, i) => `f${i}`) } },
        authed(adminCookie),
      ),
    );
    expect(tooMany.status).toBe(400);

    const anon = await urlsPost(
      request("/api/admin/dental-records/files/urls", { method: "POST", body: { fileIds: ["x"] } }),
    );
    expect(anon.status).toBe(401);

    const staff = await urlsPost(
      request(
        "/api/admin/dental-records/files/urls",
        { method: "POST", body: { fileIds: ["x"] } },
        authed(staffCookie),
      ),
    );
    expect(staff.status).toBe(403);

    expect((await urlsGet()).status).toBe(405);
    expect((await urlsGet()).headers.get("allow")).toBe("POST");
    expect((await urlsDelete()).status).toBe(405);
  });

  /* ---------------- lab work ---------------- */

  it("creates a lab order with an initial history entry and audit", async () => {
    const response = await labListPost(
      request(
        `/api/admin/patients/${patientId}/lab-work`,
        {
          method: "POST",
          body: {
            labName: "Precision Dental Lab",
            labContact: "080 4000 1111",
            instructions: "Zirconia crown 36 — shade A2",
            dateSent: "2026-03-01",
            expectedDate: "2026-03-08",
            costPaise: 150000,
          },
        },
        authed(adminCookie),
      ),
    );
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const { labWork } = await response.json();

    expect(labWork.patientName).toBe("Ravi Kumar");
    expect(labWork.status).toBe("PENDING");
    expect(labWork.dateSent).toBe("2026-03-01");
    expect(labWork.expectedDate).toBe("2026-03-08");
    expect(labWork.costPaise).toBe(150000);
    expect(labWork.author).toBe("Admin GalleryTest");
    // The append-only trail starts complete: created AS pending.
    expect(labWork.history).toHaveLength(1);
    expect(labWork.history[0]).toMatchObject({ from: null, to: "PENDING", note: "Order created" });

    const audit = await prisma!.auditLog.findFirst({
      where: { action: "labwork.create", entityId: labWork.id },
      orderBy: { createdAt: "desc" },
    });
    expect(audit).not.toBeNull();
    expect((audit?.metadata as { patientId?: string })?.patientId).toBe(patientId);

    // Second order with an EARLIER dateSent — list must still be newest first.
    const older = await labListPost(
      request(
        `/api/admin/patients/${patientId}/lab-work`,
        {
          method: "POST",
          body: {
            labName: "City Dental Lab",
            instructions: "Denture reline",
            dateSent: "2026-02-01",
          },
        },
        authed(adminCookie),
      ),
    );
    expect(older.status).toBe(201);
    const olderBody = await older.json();
    expect(olderBody.labWork.costPaise).toBe(0);
    expect(olderBody.labWork.expectedDate).toBeNull();
    expect(olderBody.labWork.labContact).toBeNull();

    const list = await labListGet(
      request(`/api/admin/patients/${patientId}/lab-work`, {}, authed(adminCookie)),
    );
    expect(list.status).toBe(200);
    const { labWorks } = await list.json();
    expect(labWorks).toHaveLength(2);
    expect(labWorks[0].dateSent).toBe("2026-03-01");
    expect(labWorks[1].dateSent).toBe("2026-02-01");
  });

  it("advances status with an appended history row and a status audit", async () => {
    const list = await labListGet(
      request(`/api/admin/patients/${patientId}/lab-work`, {}, authed(adminCookie)),
    );
    const { labWorks } = await list.json();
    const target = labWorks.find((item: { labName: string }) => item.labName === "Precision Dental Lab");

    const response = await labPatch(
      request(
        `/api/admin/lab-work/${target.id}`,
        { method: "PATCH", body: { status: "IN_PROGRESS", statusNote: "Framework casting" } },
        authed(adminCookie),
      ),
    );
    expect(response.status).toBe(200);
    const { labWork } = await response.json();
    expect(labWork.status).toBe("IN_PROGRESS");
    // Newest history first: the previous rows are never rewritten.
    expect(labWork.history).toHaveLength(2);
    expect(labWork.history[0]).toMatchObject({
      from: "PENDING",
      to: "IN_PROGRESS",
      note: "Framework casting",
      actor: "Admin GalleryTest",
    });
    expect(labWork.history[1].to).toBe("PENDING");

    const audit = await prisma!.auditLog.findFirst({
      where: { action: "labwork.update", entityId: target.id },
      orderBy: { createdAt: "desc" },
    });
    const metadata = audit?.metadata as { fields?: string[]; statusFrom?: string; statusTo?: string };
    expect(metadata.fields).toContain("status");
    expect(metadata.statusFrom).toBe("PENDING");
    expect(metadata.statusTo).toBe("IN_PROGRESS");

    // A same-status patch is a silent no-op (no history, no audit spam).
    const auditsBefore = await prisma!.auditLog.count({ where: { action: "labwork.update" } });
    const noop = await labPatch(
      request(
        `/api/admin/lab-work/${target.id}`,
        { method: "PATCH", body: { status: "IN_PROGRESS" } },
        authed(adminCookie),
      ),
    );
    expect(noop.status).toBe(200);
    const noopBody = await noop.json();
    expect(noopBody.labWork.history).toHaveLength(2);
    const auditsAfter = await prisma!.auditLog.count({ where: { action: "labwork.update" } });
    expect(auditsAfter).toBe(auditsBefore);

    // Field edits are audited by name.
    const edit = await labPatch(
      request(
        `/api/admin/lab-work/${target.id}`,
        { method: "PATCH", body: { labName: "Precision Dental Lab (Main)", costPaise: 175000 } },
        authed(adminCookie),
      ),
    );
    expect(edit.status).toBe(200);
    const editAudit = await prisma!.auditLog.findFirst({
      where: { action: "labwork.update", entityId: target.id },
      orderBy: { createdAt: "desc" },
    });
    const editFields = (editAudit?.metadata as { fields?: string[] })?.fields ?? [];
    expect(editFields).toEqual(expect.arrayContaining(["labName", "costPaise"]));
  });

  it("rejects empty patches and invalid fields with 400s", async () => {
    const list = await labListGet(
      request(`/api/admin/patients/${patientId}/lab-work`, {}, authed(adminCookie)),
    );
    const { labWorks } = await list.json();
    const target = labWorks[0];

    const empty = await labPatch(
      request(
        `/api/admin/lab-work/${target.id}`,
        { method: "PATCH", body: {} },
        authed(adminCookie),
      ),
    );
    expect(empty.status).toBe(400);

    const badStatus = await labPatch(
      request(
        `/api/admin/lab-work/${target.id}`,
        { method: "PATCH", body: { status: "SHIPPED_TO_MARS" } },
        authed(adminCookie),
      ),
    );
    expect(badStatus.status).toBe(400);

    const negativeCost = await labPatch(
      request(
        `/api/admin/lab-work/${target.id}`,
        { method: "PATCH", body: { costPaise: -100 } },
        authed(adminCookie),
      ),
    );
    expect(negativeCost.status).toBe(400);

    // Create validation: missing instructions + bad date.
    const badCreate = await labListPost(
      request(
        `/api/admin/patients/${patientId}/lab-work`,
        { method: "POST", body: { labName: "Lab", instructions: "", dateSent: "not-a-date" } },
        authed(adminCookie),
      ),
    );
    expect(badCreate.status).toBe(400);
    const createBody = await badCreate.json();
    expect(createBody.error.fields.instructions).toBeTruthy();
  });

  it("404s unknown patient/lab ids", async () => {
    const unknownPatient = await labListPost(
      request(
        "/api/admin/patients/pat_missing/lab-work",
        { method: "POST", body: { labName: "L", instructions: "i", dateSent: "2026-01-01" } },
        authed(adminCookie),
      ),
    );
    expect(unknownPatient.status).toBe(404);

    const unknownList = await labListGet(
      request("/api/admin/patients/pat_missing/lab-work", {}, authed(adminCookie)),
    );
    expect(unknownList.status).toBe(404);

    const unknownPatch = await labPatch(
      request(
        "/api/admin/lab-work/lw_missing",
        { method: "PATCH", body: { status: "COMPLETED" } },
        authed(adminCookie),
      ),
    );
    expect(unknownPatch.status).toBe(404);
  });

  it("401s without a session, 403s STAFF, 405s wrong methods", async () => {
    // Collection.
    expect((await labListGet(request(`/api/admin/patients/${patientId}/lab-work`))).status).toBe(401);
    expect(
      (
        await labListPost(
          request(
            `/api/admin/patients/${patientId}/lab-work`,
            { method: "POST", body: { labName: "L", instructions: "i", dateSent: "2026-01-01" } },
          ),
        )
      ).status,
    ).toBe(401);
    expect(
      (await labCollectionDelete()).status,
    ).toBe(405);
    expect((await labCollectionDelete()).headers.get("allow")).toBe("GET, POST");

    // Staff is locked out of lab data entirely.
    expect(
      (await labListGet(request(`/api/admin/patients/${patientId}/lab-work`, {}, authed(staffCookie))))
        .status,
    ).toBe(403);
    expect(
      (
        await labListPost(
          request(
            `/api/admin/patients/${patientId}/lab-work`,
            { method: "POST", body: { labName: "L", instructions: "i", dateSent: "2026-01-01" } },
            authed(staffCookie),
          ),
        )
      ).status,
    ).toBe(403);

    // Item.
    expect(
      (await labPatch(
        request("/api/admin/lab-work/x", { method: "PATCH", body: { status: "COMPLETED" } }),
      )).status,
    ).toBe(401);
    expect(
      (await labPatch(
        request(
          "/api/admin/lab-work/x",
          { method: "PATCH", body: { status: "COMPLETED" } },
          authed(staffCookie),
        ),
      )).status,
    ).toBe(403);
    expect((await labItemGet()).status).toBe(405);
    expect((await labItemGet()).headers.get("allow")).toBe("PATCH");
    expect((await labItemDelete()).status).toBe(405);
  });
});
