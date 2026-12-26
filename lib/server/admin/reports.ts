/**
 * Clinic report (Phase D) — date-range aggregates for the dashboard:
 * billing (invoiced vs received vs outstanding) and lab work.
 *
 * Design rules:
 *  - READ-ONLY aggregation — Prisma `aggregate`/`count`, never raw SQL on
 *    production tables, never writes.
 *  - Every bound is a clinic-local calendar DATE (the columns are DATE,
 *    so a `YYYY-MM-DD` key compares exactly). A missing `to` means the
 *    clinic's TODAY (computed in the configured IANA timezone, NOT the
 *    server's), a missing `from` means 30 days earlier.
 *  - Money is integer PAISE, summed as integers — no floats anywhere.
 *  - VOID invoices are excluded from invoiced/outstanding; voided
 *    (superseded) payments are excluded from received. `outstanding` is
 *    the current balance of NON-VOID invoices ISSUED in the range.
 *  - Returns `null` when no database is configured (route → 503).
 */

import { getPrisma } from "../db";
import type { ReportsQueryInput } from "../validation";
import { AdminError } from "./dashboard";

export { AdminError };

export type ClinicReport = {
  timezone: string;
  /** Resolved range (both `YYYY-MM-DD`, inclusive). */
  from: string;
  to: string;
  billing: {
    /** Σ totalPaise of non-void invoices issued in range. */
    invoicedPaise: number;
    /** Σ non-voided payments received in range (by paidAt). */
    receivedPaise: number;
    /** Current balance of non-void invoices issued in range. */
    outstandingPaise: number;
    invoiceCount: number;
    /** Invoices issued in range that are VOID (shown separately). */
    voidCount: number;
    paymentCount: number;
  };
  lab: {
    /** Σ costPaise of lab orders sent in range. */
    spendPaise: number;
    orderCount: number;
    /** Sent in range but not yet COMPLETED. */
    openCount: number;
    completedCount: number;
  };
};

/** Default window when the caller passes no `from`. */
const DEFAULT_RANGE_DAYS = 30;

/** Clinic-local today (`en-CA` formats as YYYY-MM-DD). */
function todayKeyIn(timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

/** Shift a `YYYY-MM-DD` key by whole days (UTC math — no DST on DATEs). */
function shiftDays(dateKey: string, days: number): string {
  const date = new Date(`${dateKey}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** `YYYY-MM-DD` → the UTC midnight instant Prisma stores for a DATE. */
function dateOfKey(dateKey: string): Date {
  return new Date(`${dateKey}T00:00:00.000Z`);
}

/**
 * Report over `[from, to]` (inclusive, clinic-local dates).
 *
 * @throws AdminError SERVICE_UNAVAILABLE when no database is configured.
 */
export async function getClinicReport(query: ReportsQueryInput): Promise<ClinicReport> {
  const prisma = getPrisma();
  if (!prisma) {
    throw new AdminError(
      "SERVICE_UNAVAILABLE",
      "Reports are temporarily unavailable — the database is not configured.",
    );
  }

  const config = await prisma.clinicConfig.findUnique({
    where: { id: "singleton" },
    select: { timezone: true },
  });
  const timezone = config?.timezone ?? "Asia/Kolkata";

  const to = query.to ?? todayKeyIn(timezone);
  const from = query.from ?? shiftDays(to, -DEFAULT_RANGE_DAYS);
  const gte = dateOfKey(from);
  const lte = dateOfKey(to);

  const [invoiced, voidCount, received, labTotals, labCompleted] = await Promise.all([
    prisma.invoice.aggregate({
      where: { invoiceDate: { gte, lte }, status: { not: "VOID" } },
      _sum: { totalPaise: true, paidPaise: true },
      _count: true,
    }),
    prisma.invoice.count({
      where: { invoiceDate: { gte, lte }, status: "VOID" },
    }),
    prisma.payment.aggregate({
      where: { paidAt: { gte, lte }, voidedAt: null },
      _sum: { amountPaise: true },
      _count: true,
    }),
    prisma.labWork.aggregate({
      where: { dateSent: { gte, lte } },
      _sum: { costPaise: true },
      _count: true,
    }),
    prisma.labWork.count({
      where: { dateSent: { gte, lte }, status: "COMPLETED" },
    }),
  ]);

  const invoicedPaise = invoiced._sum.totalPaise ?? 0;
  const paidOnIssued = invoiced._sum.paidPaise ?? 0;

  return {
    timezone,
    from,
    to,
    billing: {
      invoicedPaise,
      receivedPaise: received._sum.amountPaise ?? 0,
      outstandingPaise: Math.max(0, invoicedPaise - paidOnIssued),
      invoiceCount: invoiced._count,
      voidCount,
      paymentCount: received._count,
    },
    lab: {
      spendPaise: labTotals._sum.costPaise ?? 0,
      orderCount: labTotals._count,
      completedCount: labCompleted,
      openCount: labTotals._count - labCompleted,
    },
  };
}
