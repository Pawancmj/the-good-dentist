/**
 * Lab work orders (Phase C) — ADMIN-only CRUD + audit.
 *
 * Design rules (mirrors admin/dental-records.ts):
 *  - Every mutation writes its AuditLog row inside the SAME transaction
 *    as the data change (labwork.create / labwork.update).
 *  - A status change APPENDS a LabWorkStatusChange row — history is
 *    append-only; the current status never hides its past, and the
 *    original row is never rewritten.
 *  - `dateSent` / `expectedDate` are clinic-local calendar dates (DATE
 *    columns); the string form sent to clients is always `YYYY-MM-DD`.
 *  - Money is integer PAISE end to end (never floats); the server only
 *    ever stores what zod validated as a whole number.
 *  - Returns `null` when no database is configured (route → 503).
 */

import type { Prisma, PrismaClient } from "@/generated/prisma/client";

import { getPrisma } from "../db";
import type { CreateLabWorkInput, LabWorkStatusKey, UpdateLabWorkInput } from "../validation";
import { AdminError } from "./dashboard";

export { AdminError };

export type AdminLabWorkStatusChange = {
  id: string;
  from: LabWorkStatusKey | null;
  to: LabWorkStatusKey;
  note: string | null;
  /** Actor's display name; null when the staff account was deleted. */
  actor: string | null;
  createdAt: string;
};

export type AdminLabWorkItem = {
  id: string;
  patientId: string;
  patientName: string;
  labName: string;
  labContact: string | null;
  instructions: string;
  /** `YYYY-MM-DD` (clinic-local calendar date). */
  dateSent: string;
  expectedDate: string | null;
  costPaise: number;
  status: LabWorkStatusKey;
  /** Author's display name; null when the staff account was deleted. */
  author: string | null;
  createdAt: string;
  updatedAt: string;
  /** Status history, newest first (append-only). */
  history: AdminLabWorkStatusChange[];
};

const ITEM_SELECT = {
  id: true,
  patientId: true,
  labName: true,
  labContact: true,
  instructions: true,
  dateSent: true,
  expectedDate: true,
  costPaise: true,
  status: true,
  createdAt: true,
  updatedAt: true,
  patient: { select: { fullName: true } },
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
    patientId: row.patientId,
    patientName: row.patient.fullName,
    labName: row.labName,
    labContact: row.labContact,
    instructions: row.instructions,
    dateSent: dateKeyOf(row.dateSent),
    expectedDate: row.expectedDate ? dateKeyOf(row.expectedDate) : null,
    costPaise: row.costPaise,
    status: row.status as LabWorkStatusKey,
    author: row.author?.fullName ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    history: row.statusHistory.map((change) => ({
      id: change.id,
      from: change.from as LabWorkStatusKey | null,
      to: change.to as LabWorkStatusKey,
      note: change.note,
      actor: change.actor?.fullName ?? null,
      createdAt: change.createdAt.toISOString(),
    })),
  };
}

/** Lab work orders for one patient, newest sent first. 404 when unknown. */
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

/** Create a lab work order (ADMIN) — audited in the same transaction. */
export async function createPatientLabWork(
  patientId: string,
  input: CreateLabWorkInput,
  staffId: string,
): Promise<AdminLabWorkItem> {
  const prisma = requirePrisma();

  const created = await prisma.$transaction(async (tx) => {
    const patient = await tx.patient.findUnique({
      where: { id: patientId },
      select: { id: true },
    });
    if (!patient) throw new AdminError("NOT_FOUND", "Patient not found.");

    const row = await tx.labWork.create({
      data: {
        patientId,
        labName: input.labName.trim(),
        labContact: input.labContact?.trim() || null,
        instructions: input.instructions.trim(),
        dateSent: dateOfKey(input.dateSent),
        expectedDate: input.expectedDate ? dateOfKey(input.expectedDate) : null,
        costPaise: input.costPaise ?? 0,
        status: "PENDING",
        createdBy: staffId,
        // The initial history entry makes the append-only trail complete
        // from birth: every order starts PENDING somewhere.
        statusHistory: {
          create: { from: null, to: "PENDING", note: "Order created", changedBy: staffId },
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
        metadata: { patientId, labName: row.labName },
      },
    });
    return row;
  });

  return toItem(created);
}

/**
 * Edit a lab work order (ADMIN) — field edits and/or a status advance.
 * A status change appends a LabWorkStatusChange row and is audited with
 * the changed field names (including `status`).
 */
export async function updateLabWork(
  id: string,
  input: UpdateLabWorkInput,
  staffId: string,
): Promise<AdminLabWorkItem> {
  const prisma = requirePrisma();

  const updated = await prisma.$transaction(async (tx) => {
    const current = await tx.labWork.findUnique({
      where: { id },
      select: { id: true, status: true },
    });
    if (!current) throw new AdminError("NOT_FOUND", "Lab work order not found.");

    const data: {
      labName?: string;
      labContact?: string | null;
      instructions?: string;
      expectedDate?: Date | null;
      costPaise?: number;
      status?: LabWorkStatusKey;
    } = {};
    const fields: string[] = [];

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
    if (input.expectedDate !== undefined) {
      data.expectedDate = input.expectedDate ? dateOfKey(input.expectedDate) : null;
      fields.push("expectedDate");
    }
    if (input.costPaise !== undefined) {
      data.costPaise = input.costPaise;
      fields.push("costPaise");
    }

    const statusChanging =
      input.status !== undefined && input.status !== (current.status as LabWorkStatusKey);
    if (statusChanging && input.status) {
      data.status = input.status;
      fields.push("status");
      // Append-only history — the previous row is never rewritten.
      await tx.labWorkStatusChange.create({
        data: {
          labWorkId: id,
          from: current.status as LabWorkStatusKey,
          to: input.status,
          note: input.statusNote?.trim() || null,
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
          ...(statusChanging
            ? { statusFrom: current.status, statusTo: input.status }
            : {}),
        },
      },
    });
    return row;
  });

  return toItem(updated);
}
