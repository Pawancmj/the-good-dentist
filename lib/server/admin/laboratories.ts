/**
 * Laboratory registry (Module 1) — ADMIN CRUD + audit.
 *
 * Design rules (mirrors admin/lab-work.ts):
 *  - Duplicate names are rejected CASE-INSENSITIVELY: a service-level check
 *    gives the friendly 409, and the raw `LOWER(name)` unique index in the
 *    migration is the concurrency backstop (P2002 → same 409).
 *  - Deactivated labs stay visible everywhere history renders, but cannot
 *    receive new samples (the sample service checks `active`).
 *  - Deletion is allowed ONLY when nothing references the lab (samples or
 *    expense rows) — otherwise 409 with "deactivate instead" guidance.
 *    The FK constraints (ON DELETE RESTRICT) are the hard backstop.
 *  - Every mutation writes its AuditLog row in the SAME transaction.
 *  - Returns `null` when no database is configured (route → 503).
 */

import { Prisma, type PrismaClient } from "@/generated/prisma/client";

import { getPrisma } from "../db";
import type { CreateLaboratoryInput, UpdateLaboratoryInput } from "../validation";
import { AdminError } from "./dashboard";

export { AdminError };

export type AdminLaboratory = {
  id: string;
  name: string;
  contact: string | null;
  active: boolean;
  /** Samples ever sent to this lab (delete guard + registry badges). */
  sampleCount: number;
  createdAt: string;
  updatedAt: string;
};

const LIST_SELECT = {
  id: true,
  name: true,
  contact: true,
  active: true,
  createdAt: true,
  updatedAt: true,
  _count: { select: { labWorks: true, payments: true } },
} satisfies Prisma.LaboratorySelect;

type LaboratoryRow = Prisma.LaboratoryGetPayload<{ select: typeof LIST_SELECT }>;

function requirePrisma(): PrismaClient {
  const prisma = getPrisma();
  if (!prisma) {
    throw new AdminError(
      "SERVICE_UNAVAILABLE",
      "The laboratory registry is temporarily unavailable — the database is not configured.",
    );
  }
  return prisma;
}

function toItem(row: LaboratoryRow): AdminLaboratory {
  return {
    id: row.id,
    name: row.name,
    contact: row.contact,
    active: row.active,
    sampleCount: row._count.labWorks,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Case-insensitive duplicate probe (the unique index is the backstop). */
async function findDuplicateName(
  tx: Prisma.TransactionClient,
  name: string,
  excludeId?: string,
): Promise<boolean> {
  const match = await tx.laboratory.findFirst({
    where: {
      name: { equals: name, mode: "insensitive" },
      ...(excludeId ? { id: { not: excludeId } } : {}),
    },
    select: { id: true },
  });
  return match !== null;
}

/** All labs, active first then alphabetical (history uses the same list). */
export async function listLaboratories(): Promise<AdminLaboratory[]> {
  const prisma = requirePrisma();
  const rows = await prisma.laboratory.findMany({
    orderBy: [{ active: "desc" }, { name: "asc" }],
    select: LIST_SELECT,
  });
  return rows.map(toItem);
}

/** Register a lab (ADMIN) — audited in the same transaction. */
export async function createLaboratory(
  input: CreateLaboratoryInput,
  staffId: string,
): Promise<AdminLaboratory> {
  const prisma = requirePrisma();
  const name = input.name.trim();

  try {
    const created = await prisma.$transaction(async (tx) => {
      if (await findDuplicateName(tx, name)) {
        throw new AdminError(
          "CONFLICT",
          `A laboratory named "${name}" already exists.`,
          { name: "A laboratory with this name already exists." },
        );
      }
      const row = await tx.laboratory.create({
        data: { name, contact: input.contact?.trim() || null },
        select: LIST_SELECT,
      });
      await tx.auditLog.create({
        data: {
          staffId,
          action: "laboratory.create",
          entityType: "Laboratory",
          entityId: row.id,
          metadata: { name: row.name },
        },
      });
      return row;
    });
    return toItem(created);
  } catch (error) {
    // Lost a concurrent duplicate-creation race → the LOWER(name) index.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      throw new AdminError("CONFLICT", `A laboratory named "${name}" already exists.`, {
        name: "A laboratory with this name already exists.",
      });
    }
    throw error;
  }
}

/** Rename / update contact / activate / deactivate (ADMIN) — audited. */
export async function updateLaboratory(
  id: string,
  input: UpdateLaboratoryInput,
  staffId: string,
): Promise<AdminLaboratory> {
  const prisma = requirePrisma();
  const name = input.name?.trim();

  try {
    const updated = await prisma.$transaction(async (tx) => {
      const current = await tx.laboratory.findUnique({
        where: { id },
        select: { id: true, name: true },
      });
      if (!current) throw new AdminError("NOT_FOUND", "Laboratory not found.");

      const data: { name?: string; contact?: string | null; active?: boolean } = {};
      const fields: string[] = [];

      if (name !== undefined && name !== current.name) {
        if (await findDuplicateName(tx, name, id)) {
          throw new AdminError(
            "CONFLICT",
            `A laboratory named "${name}" already exists.`,
            { name: "A laboratory with this name already exists." },
          );
        }
        data.name = name;
        fields.push("name");
      }
      if (input.contact !== undefined) {
        data.contact = input.contact?.trim() || null;
        fields.push("contact");
      }
      if (input.active !== undefined) {
        data.active = input.active;
        fields.push("active");
      }
      if (fields.length === 0) {
        const row = await tx.laboratory.findUnique({ where: { id }, select: LIST_SELECT });
        if (!row) throw new AdminError("NOT_FOUND", "Laboratory not found.");
        return row;
      }

      const row = await tx.laboratory.update({ where: { id }, data, select: LIST_SELECT });
      await tx.auditLog.create({
        data: {
          staffId,
          action: "laboratory.update",
          entityType: "Laboratory",
          entityId: id,
          metadata: { fields, name: row.name, ...(data.active !== undefined ? { active: data.active } : {}) },
        },
      });
      return row;
    });
    return toItem(updated);
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      throw new AdminError("CONFLICT", `A laboratory named "${name}" already exists.`, {
        name: "A laboratory with this name already exists.",
      });
    }
    throw error;
  }
}

/**
 * Delete a lab that has NEVER been used (ADMIN) — audited. Labs with any
 * sample or expense history are never deleted: 409 with deactivation
 * guidance (deactivation keeps history intact and is always available).
 */
export async function deleteLaboratory(id: string, staffId: string): Promise<void> {
  const prisma = requirePrisma();

  await prisma.$transaction(async (tx) => {
    const current = await tx.laboratory.findUnique({
      where: { id },
      select: { id: true, name: true, _count: { select: { labWorks: true, payments: true } } },
    });
    if (!current) throw new AdminError("NOT_FOUND", "Laboratory not found.");

    if (current._count.labWorks > 0 || current._count.payments > 0) {
      throw new AdminError(
        "CONFLICT",
        `"${current.name}" has ${current._count.labWorks} sample(s) or payment history — laboratories with history are never deleted. Deactivate it instead.`,
      );
    }

    await tx.laboratory.delete({ where: { id } });
    await tx.auditLog.create({
      data: {
        staffId,
        action: "laboratory.delete",
        entityType: "Laboratory",
        entityId: id,
        metadata: { name: current.name },
      },
    });
  });
}
