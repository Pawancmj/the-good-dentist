/**
 * Laboratory expenses (Module 1) — payments made TO a lab.
 *
 * Completely separate from patient invoice payments (`Payment`): different
 * table, different endpoints, different audit actions. Rules:
 *  - IMMUTABLE once created — there is deliberately no update/delete
 *    service or endpoint; a wrong entry is corrected by adding a note on
 *    the next entry, so the money history never rewrites itself.
 *  - Exact duplicates (same lab + date + amount + method + reference) are
 *    rejected with 409 — a service check gives the friendly message and
 *    the raw `LaboratoryPayment_dedupe_key` unique index is the backstop.
 *  - Every create writes its AuditLog row in the SAME transaction.
 *  - Money is integer PAISE end to end.
 */

import { Prisma, type PrismaClient } from "@/generated/prisma/client";

import { getPrisma } from "../db";
import type {
  AdminLabPaymentsQuery,
  CreateLaboratoryPaymentInput,
  PaymentMethodKey,
} from "../validation";
import { AdminError } from "./dashboard";

export { AdminError };

export type AdminLabPayment = {
  id: string;
  laboratoryId: string;
  laboratoryName: string;
  /** `YYYY-MM-DD` (clinic-local date money left the clinic). */
  paidOn: string;
  amountPaise: number;
  method: PaymentMethodKey;
  reference: string | null;
  note: string | null;
  /** Actor's display name; null when the staff account was deleted. */
  actor: string | null;
  createdAt: string;
};

export type AdminLabPaymentsPage = {
  payments: AdminLabPayment[];
  /** Sum of the FILTERED set (paise) — the ledger footer. */
  totalPaise: number;
  pagination: { page: number; pageSize: number; total: number; totalPages: number };
};

const PAYMENT_SELECT = {
  id: true,
  laboratoryId: true,
  paidOn: true,
  amountPaise: true,
  method: true,
  reference: true,
  note: true,
  createdAt: true,
  laboratory: { select: { name: true } },
  actor: { select: { fullName: true } },
} satisfies Prisma.LaboratoryPaymentSelect;

type PaymentRow = Prisma.LaboratoryPaymentGetPayload<{ select: typeof PAYMENT_SELECT }>;

function requirePrisma(): PrismaClient {
  const prisma = getPrisma();
  if (!prisma) {
    throw new AdminError(
      "SERVICE_UNAVAILABLE",
      "Laboratory payments are temporarily unavailable — the database is not configured.",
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

function toItem(row: PaymentRow): AdminLabPayment {
  return {
    id: row.id,
    laboratoryId: row.laboratoryId,
    laboratoryName: row.laboratory.name,
    paidOn: dateKeyOf(row.paidOn),
    amountPaise: row.amountPaise,
    method: row.method as PaymentMethodKey,
    reference: row.reference,
    note: row.note,
    actor: row.actor?.fullName ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

/** Create an expense entry (ADMIN) — immutable, audited in-transaction. */
export async function createLaboratoryPayment(
  input: CreateLaboratoryPaymentInput,
  staffId: string,
): Promise<AdminLabPayment> {
  const prisma = requirePrisma();
  const reference = input.reference?.trim() || null;

  try {
    const created = await prisma.$transaction(async (tx) => {
      const lab = await tx.laboratory.findUnique({
        where: { id: input.laboratoryId },
        select: { id: true, name: true },
      });
      if (!lab) throw new AdminError("NOT_FOUND", "Laboratory not found.");

      // Friendly duplicate check first (the unique index is the backstop).
      const duplicate = await tx.laboratoryPayment.findFirst({
        where: {
          laboratoryId: input.laboratoryId,
          paidOn: dateOfKey(input.paidOn),
          amountPaise: input.amountPaise,
          method: input.method,
          reference: reference === null ? null : reference,
        },
        select: { id: true },
      });
      if (duplicate) {
        throw new AdminError(
          "CONFLICT",
          "An identical payment to this laboratory already exists (same date, amount, method and reference).",
        );
      }

      const row = await tx.laboratoryPayment.create({
        data: {
          laboratoryId: input.laboratoryId,
          paidOn: dateOfKey(input.paidOn),
          amountPaise: input.amountPaise,
          method: input.method,
          reference,
          note: input.note?.trim() || null,
          createdBy: staffId,
        },
        select: PAYMENT_SELECT,
      });
      await tx.auditLog.create({
        data: {
          staffId,
          action: "laboratorypayment.create",
          entityType: "LaboratoryPayment",
          entityId: row.id,
          metadata: {
            laboratoryId: input.laboratoryId,
            laboratoryName: lab.name,
            paidOn: input.paidOn,
            amountPaise: input.amountPaise,
            method: input.method,
            reference,
          },
        },
      });
      return row;
    });
    return toItem(created);
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      throw new AdminError(
        "CONFLICT",
        "An identical payment to this laboratory already exists (same date, amount, method and reference).",
      );
    }
    throw error;
  }
}

/** Paginated expense ledger, newest first, with a filtered-set total. */
export async function listLaboratoryPayments(
  query: AdminLabPaymentsQuery,
): Promise<AdminLabPaymentsPage | null> {
  const prisma = getPrisma();
  if (!prisma) return null;

  const page = query.page ?? 1;
  const pageSize = query.pageSize ?? 20;

  const where: Prisma.LaboratoryPaymentWhereInput = {
    ...(query.laboratoryId ? { laboratoryId: query.laboratoryId } : {}),
    ...(query.method ? { method: query.method } : {}),
    ...(query.from || query.to
      ? {
          paidOn: {
            ...(query.from ? { gte: dateOfKey(query.from) } : {}),
            ...(query.to ? { lte: dateOfKey(query.to) } : {}),
          },
        }
      : {}),
  };

  const [rows, total, sum] = await Promise.all([
    prisma.laboratoryPayment.findMany({
      where,
      orderBy: [{ paidOn: "desc" }, { createdAt: "desc" }, { id: "asc" }],
      skip: (page - 1) * pageSize,
      take: pageSize,
      select: PAYMENT_SELECT,
    }),
    prisma.laboratoryPayment.count({ where }),
    prisma.laboratoryPayment.aggregate({ where, _sum: { amountPaise: true } }),
  ]);

  return {
    payments: rows.map(toItem),
    totalPaise: sum._sum.amountPaise ?? 0,
    pagination: {
      page,
      pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    },
  };
}
