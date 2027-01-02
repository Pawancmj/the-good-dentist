-- Enum values for the Laboratory Management + Advanced Billing modules.
--
-- This is split from the main migration because PostgreSQL refuses to USE a
-- value added by `ALTER TYPE ... ADD VALUE` inside the same transaction
-- ("unsafe use of new value of enum type") — and Prisma wraps each migration
-- file in exactly one transaction. Adding the values here (unused) and using
-- them in the next migration file is the required, safe ordering.

-- Invoice DRAFT status (saved in the wizard, not yet generated).
ALTER TYPE "InvoiceStatus" ADD VALUE 'DRAFT';

-- Lab sample RECEIVED status (set automatically when `receivedOn` is entered).
ALTER TYPE "LabWorkStatus" ADD VALUE 'RECEIVED';
