-- Laboratory Management + Advanced Invoice & Billing (Modules 1–6).
--
-- Enum VALUES (DRAFT, RECEIVED) live in the previous migration file because
-- PostgreSQL refuses to USE a value added by `ALTER TYPE ... ADD VALUE` in
-- the same transaction ("unsafe use of new value of enum type") and Prisma
-- runs each migration file in exactly one transaction.
--
-- Data-preserving rules honoured here:
--   * existing LabWork rows get a backfilled `sampleId` (LAB-YYYY-NNNN)
--     plus a matching LabSampleCounter row, so numbering continues cleanly;
--   * existing invoices get `subtotalPaise = totalPaise` (their historical
--     totals were undiscounted sums of line items);
--   * no column, row or enum value is dropped.

-- ── New enum types ────────────────────────────────────────────────────────
CREATE TYPE "LabPaymentStatus" AS ENUM ('UNPAID', 'PAID');
CREATE TYPE "InvoiceDiscountType" AS ENUM ('NONE', 'PERCENT', 'FIXED');
CREATE TYPE "InvoiceItemKind" AS ENUM ('LAB', 'DENTIST');

-- ── Invoice: doctor link, discount, outstanding, advance, draft ───────────
ALTER TABLE "Invoice"
  ADD COLUMN "advancePaise" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "discountPaise" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "discountType" "InvoiceDiscountType" NOT NULL DEFAULT 'NONE',
  ADD COLUMN "discountValue" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "doctorId" TEXT,
  ADD COLUMN "doctorName" TEXT,
  ADD COLUMN "doctorQualifications" TEXT,
  ADD COLUMN "previousOutstandingPaise" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "subtotalPaise" INTEGER NOT NULL DEFAULT 0,
  ALTER COLUMN "invoiceNumber" DROP NOT NULL,
  ALTER COLUMN "status" SET DEFAULT 'DRAFT';

-- History backfill: pre-existing invoices were plain sums of their items.
UPDATE "Invoice" SET "subtotalPaise" = "totalPaise";

-- ── InvoiceItem: LAB/DENTIST sections + lab-work snapshot ─────────────────
ALTER TABLE "InvoiceItem"
  ADD COLUMN "kind" "InvoiceItemKind" NOT NULL DEFAULT 'DENTIST',
  ADD COLUMN "labName" TEXT,
  ADD COLUMN "labWorkId" TEXT,
  ADD COLUMN "toothNumber" TEXT;

-- ── LabWork: sample id, registry link, received date, payment, notes ──────
-- `sampleId` is added nullable, backfilled below, then made NOT NULL.
ALTER TABLE "LabWork"
  ADD COLUMN "labId" TEXT,
  ADD COLUMN "notes" TEXT,
  ADD COLUMN "paymentStatus" "LabPaymentStatus" NOT NULL DEFAULT 'UNPAID',
  ADD COLUMN "receivedOn" DATE,
  ADD COLUMN "sampleId" TEXT,
  ADD COLUMN "toothNumber" TEXT;

-- ── New tables ────────────────────────────────────────────────────────────
CREATE TABLE "Laboratory" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "contact" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Laboratory_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "LaboratoryPayment" (
    "id" TEXT NOT NULL,
    "laboratoryId" TEXT NOT NULL,
    "paidOn" DATE NOT NULL,
    "amountPaise" INTEGER NOT NULL,
    "method" "PaymentMethod" NOT NULL,
    "reference" TEXT,
    "note" TEXT,
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LaboratoryPayment_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "LabSampleCounter" (
    "year" INTEGER NOT NULL,
    "next" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "LabSampleCounter_pkey" PRIMARY KEY ("year")
);

-- ── Indexes (from schema diff) ────────────────────────────────────────────
CREATE INDEX "Laboratory_active_name_idx" ON "Laboratory"("active", "name");
CREATE INDEX "LaboratoryPayment_laboratoryId_paidOn_idx" ON "LaboratoryPayment"("laboratoryId", "paidOn");
CREATE INDEX "LaboratoryPayment_paidOn_idx" ON "LaboratoryPayment"("paidOn");
CREATE INDEX "Invoice_doctorId_invoiceDate_idx" ON "Invoice"("doctorId", "invoiceDate");
CREATE INDEX "LabWork_labId_dateSent_idx" ON "LabWork"("labId", "dateSent");
CREATE INDEX "LabWork_dateSent_idx" ON "LabWork"("dateSent");
CREATE INDEX "LabWork_receivedOn_idx" ON "LabWork"("receivedOn");

-- One sample can appear on at most one invoice (duplicate-billing guard).
-- NULLs (dentist lines, severed links on VOID) are unaffected.
CREATE UNIQUE INDEX "InvoiceItem_labWorkId_key" ON "InvoiceItem"("labWorkId");

-- ── Foreign keys ──────────────────────────────────────────────────────────
ALTER TABLE "LaboratoryPayment" ADD CONSTRAINT "LaboratoryPayment_laboratoryId_fkey" FOREIGN KEY ("laboratoryId") REFERENCES "Laboratory"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "LaboratoryPayment" ADD CONSTRAINT "LaboratoryPayment_createdBy_fkey" FOREIGN KEY ("createdBy") REFERENCES "Staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "LabWork" ADD CONSTRAINT "LabWork_labId_fkey" FOREIGN KEY ("labId") REFERENCES "Laboratory"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_doctorId_fkey" FOREIGN KEY ("doctorId") REFERENCES "Doctor"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "InvoiceItem" ADD CONSTRAINT "InvoiceItem_labWorkId_fkey" FOREIGN KEY ("labWorkId") REFERENCES "LabWork"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ── Data backfills ────────────────────────────────────────────────────────

-- 1) Existing samples receive a unique LAB-YYYY-NNNN id in creation order.
UPDATE "LabWork" lw
SET "sampleId" = 'LAB-' || s.y || '-' || LPAD(s.rn::text, 4, '0')
FROM (
  SELECT id,
         EXTRACT(YEAR FROM "createdAt")::int AS y,
         ROW_NUMBER() OVER (
           PARTITION BY EXTRACT(YEAR FROM "createdAt")::int
           ORDER BY "createdAt", id
         ) AS rn
  FROM "LabWork"
  WHERE "sampleId" IS NULL
) s
WHERE lw.id = s.id;

-- 2) Numbering continues after the backfill (one counter row per year).
INSERT INTO "LabSampleCounter" ("year", "next")
SELECT y, MAX(rn) + 1
FROM (
  SELECT EXTRACT(YEAR FROM "createdAt")::int AS y,
         ROW_NUMBER() OVER (
           PARTITION BY EXTRACT(YEAR FROM "createdAt")::int
           ORDER BY "createdAt", id
         ) AS rn
  FROM "LabWork"
) t
GROUP BY y
ON CONFLICT ("year") DO NOTHING;

-- 3) sampleId is now complete → enforce NOT NULL + uniqueness.
ALTER TABLE "LabWork" ALTER COLUMN "sampleId" SET NOT NULL;
CREATE UNIQUE INDEX "LabWork_sampleId_key" ON "LabWork"("sampleId");

-- ── Hand-crafted raw indexes (Prisma cannot express these) ────────────────

-- Case-insensitive lab-name uniqueness ("Shivprasad Lab" vs "shivprasad lab").
CREATE UNIQUE INDEX "Laboratory_name_lower_key" ON "Laboratory" (LOWER("name"));

-- Exact-duplicate expense guard: same lab + date + amount + method +
-- reference can only exist once. NULL references compare equal via COALESCE.
CREATE UNIQUE INDEX "LaboratoryPayment_dedupe_key"
  ON "LaboratoryPayment" ("laboratoryId", "paidOn", "amountPaise", "method", COALESCE("reference", ''));

-- ── Default laboratory registry ───────────────────────────────────────────
-- The two labs every clinic starts with (spec: dropdown defaults). Added
-- idempotently — ON CONFLICT targets the case-insensitive unique index.
INSERT INTO "Laboratory" ("id", "name", "updatedAt") VALUES
  ('lab_shivprasad', 'Shivprasad Lab', CURRENT_TIMESTAMP),
  ('lab_dentcare',   'Dentcare Lab',   CURRENT_TIMESTAMP)
ON CONFLICT (LOWER("name")) DO NOTHING;
