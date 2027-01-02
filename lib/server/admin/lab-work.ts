/**
 * Lab samples / work orders (Phase C + Module 1) — ADMIN CRUD + audit.
 *
 * Design rules (mirrors admin/dental-records.ts):
 *  - Every mutation writes its AuditLog row inside the SAME transaction
 *    as the data change (labwork.create / labwork.update).
 *  - A status change APPENDS a LabWorkStatusChange row — history is
 *    append-only; the current status never hides its past, and the
 *    original row is never rewritten.
 *  - SAMPLE IDs (LAB-YYYY-NNNN) are allocated from LabSampleCounter
 *    INSIDE the create transaction (year = the sample's `dateSent` year);
 *    the global unique constraint is the second line of defence against
 *    a concurrent duplicate.
 *  - `receivedOn` drives status server-side: entering it flips the sample
 *    to RECEIVED, clearing it reverts to PENDING — both append history.
 *    A client can never post RECEIVED directly (validation excludes it).
 *  - `labId` links the registry entry; `labName` is the display snapshot.
 *    An unknown or DEACTIVATED lab is rejected (404 / 409).
 *  - `dateSent` / `expectedDate` / `receivedOn` are clinic-local calendar
 *    dates (DATE columns); the string form sent to clients is always
 *    `YYYY-MM-DD`.
 *  - Money is integer PAISE end to end (never floats); the server only
 *    ever stores what zod validated as a whole number.
 *  - Returns `null` when no database is configured (route → 503).
 */

import { Prisma, type PrismaClient } from "@/generated/prisma/client";

import { getPrisma } from "../db";
import type {
  AdminLabSamplesQuery,
  CreateLabWorkInput,
  LabPaymentStatusKey,
  LabSampleSortKey,
  LabWorkStatusKey,
  UpdateLabWorkInput,
} from "../validation";
import { AdminError } from "./dashboard";

export { AdminError };

export type AdminLabWorkStatusChange = {
  id: string;
  from: LabWorkStatusKey | "RECEIVED" | null;
  to: LabWorkStatusKey | "RECEIVED";
  note: string | null;
  /** Actor's display name; null when the staff account was deleted. */
  actor: string | null;
  createdAt: string;
};

export type AdminLabWorkItem = {
  id: string;
  /** Server-generated unique sample id (LAB-2026-0001). */
  sampleId: string;
  patientId: string;
  patientName: string;
  /** Registry link — null for pre-registry rows (`labName` still renders). */
  labId: string | null;
  labName: string;
  labActive: boolean | null;
  labContact: string | null;
  instructions: string;
  toothNumber: string | null;
  /** `YYYY-MM-DD` (clinic-local calendar date). */
  dateSent: string;
  expectedDate: string | null;
  /** `YYYY-MM-DD` — presence ⇔ status RECEIVED (server-enforced). */
  receivedOn: string | null;
  costPaise: number;
  paymentStatus: LabPaymentStatusKey;
  status: LabWorkStatusKey | "RECEIVED";
  notes: string | null;
  /** Author's display name; null when the staff account was deleted. */
  author: string | null;
  createdAt: string;
  updatedAt: string;
  /** Status history, newest first (append-only). */
  history: AdminLabWorkStatusChange[];
};

export type AdminLabSamplesPage = {
  samples: AdminLabWorkItem[];
  pagination: { page: number; pageSize: number; total: number; totalPages: number };
};

const ITEM_SELECT = {
  id: true,
  sampleId: true,
  patientId: true,
  labId: true,
  labName: true,
  labContact: true,
  instructions: true,
  toothNumber: true,
  dateSent: true,
  expectedDate: true,
  receivedOn: true,
  costPaise: true,
  paymentStatus: true,
  status: true,
  notes: true,
  createdAt: true,
  updatedAt: true,
  patient: { select: { fullName: true } },
  lab: { select: { active: true } },
  author: { select: { fullName: true } },
  statusHistory: {
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    select: {
      id: true,
      from: true,
      to: true,
      note: true,
      createdAt: true,
      actor: { select: { fullName: true } },
    },
  },
} satisfies Prisma.LabWorkSelect;

type LabWorkRow = Prisma.LabWorkGetPayload<{ select: typeof ITEM_SELECT }>;

function requirePrisma(): PrismaClient {
  const prisma = getPrisma();
  if (!prisma) {
    throw new AdminError(
      "SERVICE_UNAVAILABLE",
      "Lab work records are temporarily unavailable — the database is not configured.",
    );
  }
  return prisma;
}

/** DATE column → `YYYY-MM-DD` (never a locale-rendered string). */
function dateKeyOf(value: Date): string {
  return value.toISOString().slice(0, 10);
}

/** `YYYY-MM-DD` → the UTC midnight instant Prisma stores for a DATE. */
function dateOfKey(dateKey: string): Date {
  return new Date(`${dateKey}T00:00:00.000Z`);
}

function toItem(row: LabWorkRow): AdminLabWorkItem {
  return {
    id: row.id,
    sampleId: row.sampleId,
    patientId: row.patientId,
    patientName: row.patient.fullName,
    labId: row.labId,
    labName: row.labName,
    labActive: row.lab?.active ?? null,
    labContact: row.labContact,
    instructions: row.instructions,
    toothNumber: row.toothNumber,
    dateSent: dateKeyOf(row.dateSent),
    expectedDate: row.expectedDate ? dateKeyOf(row.expectedDate) : null,
    receivedOn: row.receivedOn ? dateKeyOf(row.receivedOn) : null,
    costPaise: row.costPaise,
    paymentStatus: row.paymentStatus as LabPaymentStatusKey,
    status: row.status as LabWorkStatusKey | "RECEIVED",
    notes: row.notes,
    author: row.author?.fullName ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    history: row.statusHistory.map((change) => ({
      id: change.id,
      from: change.from as LabWorkStatusKey | "RECEIVED" | null,
      to: change.to as LabWorkStatusKey | "RECEIVED",
      note: change.note,
      actor: change.actor?.fullName ?? null,
      createdAt: change.createdAt.toISOString(),
    })),
  };
}

/**
 * Validate the registry link inside the transaction: unknown lab → 404,
 * deactivated lab → 409 (history still renders it; new samples don't).
 * Returns the lab's authoritative name (the snapshot is re-read here, so
 * a client-sent `labName` can never disagree with the registry).
 */
async function resolveLab(
  tx: Prisma.TransactionClient,
  labId: string,
): Promise<{ id: string; name: string; contact: string | null }> {
  const lab = await tx.laboratory.findUnique({
    where: { id: labId },
    select: { id: true, name: true, contact: true, active: true },
  });
  if (!lab) throw new AdminError("NOT_FOUND", "Laboratory not found.");
  if (!lab.active) {
    throw new AdminError(
      "CONFLICT",
      `"${lab.name}" is deactivated — activate it before sending new samples.`,
    );
  }
  return lab;
}

/**
 * Allocate LAB-YYYY-NNNN atomically for the sample's `dateSent` year.
 * Upsert + increment is safe under concurrency (the unique index
 * serialises writers); the unique sampleId constraint catches any
 * residual race as a final backstop.
 */
async function allocateSampleId(
  tx: Prisma.TransactionClient,
  dateSentKey: string,
): Promise<string> {
  const year = Number(dateSentKey.slice(0, 4));
  const counter = await tx.labSampleCounter.upsert({
    where: { year },
    create: { year, next: 2 },
    update: { next: { increment: 1 } },
    select: { next: true },
  });
  return `LAB-${year}-${String(counter.next - 1).padStart(4, "0")}`;
}

/** The initial status for a NEW sample: receivedOn present ⇒ RECEIVED. */
function initialStatus(input: Pick<CreateLabWorkInput, "receivedOn">): LabWorkStatusKey | "RECEIVED" {
  return input.receivedOn ? "RECEIVED" : "PENDING";
}

/** Lab samples for one patient, newest sent first. 404 when unknown. */
export async function listPatientLabWorks(patientId: string): Promise<AdminLabWorkItem[]> {
  const prisma = requirePrisma();

  const patient = await prisma.patient.findUnique({
    where: { id: patientId },
    select: { id: true },
  });
  if (!patient) throw new AdminError("NOT_FOUND", "Patient not found.");

  const rows = await prisma.labWork.findMany({
    where: { patientId },
    orderBy: [{ dateSent: "desc" }, { createdAt: "desc" }, { id: "asc" }],
    select: ITEM_SELECT,
  });
  return rows.map(toItem);
}

/**
 * Paginated sample registry (Module 1) — search by patient name OR sample
 * id, filter by lab / status / sent-range / received-range, sortable,
 * paginated. "Clear filters" = send no parameters.
 */
export async function listLabSamples(
  query: AdminLabSamplesQuery,
): Promise<AdminLabSamplesPage | null> {
  const prisma = getPrisma();
  if (!prisma) return null;

  const page = query.page ?? 1;
  const pageSize = query.pageSize ?? 20;
  const search = query.q?.trim() || undefined;
  const sort: LabSampleSortKey = query.sort ?? "dateSent";
  const direction = query.dir ?? (sort === "patientName" ? "asc" : "desc");

  const where: Prisma.LabWorkWhereInput = {
    ...(query.labId ? { labId: query.labId } : {}),
    ...(query.status ? { status: query.status } : {}),
    ...(query.sentFrom || query.sentTo
      ? {
          dateSent: {
            ...(query.sentFrom ? { gte: dateOfKey(query.sentFrom) } : {}),
            ...(query.sentTo ? { lte: dateOfKey(query.sentTo) } : {}),
          },
        }
      : {}),
    ...(query.receivedFrom || query.receivedTo
      ? {
          receivedOn: {
            ...(query.receivedFrom ? { gte: dateOfKey(query.receivedFrom) } : {}),
            ...(query.receivedTo ? { lte: dateOfKey(query.receivedTo) } : {}),
          },
        }
      : {}),
    ...(search
      ? {
          OR: [
            { patient: { fullName: { contains: search, mode: "insensitive" } } },
            { sampleId: { contains: search, mode: "insensitive" } },
          ],
        }
      : {}),
  };

  const orderBy: Prisma.LabWorkOrderByWithRelationInput[] =
    sort === "patientName"
      ? [{ patient: { fullName: direction } }, { id: "asc" }]
      : sort === "amount"
        ? [{ costPaise: direction }, { id: "asc" }]
        : sort === "receivedOn"
          ? [{ receivedOn: direction }, { id: "asc" }]
          : [{ dateSent: direction }, { id: "asc" }];

  const [rows, total] = await Promise.all([
    prisma.labWork.findMany({
      where,
      orderBy,
      skip: (page - 1) * pageSize,
      take: pageSize,
      select: ITEM_SELECT,
    }),
    prisma.labWork.count({ where }),
  ]);

  return {
    samples: rows.map(toItem),
    pagination: {
      page,
      pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    },
  };
}

/** Shared create core — used by both the patient tab and the registry. */
async function createSample(
  patientId: string,
  input: CreateLabWorkInput,
  staffId: string,
): Promise<AdminLabWorkItem> {
  const prisma = requirePrisma();
  const status = initialStatus(input);

  try {
    const created = await prisma.$transaction(async (tx) => {
      const patient = await tx.patient.findUnique({
        where: { id: patientId },
        select: { id: true },
      });
      if (!patient) throw new AdminError("NOT_FOUND", "Patient not found.");

      // Registry link wins: the snapshot is re-read from the lab row.
      let labName = input.labName.trim();
      let labContact = input.labContact?.trim() || null;
      if (input.labId) {
        const lab = await resolveLab(tx, input.labId);
        labName = lab.name;
        labContact = lab.contact;
      }

      const sampleId = await allocateSampleId(tx, input.dateSent);
      const receivedOn = input.receivedOn ? dateOfKey(input.receivedOn) : null;

      const row = await tx.labWork.create({
        data: {
          patientId,
          sampleId,
          labId: input.labId ?? null,
          labName,
          labContact,
          instructions: input.instructions.trim(),
          toothNumber: input.toothNumber?.trim() || null,
          dateSent: dateOfKey(input.dateSent),
          expectedDate: input.expectedDate ? dateOfKey(input.expectedDate) : null,
          receivedOn,
          costPaise: input.costPaise ?? 0,
          paymentStatus: input.paymentStatus ?? "UNPAID",
          status,
          notes: input.notes?.trim() || null,
          createdBy: staffId,
          // The initial history entry makes the append-only trail complete
          // from birth: every order starts PENDING (or RECEIVED when the
          // sample came back on day one) somewhere.
          statusHistory: {
            create: {
              from: null,
              to: status,
              note: receivedOn
                ? `Order created — received on ${input.receivedOn}`
                : "Order created",
              changedBy: staffId,
            },
          },
        },
        select: ITEM_SELECT,
      });
      await tx.auditLog.create({
        data: {
          staffId,
          action: "labwork.create",
          entityType: "LabWork",
          entityId: row.id,
          metadata: {
            patientId,
            sampleId: row.sampleId,
            labName: row.labName,
            ...(input.labId ? { labId: input.labId } : {}),
            status,
          },
        },
      });
      return row;
    });
    return toItem(created);
  } catch (error) {
    // Lost a concurrent sample-id allocation race → unique constraint.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      throw new AdminError(
        "CONFLICT",
        "That sample id was just allocated to another sample — please retry.",
      );
    }
    throw error;
  }
}

/** Create a lab work order for one patient (patient tab, ADMIN) — audited. */
export async function createPatientLabWork(
  patientId: string,
  input: CreateLabWorkInput,
  staffId: string,
): Promise<AdminLabWorkItem> {
  return createSample(patientId, input, staffId);
}

/** Register a sample from the Laboratory page (patient chosen in the UI). */
export async function createLabSample(
  input: CreateLabWorkInput & { patientId: string },
  staffId: string,
): Promise<AdminLabWorkItem> {
  return createSample(input.patientId, input, staffId);
}

/**
 * Edit a sample (ADMIN) — field edits and/or a status advance.
 *
 * `receivedOn` is SERVER-ENFORCED: entering a date flips status to
 * RECEIVED, clearing it reverts to PENDING — each transition appends a
 * LabWorkStatusChange row (an explicit `status` in the same patch is
 * overridden by the receivedOn rule). All other field edits behave as in
 * Phase C: audited with the changed field names in the same transaction.
 */
export async function updateLabWork(
  id: string,
  input: UpdateLabWorkInput,
  staffId: string,
): Promise<AdminLabWorkItem> {
  const prisma = requirePrisma();

  try {
    const updated = await prisma.$transaction(async (tx) => {
      const current = await tx.labWork.findUnique({
        where: { id },
        select: { id: true, status: true, receivedOn: true, dateSent: true },
      });
      if (!current) throw new AdminError("NOT_FOUND", "Lab work order not found.");

      const data: {
        labId?: string | null;
        labName?: string;
        labContact?: string | null;
        instructions?: string;
        toothNumber?: string | null;
        dateSent?: Date;
        expectedDate?: Date | null;
        receivedOn?: Date | null;
        costPaise?: number;
        paymentStatus?: LabPaymentStatusKey;
        status?: LabWorkStatusKey | "RECEIVED";
        notes?: string | null;
      } = {};
      const fields: string[] = [];

      if (input.labId !== undefined) {
        if (input.labId === null) {
          data.labId = null;
        } else {
          const lab = await resolveLab(tx, input.labId);
          data.labId = lab.id;
          data.labName = lab.name; // snapshot re-read from the registry
          fields.push("labName");
        }
        fields.push("labId");
      }
      if (input.labName !== undefined) {
        data.labName = input.labName.trim();
        fields.push("labName");
      }
      if (input.labContact !== undefined) {
        data.labContact = input.labContact?.trim() || null;
        fields.push("labContact");
      }
      if (input.instructions !== undefined) {
        data.instructions = input.instructions.trim();
        fields.push("instructions");
      }
      if (input.toothNumber !== undefined) {
        data.toothNumber = input.toothNumber?.trim() || null;
        fields.push("toothNumber");
      }
      if (input.dateSent !== undefined) {
        data.dateSent = dateOfKey(input.dateSent);
        fields.push("dateSent");
      }
      if (input.expectedDate !== undefined) {
        data.expectedDate = input.expectedDate ? dateOfKey(input.expectedDate) : null;
        fields.push("expectedDate");
      }
      if (input.costPaise !== undefined) {
        data.costPaise = input.costPaise;
        fields.push("costPaise");
      }
      if (input.paymentStatus !== undefined) {
        data.paymentStatus = input.paymentStatus;
        fields.push("paymentStatus");
      }
      if (input.notes !== undefined) {
        data.notes = input.notes?.trim() || null;
        fields.push("notes");
      }

      // Explicit status advance (manual path — RECEIVED is not postable).
      let nextStatus = current.status as LabWorkStatusKey | "RECEIVED";
      let statusNote = input.statusNote?.trim() || null;
      let statusChanged = false;
      if (input.status !== undefined && input.status !== nextStatus) {
        nextStatus = input.status;
        statusChanged = true;
      }

      // receivedOn rule — SERVER-ENFORCED and authoritative over `status`.
      if (input.receivedOn !== undefined) {
        const receivedOn = input.receivedOn ? dateOfKey(input.receivedOn) : null;
        data.receivedOn = receivedOn;
        fields.push("receivedOn");
        const derived: LabWorkStatusKey | "RECEIVED" = input.receivedOn ? "RECEIVED" : "PENDING";
        if (derived !== nextStatus) {
          nextStatus = derived;
          statusChanged = true;
          statusNote = input.receivedOn
            ? `Received on ${input.receivedOn}`
            : "Received date cleared";
        }
      }

      // Invariant: status RECEIVED ⇔ receivedOn is set. A manual status
      // change cannot quietly disagree with the received date (and the
      // received-date rule already reverts a cleared date to PENDING).
      // Only enforced when this patch actually moves the status, so an
      // unrelated field edit can never be blocked by legacy data.
      if (statusChanged && nextStatus !== "RECEIVED") {
        const effectiveReceivedOn =
          input.receivedOn !== undefined ? input.receivedOn : current.receivedOn;
        if (effectiveReceivedOn) {
          throw new AdminError(
            "CONFLICT",
            "Clear the received date before changing this sample's status.",
          );
        }
      }

      if (statusChanged) {
        data.status = nextStatus;
        if (!fields.includes("status")) fields.push("status");
        // Append-only history — the previous row is never rewritten.
        await tx.labWorkStatusChange.create({
          data: {
            labWorkId: id,
            from: current.status as LabWorkStatusKey,
            to: nextStatus,
            note: statusNote,
            changedBy: staffId,
          },
        });
      }

      if (fields.length === 0) {
        // Nothing actually changed (e.g. status re-sent as the same value).
        const row = await tx.labWork.findUnique({ where: { id }, select: ITEM_SELECT });
        if (!row) throw new AdminError("NOT_FOUND", "Lab work order not found.");
        return row;
      }

      const row = await tx.labWork.update({
        where: { id },
        data,
        select: ITEM_SELECT,
      });
      await tx.auditLog.create({
        data: {
          staffId,
          action: "labwork.update",
          entityType: "LabWork",
          entityId: id,
          metadata: {
            fields,
            ...(statusChanged
              ? { statusFrom: current.status, statusTo: nextStatus }
              : {}),
            sampleId: row.sampleId,
          },
        },
      });
      return row;
    });
    return toItem(updated);
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      throw new AdminError(
        "CONFLICT",
        "That sample id is already in use — please retry.",
      );
    }
    throw error;
  }
}
