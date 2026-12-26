/**
 * Invoices & payments (Phase D) — ADMIN-only CRUD + audit.
 *
 * Design rules (mirrors admin/lab-work.ts + schema invariants):
 *  - Money is integer PAISE end to end (never floats). The invoice TOTAL
 *    is always recomputed SERVER-SIDE from the line items — a client-sent
 *    total simply does not exist in the API.
 *  - Invoice numbers (TGD-YYYY-NNNN) are allocated from InvoiceCounter
 *    INSIDE the create transaction; the global unique constraint is the
 *    second line of defence against a concurrent duplicate.
 *  - Payments are IMMUTABLE: a correction NEVER edits the original row —
 *    it marks `voidedAt` on it and appends a CORRECTION row referencing
 *    it, so the full money history survives.
 *  - `paidPaise` and `status` are derived values, recomputed inside the
 *    same transaction as every payment write. The invoice row is locked
 *    (SELECT … FOR UPDATE) first, so two concurrent payments can never
 *    both pass the balance check.
 *  - A VOID invoice accepts no further payments, and an invoice with
 *    money received cannot be voided (correct the payments first).
 *  - Every mutation writes its AuditLog row in the SAME transaction.
 *  - Returns `null` when no database is configured (route → 503).
 */

import { Prisma, type PrismaClient } from "@/generated/prisma/client";

import { getPrisma } from "../db";
import type {
  CreateInvoiceInput,
  PaymentMethodKey,
  RecordPaymentInput,
  UpdateInvoiceInput,
} from "../validation";
import { AdminError } from "./dashboard";

export { AdminError };

export type InvoiceStatusKey = "UNPAID" | "PARTIALLY_PAID" | "PAID" | "VOID";
export type PaymentKindKey = "PAYMENT" | "CORRECTION";

export type AdminInvoiceLine = {
  id: string;
  description: string;
  quantity: number;
  unitPricePaise: number;
  amountPaise: number;
};

export type AdminInvoicePayment = {
  id: string;
  amountPaise: number;
  /** `YYYY-MM-DD` (clinic-local date money was received). */
  paidAt: string;
  method: PaymentMethodKey;
  kind: PaymentKindKey;
  /** For CORRECTION rows: the payment being replaced. */
  correctsId: string | null;
  /** Set when a correction superseded this row — excluded from totals. */
  voidedAt: string | null;
  note: string | null;
  actor: string | null;
  createdAt: string;
};

export type AdminInvoiceDetail = {
  id: string;
  invoiceNumber: string;
  /** `YYYY-MM-DD` (clinic-local calendar date). */
  invoiceDate: string;
  totalPaise: number;
  paidPaise: number;
  /** totalPaise − paidPaise (never negative). */
  balancePaise: number;
  status: InvoiceStatusKey;
  notes: string | null;
  author: string | null;
  createdAt: string;
  updatedAt: string;
  items: AdminInvoiceLine[];
  payments: AdminInvoicePayment[];
};

const ITEM_SELECT = {
  id: true,
  invoiceNumber: true,
  invoiceDate: true,
  totalPaise: true,
  paidPaise: true,
  status: true,
  notes: true,
  createdAt: true,
  updatedAt: true,
  author: { select: { fullName: true } },
  items: {
    orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
    select: {
      id: true,
      description: true,
      quantity: true,
      unitPricePaise: true,
      amountPaise: true,
    },
  },
  payments: {
    orderBy: [{ paidAt: "desc" }, { createdAt: "desc" }, { id: "asc" }],
    select: {
      id: true,
      amountPaise: true,
      paidAt: true,
      method: true,
      kind: true,
      correctsId: true,
      voidedAt: true,
      note: true,
      createdAt: true,
      actor: { select: { fullName: true } },
    },
  },
} satisfies Prisma.InvoiceSelect;

type InvoiceRow = Prisma.InvoiceGetPayload<{ select: typeof ITEM_SELECT }>;

function requirePrisma(): PrismaClient {
  const prisma = getPrisma();
  if (!prisma) {
    throw new AdminError(
      "SERVICE_UNAVAILABLE",
      "Invoices are temporarily unavailable — the database is not configured.",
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

/** Derived status from totals (VOID is set explicitly, never derived). */
function statusFor(totalPaise: number, paidPaise: number): InvoiceStatusKey {
  if (paidPaise <= 0) return "UNPAID";
  if (paidPaise >= totalPaise) return "PAID";
  return "PARTIALLY_PAID";
}

function toDetail(row: InvoiceRow): AdminInvoiceDetail {
  const balance = Math.max(0, row.totalPaise - row.paidPaise);
  return {
    id: row.id,
    invoiceNumber: row.invoiceNumber,
    invoiceDate: dateKeyOf(row.invoiceDate),
    totalPaise: row.totalPaise,
    paidPaise: row.paidPaise,
    balancePaise: balance,
    status: row.status as InvoiceStatusKey,
    notes: row.notes,
    author: row.author?.fullName ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    items: row.items.map((item) => ({ ...item })),
    payments: row.payments.map((payment) => ({
      id: payment.id,
      amountPaise: payment.amountPaise,
      paidAt: dateKeyOf(payment.paidAt),
      method: payment.method as PaymentMethodKey,
      kind: payment.kind as PaymentKindKey,
      correctsId: payment.correctsId,
      voidedAt: payment.voidedAt ? dateKeyOf(payment.voidedAt) : null,
      note: payment.note,
      actor: payment.actor?.fullName ?? null,
      createdAt: payment.createdAt.toISOString(),
    })),
  };
}

/** Invoices for one patient (newest issue date first). 404 when unknown. */
export async function listPatientInvoices(patientId: string): Promise<AdminInvoiceDetail[]> {
  const prisma = requirePrisma();

  const patient = await prisma.patient.findUnique({
    where: { id: patientId },
    select: { id: true },
  });
  if (!patient) throw new AdminError("NOT_FOUND", "Patient not found.");

  const rows = await prisma.invoice.findMany({
    where: { patientId },
    orderBy: [{ invoiceDate: "desc" }, { createdAt: "desc" }, { id: "asc" }],
    select: ITEM_SELECT,
  });
  return rows.map(toDetail);
}

/** One invoice (newest… ) with items + payments. 404 when unknown. */
export async function getInvoice(id: string): Promise<AdminInvoiceDetail> {
  const prisma = requirePrisma();

  const row = await prisma.invoice.findUnique({ where: { id }, select: ITEM_SELECT });
  if (!row) throw new AdminError("NOT_FOUND", "Invoice not found.");
  return toDetail(row);
}

/**
 * Create an invoice with its line items (ADMIN) — the total is computed
 * here from the lines and the number is allocated in the same
 * transaction as the insert + audit row.
 */
export async function createPatientInvoice(
  patientId: string,
  input: CreateInvoiceInput,
  staffId: string,
): Promise<AdminInvoiceDetail> {
  const prisma = requirePrisma();
  const year = Number(input.invoiceDate.slice(0, 4));
  const totalPaise = input.items.reduce(
    (sum, line) => sum + line.quantity * line.unitPricePaise,
    0,
  );

  let created: InvoiceRow;
  try {
    created = await prisma.$transaction(async (tx) => {
      const patient = await tx.patient.findUnique({
        where: { id: patientId },
        select: { id: true },
      });
      if (!patient) throw new AdminError("NOT_FOUND", "Patient not found.");

      // Allocate TGD-YYYY-NNNN atomically. Upsert + increment is safe under
      // concurrency (the unique index serialises writers); the unique
      // invoiceNumber constraint catches any residual race as a final backstop.
      const counter = await tx.invoiceCounter.upsert({
        where: { year },
        create: { year, next: 2 },
        update: { next: { increment: 1 } },
        select: { next: true },
      });
      const invoiceNumber = `TGD-${year}-${String(counter.next - 1).padStart(4, "0")}`;

      const invoice = await tx.invoice.create({
        data: {
          invoiceNumber,
          patientId,
          invoiceDate: dateOfKey(input.invoiceDate),
          totalPaise, // server-computed — never from input
          paidPaise: 0,
          status: "UNPAID",
          notes: input.notes?.trim() || null,
          createdBy: staffId,
          items: {
            create: input.items.map((line, index) => ({
              description: line.description,
              quantity: line.quantity,
              unitPricePaise: line.unitPricePaise,
              amountPaise: line.quantity * line.unitPricePaise, // server-computed
              sortOrder: index,
            })),
          },
        },
        select: ITEM_SELECT,
      });

      await tx.auditLog.create({
        data: {
          staffId,
          action: "invoice.create",
          entityType: "Invoice",
          entityId: invoice.id,
          metadata: {
            patientId,
            invoiceNumber,
            totalPaise,
            itemCount: input.items.length,
          },
        },
      });
      return invoice;
    });
  } catch (error) {
    // Lost a concurrent number-allocation race → unique constraint (the
    // counter itself is serialised by the upsert, so this is the backstop).
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      (error.code === "P2002" || error.code === "P2034")
    ) {
      throw new AdminError(
        "CONFLICT",
        "That invoice number was just allocated to another invoice — please retry.",
      );
    }
    throw error;
  }

  return toDetail(created);
}

/**
 * Void an invoice and/or edit its notes (ADMIN).
 *
 * Void rules: an invoice that has received money (paidPaise > 0) cannot
 * be voided — correct the payments first so the money history stays
 * intact. Voiding is final (no un-void in V1).
 */
export async function updateInvoice(
  id: string,
  input: UpdateInvoiceInput,
  staffId: string,
): Promise<AdminInvoiceDetail> {
  const prisma = requirePrisma();

  const updated = await prisma.$transaction(async (tx) => {
    const current = await tx.invoice.findUnique({
      where: { id },
      select: { id: true, status: true, paidPaise: true },
    });
    if (!current) throw new AdminError("NOT_FOUND", "Invoice not found.");

    const data: { status?: InvoiceStatusKey; notes?: string | null } = {};
    const fields: string[] = [];
    let voided = false;

    if (input.action === "void") {
      if (current.status === "VOID") {
        throw new AdminError("CONFLICT", "This invoice is already void.");
      }
      if (current.paidPaise > 0) {
        throw new AdminError(
          "CONFLICT",
          "This invoice has payments recorded — correct the payments before voiding it.",
        );
      }
      data.status = "VOID";
      fields.push("status");
      voided = true;
    }
    if (input.notes !== undefined) {
      data.notes = input.notes?.trim() || null;
      fields.push("notes");
    }

    const row = await tx.invoice.update({ where: { id }, data, select: ITEM_SELECT });
    await tx.auditLog.create({
      data: {
        staffId,
        action: "invoice.update",
        entityType: "Invoice",
        entityId: id,
        metadata: {
          fields,
          ...(voided ? { statusTo: "VOID" } : {}),
          invoiceNumber: row.invoiceNumber,
        },
      },
    });
    return row;
  });

  return toDetail(updated);
}

/**
 * Record a payment (ADMIN) — or a CORRECTION of an earlier payment.
 *
 * Concurrency: the invoice row is locked FOR UPDATE first, so the
 * balance check (projected paid ≤ total) is race-free even when two
 * payments land at the same instant. A correction voids the original
 * row (never edits it) and the new row references it via `correctsId`.
 */
export async function recordPayment(
  invoiceId: string,
  input: RecordPaymentInput,
  staffId: string,
): Promise<{ payment: AdminInvoicePayment; paidPaise: number; status: InvoiceStatusKey }> {
  const prisma = requirePrisma();

  return prisma.$transaction(async (tx) => {
    // Row lock — serialises concurrent payments on this invoice.
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM "Invoice" WHERE id = ${invoiceId} FOR UPDATE`;
    if (locked.length === 0) throw new AdminError("NOT_FOUND", "Invoice not found.");

    const invoice = await tx.invoice.findUnique({
      where: { id: invoiceId },
      select: {
        id: true,
        invoiceNumber: true,
        status: true,
        totalPaise: true,
        payments: {
          select: { id: true, amountPaise: true, voidedAt: true },
        },
      },
    });
    if (!invoice) throw new AdminError("NOT_FOUND", "Invoice not found.");
    if (invoice.status === "VOID") {
      throw new AdminError("CONFLICT", "A void invoice cannot receive payments.");
    }

    let original: { id: string; amountPaise: number } | null = null;
    if (input.correctsId) {
      const found = invoice.payments.find((payment) => payment.id === input.correctsId);
      if (!found) {
        throw new AdminError("CONFLICT", "That payment does not belong to this invoice.");
      }
      if (found.voidedAt) {
        throw new AdminError("CONFLICT", "That payment has already been corrected.");
      }
      original = { id: found.id, amountPaise: found.amountPaise };
    }

    const currentPaid = invoice.payments
      .filter((payment) => !payment.voidedAt)
      .reduce((sum, payment) => sum + payment.amountPaise, 0);
    const projected = currentPaid - (original?.amountPaise ?? 0) + input.amountPaise;
    if (projected > invoice.totalPaise) {
      throw new AdminError(
        "CONFLICT",
        "That amount exceeds the balance due on this invoice.",
      );
    }

    const kind: PaymentKindKey = original ? "CORRECTION" : "PAYMENT";
    const payment = await tx.payment.create({
      data: {
        invoiceId,
        amountPaise: input.amountPaise,
        paidAt: dateOfKey(input.paidAt),
        method: input.method,
        kind,
        correctsId: original?.id ?? null,
        note: input.note?.trim() || null,
        createdBy: staffId,
      },
      select: {
        id: true,
        amountPaise: true,
        paidAt: true,
        method: true,
        kind: true,
        correctsId: true,
        voidedAt: true,
        note: true,
        createdAt: true,
        actor: { select: { fullName: true } },
      },
    });

    // The original row is NEVER edited except to mark it superseded.
    if (original) {
      await tx.payment.update({
        where: { id: original.id },
        data: { voidedAt: new Date() },
      });
    }

    const status = statusFor(invoice.totalPaise, projected);
    await tx.invoice.update({
      where: { id: invoiceId },
      data: { paidPaise: projected, status },
    });

    await tx.auditLog.create({
      data: {
        staffId,
        action: "payment.create",
        entityType: "Payment",
        entityId: payment.id,
        metadata: {
          invoiceId,
          invoiceNumber: invoice.invoiceNumber,
          amountPaise: input.amountPaise,
          method: input.method,
          kind,
          ...(original
            ? { correctsId: original.id, voidedAmountPaise: original.amountPaise }
            : {}),
        },
      },
    });

    return {
      payment: {
        id: payment.id,
        amountPaise: payment.amountPaise,
        paidAt: dateKeyOf(payment.paidAt),
        method: payment.method as PaymentMethodKey,
        kind: payment.kind as PaymentKindKey,
        correctsId: payment.correctsId,
        voidedAt: payment.voidedAt ? dateKeyOf(payment.voidedAt) : null,
        note: payment.note,
        actor: payment.actor?.fullName ?? null,
        createdAt: payment.createdAt.toISOString(),
      },
      paidPaise: projected,
      status,
    };
  });
}
