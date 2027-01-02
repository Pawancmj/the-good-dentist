/**
 * Laboratory dashboard (Module 1) — read-only aggregates, all from the DB.
 *
 * Numbers shown here are computed from real rows; nothing is mocked or
 * hardcoded. The status partition is EXACT: every sample is either
 * "pending" (not yet received — PENDING / IN_PROGRESS / COMPLETED) or
 * "received" (auto-set via `receivedOn`), so pending + received = total
 * with no invisible states.
 */

import type { PrismaClient } from "@/generated/prisma/client";

import { getPrisma } from "../db";
import { AdminError } from "./dashboard";

export { AdminError };

export type AdminLabDashboardLab = {
  labId: string | null;
  labName: string;
  active: boolean | null;
  total: number;
  pending: number;
  received: number;
  /** Σ costPaise of this lab's samples (what the work was billed at). */
  sampleCostPaise: number;
  /** Σ LaboratoryPayment rows for this lab (money actually paid out). */
  expensesPaise: number;
};

export type AdminLabDashboard = {
  totalSamples: number;
  pendingSamples: number;
  receivedSamples: number;
  /** Σ LaboratoryPayment.amountPaise — clinic expenses toward labs. */
  totalExpensesPaise: number;
  /** Σ costPaise of samples whose clinic-side payment flag is UNPAID. */
  unpaidToLabsPaise: number;
  labs: AdminLabDashboardLab[];
};

function requirePrisma(): PrismaClient {
  const prisma = getPrisma();
  if (!prisma) {
    throw new AdminError(
      "SERVICE_UNAVAILABLE",
      "The laboratory dashboard is temporarily unavailable — the database is not configured.",
    );
  }
  return prisma;
}

export async function getLabDashboard(): Promise<AdminLabDashboard> {
  const prisma = requirePrisma();

  const [groups, expenseAgg, expensesByLab, unpaidAgg, labs] = await Promise.all([
    // One grouping answers totals AND the per-lab breakdown: count + cost
    // per (lab, status) — assembled in JS below.
    prisma.labWork.groupBy({
      by: ["labId", "labName", "status"],
      _count: { _all: true },
      _sum: { costPaise: true },
    }),
    prisma.laboratoryPayment.aggregate({ _sum: { amountPaise: true } }),
    prisma.laboratoryPayment.groupBy({
      by: ["laboratoryId"],
      _sum: { amountPaise: true },
    }),
    prisma.labWork.aggregate({
      where: { paymentStatus: "UNPAID" },
      _sum: { costPaise: true },
    }),
    prisma.laboratory.findMany({
      orderBy: [{ active: "desc" }, { name: "asc" }],
      select: { id: true, name: true, active: true },
    }),
  ]);

  const expenseByLab = new Map<string, number>();
  for (const group of expensesByLab) {
    expenseByLab.set(group.laboratoryId, group._sum.amountPaise ?? 0);
  }

  // Registry rows first (even with zero samples), then pre-registry
  // samples whose labName never joined the registry — keyed by name so
  // nothing historical disappears from the table.
  const rows = new Map<string, AdminLabDashboardLab>();
  for (const lab of labs) {
    rows.set(lab.id, {
      labId: lab.id,
      labName: lab.name,
      active: lab.active,
      total: 0,
      pending: 0,
      received: 0,
      sampleCostPaise: 0,
      expensesPaise: expenseByLab.get(lab.id) ?? 0,
    });
  }

  let totalSamples = 0;
  let pendingSamples = 0;
  let receivedSamples = 0;

  for (const group of groups) {
    const key = group.labId ?? `name:${group.labName}`;
    let row = rows.get(key);
    if (!row) {
      row = {
        labId: group.labId,
        labName: group.labName,
        active: null,
        total: 0,
        pending: 0,
        received: 0,
        sampleCostPaise: 0,
        expensesPaise: 0,
      };
      rows.set(key, row);
    }
    const count = group._count._all;
    row.total += count;
    row.sampleCostPaise += group._sum.costPaise ?? 0;
    totalSamples += count;
    if (group.status === "RECEIVED") {
      row.received += count;
      receivedSamples += count;
    } else {
      row.pending += count;
      pendingSamples += count;
    }
  }

  return {
    totalSamples,
    pendingSamples,
    receivedSamples,
    totalExpensesPaise: expenseAgg._sum.amountPaise ?? 0,
    unpaidToLabsPaise: unpaidAgg._sum.costPaise ?? 0,
    labs: [...rows.values()].sort((a, b) => {
      if (a.active !== b.active) return a.active ? -1 : 1;
      return a.labName.localeCompare(b.labName);
    }),
  };
}
