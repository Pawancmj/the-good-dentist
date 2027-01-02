/**
 * Invoices & payments (Phase D + Modules 2–5) — ADMIN CRUD + audit.
 *
 * Design rules (mirrors admin/lab-work.ts + schema invariants):
 *  - Money is integer PAISE end to end (never floats). Every total is
 *    recomputed SERVER-SIDE from the line items — a client-sent total
 *    simply does not exist in the API (see `computeInvoiceTotals`).
 *  - Invoice numbers (TGD-YYYY-NNNN) are allocated from InvoiceCounter
 *    INSIDE the transaction; the global unique constraint is the second
 *    line of defence against a concurrent duplicate. Drafts hold their
 *    number too (decision: "Save as draft + Generate" — the number is
 *    reserved when the draft is saved; Generate finalises DRAFT → UNPAID).
 *  - Lab lines (kind=LAB) claim their LabWork through the unique
 *    `InvoiceItem.labWorkId` index: one sample can appear on at most one
 *    invoice (duplicate-billing prevention + partial invoicing). The
 *    tooth/lab-name/amount snapshots on the item are immutable history;
 *    VOID severs the claim so the sample becomes billable again.
 *  - The invoice-specific lab amount is editable in the wizard and is
 *    NEVER written back to the original lab cost (`LabWork.costPaise`).
 *  - `previousOutstandingPaise` is a SERVER-computed snapshot of the
 *    patient's other invoices at save/generate time (drafts and voids
 *    excluded) — historical invoices keep their own financials.
 *  - Payments are IMMUTABLE: a correction NEVER edits the original row —
 *    it marks `voidedAt` on it and appends a CORRECTION row referencing
 *    it, so the full money history survives.
 *  - `paidPaise` and `status` are derived values, recomputed inside the
 *    same transaction as every payment write. The invoice row is locked
 *    (SELECT … FOR UPDATE) first, so two concurrent payments can never
 *    both pass the balance check. DRAFT invoices accept no payments.
 *  - A VOID invoice accepts no further payments, and an invoice with
 *    money received cannot be voided (correct the payments first).
 *  - WhatsApp sharing mints a signed, expiring link (lib/server/
 *    invoice-share.ts), checks messaging consent SERVER-SIDE (fail
 *    closed) and audits every attempt — opening WhatsApp is never
 *    claimed as delivery.
 *  - Every mutation writes its AuditLog row in the SAME transaction.
 *  - Returns `null` when no database is configured (route → 503).
 */

import { SITE_URL } from "@/lib/constants";
import { Prisma, type PrismaClient } from "@/generated/prisma/client";

import { getPrisma } from "../db";
import { getSessionSecret } from "../env";
import { INVOICE_SHARE_TTL_SECONDS, mintInvoiceShareToken } from "../invoice-share";
import type {
  AdminInvoiceHistoryQuery,
  CreateInvoiceInput,
  EligibleLabWorkQuery,
  InvoiceDiscountTypeKey,
  InvoiceWizardInput,
  PaymentMethodKey,
  RecordPaymentInput,
  UpdateInvoiceInput,
} from "../validation";
import { AdminError } from "./dashboard";

export { AdminError };

export type InvoiceStatusKey = "DRAFT" | "UNPAID" | "PARTIALLY_PAID" | "PAID" | "VOID";
export type PaymentKindKey = "PAYMENT" | "CORRECTION";
export type InvoiceItemKindKey = "LAB" | "DENTIST";

export type AdminInvoiceLine = {
  id: string;
  kind: InvoiceItemKindKey;
  /** LAB lines: the sample this charge bills (null once VOID-severed). */
  labWorkId: string | null;
  toothNumber: string | null;
  labName: string | null;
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
  patientId: string;
  patientName: string;
  patientPhone: string;
  /** `YYYY-MM-DD` (clinic-local calendar date). */
  invoiceDate: string;
  /** Σ line items (paise) — server-computed. */
  subtotalPaise: number;
  discountPaise: number;
  discountType: InvoiceDiscountTypeKey;
  discountValue: number;
  previousOutstandingPaise: number;
  advancePaise: number;
  /** Grand total = max(0, subtotal − discount) + previous outstanding. */
  totalPaise: number;
  paidPaise: number;
  /** Remaining = max(0, grand total − advance − recorded payments). */
  balancePaise: number;
  status: InvoiceStatusKey;
  doctorId: string | null;
  doctorName: string | null;
  doctorQualifications: string | null;
  notes: string | null;
  author: string | null;
  createdAt: string;
  updatedAt: string;
  items: AdminInvoiceLine[];
  payments: AdminInvoicePayment[];
};

/** One row of the invoice history table. */
export type AdminInvoiceHistoryRow = {
  id: string;
  invoiceNumber: string;
  patientName: string;
  invoiceDate: string;
  doctorName: string | null;
  subtotalPaise: number;
  totalPaise: number;
  paidPaise: number;
  balancePaise: number;
  status: InvoiceStatusKey;
  createdAt: string;
};

export type AdminInvoiceHistoryPage = {
  invoices: AdminInvoiceHistoryRow[];
  pagination: { page: number; pageSize: number; total: number; totalPages: number };
};

/** An unbilled sample shown in the wizard's lab-charges step. */
export type EligibleLabSample = {
  labWorkId: string;
  sampleId: string;
  instructions: string;
  toothNumber: string | null;
  labName: string;
  /** `YYYY-MM-DD` */
  dateSent: string;
  receivedOn: string | null;
  costPaise: number;
  status: string;
  /** Set when the sample is already selected on the invoice being edited. */
  selected: { itemId: string; quantity: number; unitPricePaise: number } | null;
};

/** A sample already billed by ANOTHER invoice (the "already invoiced" badge). */
export type AlreadyInvoicedLabSample = {
  labWorkId: string;
  sampleId: string;
  instructions: string;
  toothNumber: string | null;
  labName: string;
  costPaise: number;
  invoiceId: string;
  invoiceNumber: string;
  invoiceStatus: InvoiceStatusKey;
  quantity: number;
  unitPricePaise: number;
  amountPaise: number;
};

export type EligibleLabWorkResult = {
  eligible: EligibleLabSample[];
  invoiced: AlreadyInvoicedLabSample[];
};

/** Result of minting a WhatsApp share link — the message is pre-filled,
 *  delivery happens only when the staff member presses send. */
export type InvoiceShareResult = {
  /** Signed, expiring link to the patient-facing invoice page. */
  url: string;
  /** click-to-chat URL with the pre-filled message (opens WhatsApp). */
  waUrl: string;
  message: string;
  expiresAt: string;
};

const ITEM_SELECT = {
  id: true,
  invoiceNumber: true,
  invoiceDate: true,
  subtotalPaise: true,
  discountPaise: true,
  discountType: true,
  discountValue: true,
  previousOutstandingPaise: true,
  advancePaise: true,
  totalPaise: true,
  paidPaise: true,
  status: true,
  doctorId: true,
  doctorName: true,
  doctorQualifications: true,
  notes: true,
  createdAt: true,
  updatedAt: true,
  patientId: true,
  patient: { select: { fullName: true, phone: true } },
  author: { select: { fullName: true } },
  items: {
    orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
    select: {
      id: true,
      kind: true,
      labWorkId: true,
      toothNumber: true,
      labName: true,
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

/**
 * Derived status from totals (VOID is set explicitly, never derived).
 * An advance counts toward coverage: covered = advance + recorded payments.
 * Legacy invoices (advance 0) behave exactly as before.
 */
function statusFor(totalPaise: number, paidPaise: number, advancePaise: number): InvoiceStatusKey {
  if (paidPaise <= 0 && advancePaise <= 0) return "UNPAID";
  if (paidPaise + advancePaise >= totalPaise) return "PAID";
  return "PARTIALLY_PAID";
}

/* ------------------------------------------------------------------ *
 * Server-side totals — pure, unit-tested, never trusting the client
 * ------------------------------------------------------------------ */

export type InvoiceTotalsInput = {
  labItems: readonly { quantity: number; unitPricePaise: number }[];
  dentistItems: readonly { quantity: number; unitPricePaise: number }[];
  discountType: InvoiceDiscountTypeKey;
  /** PERCENT → basis points (10000 = 100%); FIXED → paise. */
  discountValue: number;
  previousOutstandingPaise: number;
  advancePaise: number;
};

export type InvoiceTotals = {
  subtotalPaise: number;
  discountPaise: number;
  grandTotalPaise: number;
  remainingPaise: number;
};

/**
 * The single source of truth for invoice money:
 *   Subtotal    = Σ(quantity × unitPrice) over lab + dentist lines
 *   Discount    = PERCENT: round(subtotal × bps / 10000) — clamped to
 *                 [0, subtotal]; FIXED: min(value, subtotal) — clamped
 *   GrandTotal  = max(0, subtotal − discount) + max(0, previousOutstanding)
 *   Remaining   = max(0, grandTotal − advance)   (payments subtract later)
 * Everything is integer paise; a grand total can never be negative.
 */
export function computeInvoiceTotals(input: InvoiceTotalsInput): InvoiceTotals {
  const allLines = [...input.labItems, ...input.dentistItems];
  const subtotalPaise = allLines.reduce(
    (sum, line) => sum + line.quantity * line.unitPricePaise,
    0,
  );

  let discountPaise = 0;
  if (input.discountType === "PERCENT") {
    const bps = Math.max(0, Math.min(input.discountValue, 10_000));
    discountPaise = Math.round((subtotalPaise * bps) / 10_000);
  } else if (input.discountType === "FIXED") {
    discountPaise = Math.max(0, input.discountValue);
  }
  discountPaise = Math.max(0, Math.min(discountPaise, subtotalPaise));

  const grandTotalPaise =
    Math.max(0, subtotalPaise - discountPaise) +
    Math.max(0, input.previousOutstandingPaise);
  const remainingPaise = Math.max(0, grandTotalPaise - Math.max(0, input.advancePaise));

  return { subtotalPaise, discountPaise, grandTotalPaise, remainingPaise };
}

/* ------------------------------------------------------------------ *
 * Shared internals
 * ------------------------------------------------------------------ */

function toDetail(row: InvoiceRow): AdminInvoiceDetail {
  const balance = Math.max(0, row.totalPaise - row.advancePaise - row.paidPaise);
  return {
    id: row.id,
    invoiceNumber: row.invoiceNumber ?? "",
    patientId: row.patientId,
    patientName: row.patient.fullName,
    patientPhone: row.patient.phone,
    invoiceDate: dateKeyOf(row.invoiceDate),
    subtotalPaise: row.subtotalPaise,
    discountPaise: row.discountPaise,
    discountType: row.discountType as InvoiceDiscountTypeKey,
    discountValue: row.discountValue,
    previousOutstandingPaise: row.previousOutstandingPaise,
    advancePaise: row.advancePaise,
    totalPaise: row.totalPaise,
    paidPaise: row.paidPaise,
    balancePaise: balance,
    status: row.status as InvoiceStatusKey,
    doctorId: row.doctorId,
    doctorName: row.doctorName,
    doctorQualifications: row.doctorQualifications,
    notes: row.notes,
    author: row.author?.fullName ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    items: row.items.map((item) => ({
      ...item,
      kind: item.kind as InvoiceItemKindKey,
    })),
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

/** Snapshot the treating doctor (name + qualifications) for history. */
async function resolveDoctor(
  tx: Prisma.TransactionClient,
  doctorId: string,
): Promise<{ id: string; name: string; qualifications: string[] }> {
  const doctor = await tx.doctor.findUnique({
    where: { id: doctorId },
    select: { id: true, name: true, qualifications: true },
  });
  if (!doctor) throw new AdminError("NOT_FOUND", "Doctor not found.");
  return doctor;
}

/**
 * The patient's outstanding balance across their OTHER finalised invoices
 * (drafts and voids excluded; `excludeInvoiceId` never counts itself).
 * Callers hold the per-patient invoice lock first — see
 * `lockPatientInvoices` — so two concurrent invoices can't both snapshot
 * the same outstanding amount.
 */
async function computePreviousOutstanding(
  tx: Prisma.TransactionClient,
  patientId: string,
  excludeInvoiceId?: string,
): Promise<number> {
  const rows = await tx.invoice.findMany({
    where: {
      patientId,
      status: { notIn: ["DRAFT", "VOID"] },
      ...(excludeInvoiceId ? { id: { not: excludeInvoiceId } } : {}),
    },
    select: { totalPaise: true, advancePaise: true, paidPaise: true },
  });
  return rows.reduce(
    (sum, invoice) =>
      sum + Math.max(0, invoice.totalPaise - invoice.advancePaise - invoice.paidPaise),
    0,
  );
}

/** Row-level lock over a patient's finalised invoices (concurrency). */
async function lockPatientInvoices(
  tx: Prisma.TransactionClient,
  patientId: string,
): Promise<void> {
  await tx.$queryRaw`
    SELECT id FROM "Invoice"
    WHERE "patientId" = ${patientId} AND status NOT IN ('DRAFT', 'VOID')
    FOR UPDATE`;
}

/**
 * Validate the wizard's lab lines against the database: every sample
 * exists, belongs to this patient, appears at most once in the payload,
 * and is not claimed by ANOTHER invoice (the unique index is the
 * backstop). Returns the immutable snapshots to write on the items.
 */
async function validateLabLines(
  tx: Prisma.TransactionClient,
  patientId: string,
  lines: readonly { labWorkId: string }[],
  currentInvoiceId?: string,
): Promise<Map<string, { toothNumber: string | null; labName: string; sampleId: string }>> {
  const snapshots = new Map<string, { toothNumber: string | null; labName: string; sampleId: string }>();
  const seen = new Set<string>();

  for (const line of lines) {
    if (seen.has(line.labWorkId)) {
      throw new AdminError("CONFLICT", "The same lab sample is selected twice.");
    }
    seen.add(line.labWorkId);

    const sample = await tx.labWork.findUnique({
      where: { id: line.labWorkId },
      select: {
        id: true,
        sampleId: true,
        patientId: true,
        labName: true,
        toothNumber: true,
      },
    });
    if (!sample) throw new AdminError("NOT_FOUND", "Lab sample not found.");
    if (sample.patientId !== patientId) {
      throw new AdminError("CONFLICT", "That lab sample belongs to a different patient.");
    }

    const claim = await tx.invoiceItem.findFirst({
      where: { labWorkId: line.labWorkId },
      select: { invoiceId: true, invoice: { select: { invoiceNumber: true } } },
    });
    if (claim && claim.invoiceId !== currentInvoiceId) {
      throw new AdminError(
        "CONFLICT",
        `Sample ${sample.sampleId} is already invoiced on ${claim.invoice.invoiceNumber ?? "another invoice"}.`,
      );
    }

    snapshots.set(line.labWorkId, {
      toothNumber: sample.toothNumber,
      labName: sample.labName,
      sampleId: sample.sampleId,
    });
  }
  return snapshots;
}

/** Map a unique-constraint race to the friendliest honest message. */
function mapP2002(error: unknown): AdminError | null {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") {
    return null;
  }
  const target = Array.isArray(error.meta?.target) ? error.meta.target.join(",") : "";
  if (target.includes("invoiceNumber")) {
    return new AdminError(
      "CONFLICT",
      "That invoice number was just allocated to another invoice — please retry.",
    );
  }
  if (target.includes("labWorkId")) {
    return new AdminError(
      "CONFLICT",
      "One of those lab samples was just added to another invoice — please refresh.",
    );
  }
  if (target.includes("sampleId")) {
    return new AdminError("CONFLICT", "That sample id is already in use — please retry.");
  }
  return new AdminError("CONFLICT", "A concurrent update conflicted — please retry.");
}

/** Build the items array (lab lines first, then dentist charges). */
function buildItemData(
  input: InvoiceWizardInput,
  snapshots: Map<string, { toothNumber: string | null; labName: string; sampleId: string }>,
): Prisma.InvoiceItemCreateWithoutInvoiceInput[] {
  const items: Prisma.InvoiceItemCreateWithoutInvoiceInput[] = [];
  input.labItems.forEach((line, index) => {
    const snapshot = snapshots.get(line.labWorkId);
    if (!snapshot) throw new AdminError("NOT_FOUND", "Lab sample not found.");
    items.push({
      kind: "LAB",
      labWork: { connect: { id: line.labWorkId } },
      toothNumber: snapshot.toothNumber,
      labName: snapshot.labName,
      description: `Lab work — ${snapshot.sampleId}`,
      quantity: line.quantity,
      unitPricePaise: line.unitPricePaise,
      amountPaise: line.quantity * line.unitPricePaise, // server-computed
      sortOrder: index,
    });
  });
  input.dentistItems.forEach((line, index) => {
    items.push({
      kind: "DENTIST",
      description: line.description,
      quantity: line.quantity,
      unitPricePaise: line.unitPricePaise,
      amountPaise: line.quantity * line.unitPricePaise, // server-computed
      sortOrder: input.labItems.length + index,
    });
  });
  return items;
}

/* ------------------------------------------------------------------ *
 * Reads
 * ------------------------------------------------------------------ */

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

/** One invoice with items + payments. 404 when unknown. */
export async function getInvoice(id: string): Promise<AdminInvoiceDetail> {
  const prisma = requirePrisma();

  const row = await prisma.invoice.findUnique({ where: { id }, select: ITEM_SELECT });
  if (!row) throw new AdminError("NOT_FOUND", "Invoice not found.");
  return toDetail(row);
}

/**
 * Invoice history (Module 6) — paginated, searchable (invoice number or
 * patient name), filterable by status / doctor / date range, sortable.
 * DRAFT rows are listed here (they are excluded from reports only).
 */
export async function listInvoiceHistory(
  query: AdminInvoiceHistoryQuery,
): Promise<AdminInvoiceHistoryPage | null> {
  const prisma = getPrisma();
  if (!prisma) return null;

  const page = query.page ?? 1;
  const pageSize = query.pageSize ?? 20;
  const search = query.q?.trim() || undefined;
  const sort = query.sort ?? "invoiceDate";
  const direction = query.dir ?? (sort === "patientName" ? "asc" : "desc");

  const where: Prisma.InvoiceWhereInput = {
    ...(query.status ? { status: query.status } : {}),
    ...(query.doctorId ? { doctorId: query.doctorId } : {}),
    ...(query.from || query.to
      ? {
          invoiceDate: {
            ...(query.from ? { gte: dateOfKey(query.from) } : {}),
            ...(query.to ? { lte: dateOfKey(query.to) } : {}),
          },
        }
      : {}),
    ...(search
      ? {
          OR: [
            { invoiceNumber: { contains: search, mode: "insensitive" } },
            { patient: { fullName: { contains: search, mode: "insensitive" } } },
          ],
        }
      : {}),
  };

  const orderBy: Prisma.InvoiceOrderByWithRelationInput[] =
    sort === "patientName"
      ? [{ patient: { fullName: direction } }, { id: "asc" }]
      : sort === "totalPaise"
        ? [{ totalPaise: direction }, { id: "asc" }]
        : sort === "invoiceNumber"
          ? [{ invoiceNumber: direction }, { id: "asc" }]
          : [{ invoiceDate: direction }, { id: "asc" }];

  const [rows, total] = await Promise.all([
    prisma.invoice.findMany({
      where,
      orderBy,
      skip: (page - 1) * pageSize,
      take: pageSize,
      select: {
        id: true,
        invoiceNumber: true,
        invoiceDate: true,
        subtotalPaise: true,
        totalPaise: true,
        paidPaise: true,
        advancePaise: true,
        status: true,
        doctorName: true,
        createdAt: true,
        patient: { select: { fullName: true } },
      },
    }),
    prisma.invoice.count({ where }),
  ]);

  return {
    invoices: rows.map((row) => ({
      id: row.id,
      invoiceNumber: row.invoiceNumber ?? "",
      patientName: row.patient.fullName,
      invoiceDate: dateKeyOf(row.invoiceDate),
      doctorName: row.doctorName,
      subtotalPaise: row.subtotalPaise,
      totalPaise: row.totalPaise,
      paidPaise: row.paidPaise,
      balancePaise: Math.max(0, row.totalPaise - row.advancePaise - row.paidPaise),
      status: row.status as InvoiceStatusKey,
      createdAt: row.createdAt.toISOString(),
    })),
    pagination: {
      page,
      pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    },
  };
}

/**
 * Wizard step 3 — samples for one patient split into billable vs
 * already invoiced. When `invoiceId` is passed (a draft being edited),
 * that invoice's own claims count as `eligible` with their saved
 * quantity/price so the wizard can restore the selection.
 */
export async function getEligibleLabWork(
  query: EligibleLabWorkQuery,
): Promise<EligibleLabWorkResult> {
  const prisma = requirePrisma();

  const patient = await prisma.patient.findUnique({
    where: { id: query.patientId },
    select: { id: true },
  });
  if (!patient) throw new AdminError("NOT_FOUND", "Patient not found.");

  const [samples, claims] = await Promise.all([
    prisma.labWork.findMany({
      where: { patientId: query.patientId },
      orderBy: [{ dateSent: "desc" }, { id: "asc" }],
      select: {
        id: true,
        sampleId: true,
        instructions: true,
        toothNumber: true,
        labName: true,
        dateSent: true,
        receivedOn: true,
        costPaise: true,
        status: true,
      },
    }),
    prisma.invoiceItem.findMany({
      where: { labWorkId: { not: null }, invoice: { patientId: query.patientId } },
      select: {
        id: true,
        labWorkId: true,
        quantity: true,
        unitPricePaise: true,
        amountPaise: true,
        invoiceId: true,
        invoice: { select: { invoiceNumber: true, status: true } },
      },
    }),
  ]);

  const claimBySample = new Map<string, (typeof claims)[number]>();
  for (const claim of claims) {
    if (claim.labWorkId) claimBySample.set(claim.labWorkId, claim);
  }

  const eligible: EligibleLabSample[] = [];
  const invoiced: AlreadyInvoicedLabSample[] = [];

  for (const sample of samples) {
    const claim = claimBySample.get(sample.id);
    const base = {
      labWorkId: sample.id,
      sampleId: sample.sampleId,
      instructions: sample.instructions,
      toothNumber: sample.toothNumber,
      labName: sample.labName,
      costPaise: sample.costPaise,
    };

    if (!claim || (query.invoiceId && claim.invoiceId === query.invoiceId)) {
      eligible.push({
        ...base,
        dateSent: dateKeyOf(sample.dateSent),
        receivedOn: sample.receivedOn ? dateKeyOf(sample.receivedOn) : null,
        status: sample.status,
        selected: claim
          ? {
              itemId: claim.id,
              quantity: claim.quantity,
              unitPricePaise: claim.unitPricePaise,
            }
          : null,
      });
    } else {
      invoiced.push({
        ...base,
        invoiceId: claim.invoiceId,
        invoiceNumber: claim.invoice.invoiceNumber ?? "",
        invoiceStatus: claim.invoice.status as InvoiceStatusKey,
        quantity: claim.quantity,
        unitPricePaise: claim.unitPricePaise,
        amountPaise: claim.amountPaise,
      });
    }
  }

  return { eligible, invoiced };
}

/* ------------------------------------------------------------------ *
 * Writes — draft → generate
 * ------------------------------------------------------------------ */

/**
 * Save the wizard as a DRAFT (Module 3). The number is reserved now;
 * every total is recomputed server-side. Drafts are excluded from
 * reports/outstanding, accept no payments, and render watermarked.
 */
export async function createDraftInvoice(
  input: InvoiceWizardInput,
  staffId: string,
): Promise<AdminInvoiceDetail> {
  const prisma = requirePrisma();
  const year = Number(input.invoiceDate.slice(0, 4));

  try {
    const created = await prisma.$transaction(async (tx) => {
      const patient = await tx.patient.findUnique({
        where: { id: input.patientId },
        select: { id: true },
      });
      if (!patient) throw new AdminError("NOT_FOUND", "Patient not found.");

      await lockPatientInvoices(tx, input.patientId);
      const doctor = input.doctorId ? await resolveDoctor(tx, input.doctorId) : null;
      const snapshots = await validateLabLines(tx, input.patientId, input.labItems);
      const outstanding = await computePreviousOutstanding(tx, input.patientId);
      const totals = computeInvoiceTotals({
        labItems: input.labItems,
        dentistItems: input.dentistItems,
        discountType: input.discountType,
        discountValue: input.discountValue,
        previousOutstandingPaise: outstanding,
        advancePaise: input.advancePaise,
      });

      // Allocate TGD-YYYY-NNNN atomically (drafts hold their number too).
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
          patientId: input.patientId,
          invoiceDate: dateOfKey(input.invoiceDate),
          doctorId: doctor?.id ?? null,
          doctorName: doctor?.name ?? null,
          doctorQualifications:
            doctor && doctor.qualifications.length > 0
              ? doctor.qualifications.join(", ")
              : null,
          subtotalPaise: totals.subtotalPaise,
          discountPaise: totals.discountPaise,
          discountType: input.discountType,
          discountValue: input.discountValue,
          previousOutstandingPaise: outstanding,
          advancePaise: input.advancePaise,
          totalPaise: totals.grandTotalPaise, // server-computed
          paidPaise: 0,
          status: "DRAFT",
          notes: input.notes?.trim() || null,
          createdBy: staffId,
          items: { create: buildItemData(input, snapshots) },
        },
        select: ITEM_SELECT,
      });

      await tx.auditLog.create({
        data: {
          staffId,
          action: "invoice.draft",
          entityType: "Invoice",
          entityId: invoice.id,
          metadata: {
            patientId: input.patientId,
            invoiceNumber,
            subtotalPaise: totals.subtotalPaise,
            discountPaise: totals.discountPaise,
            previousOutstandingPaise: outstanding,
            advancePaise: input.advancePaise,
            totalPaise: totals.grandTotalPaise,
            labLines: input.labItems.length,
            dentistLines: input.dentistItems.length,
          },
        },
      });
      return invoice;
    });
    return toDetail(created);
  } catch (error) {
    throw mapP2002(error) ?? error;
  }
}

/**
 * Save changes to an EXISTING draft (Module 3): the payload is
 * re-validated, every total recomputed, and the items replaced
 * atomically — the invoice STAYS a draft (still excluded from reports
 * and outstanding, still payment-blocked, still watermarked on PDF).
 * The reserved TGD-YYYY-NNNN number is never changed here.
 */
export async function updateDraftInvoice(
  id: string,
  input: InvoiceWizardInput,
  staffId: string,
): Promise<AdminInvoiceDetail> {
  const prisma = requirePrisma();

  try {
    const saved = await prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM "Invoice" WHERE id = ${id} FOR UPDATE`;
      if (locked.length === 0) throw new AdminError("NOT_FOUND", "Invoice not found.");

      const current = await tx.invoice.findUnique({
        where: { id },
        select: {
          id: true,
          status: true,
          patientId: true,
          invoiceNumber: true,
          paidPaise: true,
        },
      });
      if (!current) throw new AdminError("NOT_FOUND", "Invoice not found.");
      if (current.status !== "DRAFT") {
        throw new AdminError(
          "CONFLICT",
          "Only draft invoices can be re-saved — generate it or start a new invoice.",
        );
      }
      if (current.patientId !== input.patientId) {
        throw new AdminError("CONFLICT", "This draft belongs to a different patient.");
      }

      await lockPatientInvoices(tx, input.patientId);
      const doctor = input.doctorId ? await resolveDoctor(tx, input.doctorId) : null;
      const snapshots = await validateLabLines(tx, input.patientId, input.labItems, id);
      const outstanding = await computePreviousOutstanding(tx, input.patientId, id);
      const totals = computeInvoiceTotals({
        labItems: input.labItems,
        dentistItems: input.dentistItems,
        discountType: input.discountType,
        discountValue: input.discountValue,
        previousOutstandingPaise: outstanding,
        advancePaise: input.advancePaise,
      });

      await tx.invoiceItem.deleteMany({ where: { invoiceId: id } });

      const invoice = await tx.invoice.update({
        where: { id },
        data: {
          invoiceDate: dateOfKey(input.invoiceDate),
          doctorId: doctor?.id ?? null,
          doctorName: doctor?.name ?? null,
          doctorQualifications:
            doctor && doctor.qualifications.length > 0
              ? doctor.qualifications.join(", ")
              : null,
          subtotalPaise: totals.subtotalPaise,
          discountPaise: totals.discountPaise,
          discountType: input.discountType,
          discountValue: input.discountValue,
          previousOutstandingPaise: outstanding,
          advancePaise: input.advancePaise,
          totalPaise: totals.grandTotalPaise,
          notes: input.notes?.trim() ?? null,
          items: { create: buildItemData(input, snapshots) },
        },
        select: ITEM_SELECT,
      });

      await tx.auditLog.create({
        data: {
          staffId,
          action: "invoice.draft.update",
          entityType: "Invoice",
          entityId: id,
          metadata: {
            patientId: input.patientId,
            invoiceNumber: current.invoiceNumber,
            subtotalPaise: totals.subtotalPaise,
            discountPaise: totals.discountPaise,
            previousOutstandingPaise: outstanding,
            advancePaise: input.advancePaise,
            totalPaise: totals.grandTotalPaise,
            labLines: input.labItems.length,
            dentistLines: input.dentistItems.length,
          },
        },
      });
      return invoice;
    });
    return toDetail(saved);
  } catch (error) {
    throw mapP2002(error) ?? error;
  }
}

/**
 * Finalise a draft (Module 3): DRAFT → UNPAID. The payload is
 * re-validated and every total RECOMPUTED at this moment (staff may have
 * edited between save and generate); items are replaced atomically and
 * lab claims re-checked against other invoices.
 */
export async function generateInvoice(
  id: string,
  input: InvoiceWizardInput,
  staffId: string,
): Promise<AdminInvoiceDetail> {
  const prisma = requirePrisma();

  try {
    const generated = await prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM "Invoice" WHERE id = ${id} FOR UPDATE`;
      if (locked.length === 0) throw new AdminError("NOT_FOUND", "Invoice not found.");

      const current = await tx.invoice.findUnique({
        where: { id },
        select: { id: true, status: true, patientId: true, invoiceNumber: true, paidPaise: true },
      });
      if (!current) throw new AdminError("NOT_FOUND", "Invoice not found.");
      if (current.status !== "DRAFT") {
        throw new AdminError("CONFLICT", "Only draft invoices can be generated.");
      }
      if (current.paidPaise > 0) {
        throw new AdminError("CONFLICT", "A draft with payments cannot be generated.");
      }
      if (current.patientId !== input.patientId) {
        throw new AdminError("CONFLICT", "This draft belongs to a different patient.");
      }

      await lockPatientInvoices(tx, input.patientId);
      const doctor = input.doctorId ? await resolveDoctor(tx, input.doctorId) : null;
      const snapshots = await validateLabLines(tx, input.patientId, input.labItems, id);
      const outstanding = await computePreviousOutstanding(tx, input.patientId, id);
      const totals = computeInvoiceTotals({
        labItems: input.labItems,
        dentistItems: input.dentistItems,
        discountType: input.discountType,
        discountValue: input.discountValue,
        previousOutstandingPaise: outstanding,
        advancePaise: input.advancePaise,
      });

      // Replace the draft's lines with the final payload (claims released
      // and re-taken inside this transaction — atomic).
      await tx.invoiceItem.deleteMany({ where: { invoiceId: id } });

      // Number: drafts already hold one; allocate only if missing.
      let invoiceNumber = current.invoiceNumber;
      if (!invoiceNumber) {
        const year = Number(input.invoiceDate.slice(0, 4));
        const counter = await tx.invoiceCounter.upsert({
          where: { year },
          create: { year, next: 2 },
          update: { next: { increment: 1 } },
          select: { next: true },
        });
        invoiceNumber = `TGD-${year}-${String(counter.next - 1).padStart(4, "0")}`;
      }

      const invoice = await tx.invoice.update({
        where: { id },
        data: {
          invoiceNumber,
          invoiceDate: dateOfKey(input.invoiceDate),
          doctorId: doctor?.id ?? null,
          doctorName: doctor?.name ?? null,
          doctorQualifications:
            doctor && doctor.qualifications.length > 0
              ? doctor.qualifications.join(", ")
              : null,
          subtotalPaise: totals.subtotalPaise,
          discountPaise: totals.discountPaise,
          discountType: input.discountType,
          discountValue: input.discountValue,
          previousOutstandingPaise: outstanding,
          advancePaise: input.advancePaise,
          totalPaise: totals.grandTotalPaise,
          status: "UNPAID",
          notes: input.notes?.trim() ?? null,
          items: { create: buildItemData(input, snapshots) },
        },
        select: ITEM_SELECT,
      });

      await tx.auditLog.create({
        data: {
          staffId,
          action: "invoice.generate",
          entityType: "Invoice",
          entityId: id,
          metadata: {
            patientId: input.patientId,
            invoiceNumber,
            subtotalPaise: totals.subtotalPaise,
            discountPaise: totals.discountPaise,
            previousOutstandingPaise: outstanding,
            advancePaise: input.advancePaise,
            totalPaise: totals.grandTotalPaise,
            labLines: input.labItems.length,
            dentistLines: input.dentistItems.length,
          },
        },
      });
      return invoice;
    });
    return toDetail(generated);
  } catch (error) {
    throw mapP2002(error) ?? error;
  }
}

/* ------------------------------------------------------------------ *
 * Writes — legacy quick-create (patient tab), void, payments
 * ------------------------------------------------------------------ */

/**
 * Create a finalised invoice straight from the patient tab (Phase D
 * path, kept for compatibility) — the total is computed here from the
 * lines and the number is allocated in the same transaction as the
 * insert + audit row. Dentist-section lines only; lab billing goes
 * through the wizard above.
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

      await lockPatientInvoices(tx, patientId);
      const outstanding = await computePreviousOutstanding(tx, patientId);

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
          subtotalPaise: totalPaise, // server-computed — never from input
          previousOutstandingPaise: outstanding,
          totalPaise: totalPaise + outstanding, // legacy path: no discount/advance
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
            totalPaise: invoice.totalPaise,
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
 * intact. Voiding is final (no un-void in V1) and SEVERS the lab-sample
 * claims (labWorkId → null) so those samples become billable again; the
 * item snapshots (tooth, lab name, amounts) are never altered.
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

    if (voided) {
      // Release the lab-sample claims; snapshots on the items survive.
      await tx.invoiceItem.updateMany({
        where: { invoiceId: id, labWorkId: { not: null } },
        data: { labWorkId: null },
      });
    }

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
 * balance check (projected paid ≤ grand total − advance) is race-free
 * even when two payments land at the same instant. A correction voids
 * the original row (never edits it) and the new row references it via
 * `correctsId`. DRAFT invoices accept no payments.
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
        advancePaise: true,
        payments: {
          select: { id: true, amountPaise: true, voidedAt: true },
        },
      },
    });
    if (!invoice) throw new AdminError("NOT_FOUND", "Invoice not found.");
    if (invoice.status === "DRAFT") {
      throw new AdminError("CONFLICT", "A draft invoice cannot receive payments — generate it first.");
    }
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
    // Cap = grand total − advance already applied (never negative).
    const payablePaise = Math.max(0, invoice.totalPaise - invoice.advancePaise);
    const projected = currentPaid - (original?.amountPaise ?? 0) + input.amountPaise;
    if (projected > payablePaise) {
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

    const status = statusFor(invoice.totalPaise, projected, invoice.advancePaise);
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

/* ------------------------------------------------------------------ *
 * WhatsApp sharing (Module 5)
 * ------------------------------------------------------------------ */

/** Patient phone → wa.me international digits (clinic default: India). */
function waPhoneDigits(raw: string): string | null {
  const digits = raw.replace(/\D/g, "");
  if (digits.length === 10) return `91${digits}`;
  if (digits.length === 11 && digits.startsWith("0")) return `91${digits.slice(1)}`;
  if (digits.length >= 12 && digits.length <= 15) return digits;
  return null;
}

/**
 * Mint a signed, expiring click-to-chat link for an invoice (ADMIN).
 *
 * Consent is checked SERVER-SIDE and fails closed (UNKNOWN or DENIED →
 * 409, with the attempt audited). Every attempt — allowed or denied —
 * is written to the AuditLog. The returned `waUrl` opens WhatsApp with
 * a pre-filled message; the server NEVER claims the message was
 * delivered, and no token or secret is exposed beyond the share URL
 * itself (which is the point of the link).
 */
export async function shareInvoice(id: string, staffId: string): Promise<InvoiceShareResult> {
  const prisma = requirePrisma();

  const secret = getSessionSecret();
  if (!secret) {
    throw new AdminError(
      "SERVICE_UNAVAILABLE",
      "Invoice sharing is not configured (SESSION_SECRET missing).",
    );
  }

  const invoice = await prisma.invoice.findUnique({
    where: { id },
    select: {
      id: true,
      invoiceNumber: true,
      status: true,
      totalPaise: true,
      advancePaise: true,
      patient: { select: { fullName: true, phone: true, messagingConsent: true } },
    },
  });
  if (!invoice) throw new AdminError("NOT_FOUND", "Invoice not found.");

  const deny = async (reason: string, message: string): Promise<never> => {
    await prisma.auditLog.create({
      data: {
        staffId,
        action: "invoice.share.denied",
        entityType: "Invoice",
        entityId: id,
        metadata: { invoiceNumber: invoice.invoiceNumber, reason },
      },
    });
    throw new AdminError("CONFLICT", message);
  };

  if (invoice.status === "DRAFT") {
    await deny("draft", "Generate the invoice before sharing it.");
  }
  if (invoice.status === "VOID") {
    await deny("void", "A void invoice cannot be shared.");
  }
  if (invoice.patient.messagingConsent === "DENIED") {
    await deny(
      "consent_denied",
      "The patient has declined WhatsApp messages — sharing is blocked.",
    );
  }
  if (invoice.patient.messagingConsent !== "GRANTED") {
    await deny(
      "consent_unknown",
      "Messaging consent has not been recorded for this patient — record it first.",
    );
  }
  const waDigits = waPhoneDigits(invoice.patient.phone);
  if (!waDigits) {
    await deny("no_phone", "This patient has no usable phone number for WhatsApp.");
  }

  const config = await prisma.clinicConfig.findUnique({
    where: { id: "singleton" },
    select: { clinicName: true },
  });
  const clinicName = config?.clinicName || "The Good Dentist";

  const nowSeconds = Math.floor(Date.now() / 1000);
  const expiresAt = nowSeconds + INVOICE_SHARE_TTL_SECONDS;
  const token = mintInvoiceShareToken(invoice.id, expiresAt, secret);
  const url = `${SITE_URL.replace(/\/+$/, "")}/invoice/${token}`;

  const balancePaise = Math.max(0, invoice.totalPaise - invoice.advancePaise);
  const amountText = new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 0,
  }).format(balancePaise / 100);
  const firstName = invoice.patient.fullName.trim().split(/\s+/)[0] || invoice.patient.fullName;
  const message = [
    `Hello ${firstName}!`,
    `Here is your invoice ${invoice.invoiceNumber} from ${clinicName} — ${amountText} due.`,
    `You can view it securely here: ${url}`,
    "Thank you for trusting us with your smile!",
  ].join("\n");
  const waUrl = `https://wa.me/${waDigits}?text=${encodeURIComponent(message)}`;

  await prisma.auditLog.create({
    data: {
      staffId,
      action: "invoice.share",
      entityType: "Invoice",
      entityId: id,
      metadata: {
        invoiceNumber: invoice.invoiceNumber,
        channel: "whatsapp",
        expiresAt: new Date(expiresAt * 1000).toISOString(),
      },
    },
  });

  return {
    url,
    waUrl,
    message,
    expiresAt: new Date(expiresAt * 1000).toISOString(),
  };
}

/* ------------------------------------------------------------------ *
 * Wizard option lists
 * ------------------------------------------------------------------ */

/** One active clinician for the wizard's doctor picker. */
export type InvoiceDoctorOption = {
  id: string;
  name: string;
  qualifications: string[];
};

/**
 * Active doctors for the wizard's treating-doctor step (ADMIN). Read-only,
 * no patient data — only what is needed to pick the doctor whose name and
 * qualifications get snapshotted onto the invoice.
 */
export async function listInvoiceDoctors(): Promise<InvoiceDoctorOption[]> {
  const prisma = requirePrisma();

  const doctors = await prisma.doctor.findMany({
    where: { active: true },
    orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
    select: { id: true, name: true, qualifications: true },
  });
  return doctors;
}
