/**
 * Patient image gallery (Phase C) — read-only listing of the AVAILABLE
 * private images attached to a patient's visits, grouped by visit.
 *
 * Design rules (mirrors admin/patients.ts):
 *  - Read-only; image bytes are NEVER part of this payload — the client
 *    gets metadata only and must request presigned URLs through the
 *    audited batch endpoint (dental-files.ts `getDentalFileUrls`).
 *  - Soft-deleted records and non-AVAILABLE files (PENDING/REJECTED/
 *    DELETING) are excluded — the gallery can never surface an image the
 *    record detail page would refuse.
 *  - Groups are ordered newest visit first; images inside a group are
 *    ordered newest upload first. A category filter runs server-side so
 *    the client never downloads a set it will discard.
 *  - Throws AdminError SERVICE_UNAVAILABLE when no database is configured
 *    (route → 503); never returns fake data.
 */

import { getPrisma } from "../db";
import type { DentalImageCategoryKey } from "../validation";
import { AdminError } from "./dashboard";

export { AdminError };

/** Gallery images returned per patient (newest visits first). */
const GALLERY_CAP = 300;

export type PatientImageItem = {
  id: string;
  recordId: string;
  originalName: string;
  contentType: string;
  byteSize: number;
  category: DentalImageCategoryKey;
  createdAt: string;
};

export type PatientImageGroup = {
  recordId: string;
  /** Clinic-local treatment date (`YYYY-MM-DD`). */
  treatmentDate: string;
  diagnosis: string;
  images: PatientImageItem[];
};

export type PatientGallery = {
  timezone: string;
  groups: PatientImageGroup[];
  /** Total images matching the filter (may exceed the returned cap). */
  total: number;
  /** Per-category counts across the whole patient (filter chips). */
  counts: Record<DentalImageCategoryKey, number>;
};

function dateKeyOf(value: Date): string {
  return value.toISOString().slice(0, 10);
}

/**
 * Gallery for one patient.
 *
 * @throws AdminError NOT_FOUND (unknown patient) / SERVICE_UNAVAILABLE.
 */
export async function getPatientGallery(
  patientId: string,
  category?: DentalImageCategoryKey,
): Promise<PatientGallery> {
  const prisma = getPrisma();
  if (!prisma) {
    throw new AdminError(
      "SERVICE_UNAVAILABLE",
      "The image gallery is temporarily unavailable — the database is not configured.",
    );
  }

  const patient = await prisma.patient.findUnique({
    where: { id: patientId },
    select: { id: true },
  });
  if (!patient) throw new AdminError("NOT_FOUND", "Patient not found.");

  const [config, records, countRows] = await Promise.all([
    prisma.clinicConfig.findUnique({ where: { id: "singleton" }, select: { timezone: true } }),
    prisma.dentalRecord.findMany({
      where: { patientId, deletedAt: null, files: { some: { status: "AVAILABLE" } } },
      orderBy: [{ treatmentDate: "desc" }, { createdAt: "desc" }, { id: "asc" }],
      select: {
        id: true,
        treatmentDate: true,
        diagnosis: true,
        files: {
          where: { status: "AVAILABLE", ...(category ? { category } : {}) },
          orderBy: [{ createdAt: "desc" }, { id: "asc" }],
          select: {
            id: true,
            originalName: true,
            contentType: true,
            byteSize: true,
            category: true,
            createdAt: true,
          },
        },
      },
    }),
    // One grouped count for the filter chips (whole patient, all categories).
    prisma.dentalFile.groupBy({
      by: ["category"],
      where: { status: "AVAILABLE", record: { patientId, deletedAt: null } },
      _count: { _all: true },
    }),
  ]);

  const counts: Record<DentalImageCategoryKey, number> = {
    XRAY: 0,
    OPG: 0,
    INTRAORAL: 0,
    EXTRAORAL: 0,
    OTHER: 0,
  };
  for (const row of countRows) {
    counts[row.category as DentalImageCategoryKey] = row._count._all;
  }

  const groups: PatientImageGroup[] = [];
  let total = 0;
  let returned = 0;
  for (const record of records) {
    if (record.files.length === 0) continue;
    total += record.files.length;
    // The cap limits returned IMAGES (whole groups only — a visit is never
    // half-listed); `total` still counts every match for the UI figure.
    if (returned < GALLERY_CAP) {
      groups.push({
        recordId: record.id,
        treatmentDate: dateKeyOf(record.treatmentDate),
        diagnosis: record.diagnosis,
        images: record.files.map((file) => ({
          id: file.id,
          recordId: record.id,
          originalName: file.originalName,
          contentType: file.contentType,
          byteSize: file.byteSize,
          category: file.category as DentalImageCategoryKey,
          createdAt: file.createdAt.toISOString(),
        })),
      });
      returned += record.files.length;
    }
  }

  return {
    timezone: config?.timezone ?? "Asia/Kolkata",
    groups,
    total,
    counts,
  };
}
