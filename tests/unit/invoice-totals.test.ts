/**
 * Modules 2–3 unit tests — the single source of truth for invoice money:
 * `computeInvoiceTotals` (lib/server/admin/invoices.ts). Pure function,
 * no database.
 *
 * Rules under test:
 *  - Subtotal = Σ lab (qty × price) + Σ dentist (qty × price)
 *  - PERCENT discount is basis points (10000 = 100%) with integer-paise
 *    rounding, clamped to [0, subtotal]
 *  - FIXED discount clamped to [0, subtotal]; negative inputs clamp to 0
 *  - Grand total = max(0, subtotal − discount) + max(0, outstanding)
 *  - Remaining = max(0, grand − advance); legacy advance = 0 keeps the
 *    old behaviour and a grand total can never be negative
 */

import { describe, expect, it } from "vitest";

import { computeInvoiceTotals } from "@/lib/server/admin/invoices";

const base = {
  labItems: [] as { quantity: number; unitPricePaise: number }[],
  dentistItems: [] as { quantity: number; unitPricePaise: number }[],
  discountType: "NONE" as const,
  discountValue: 0,
  previousOutstandingPaise: 0,
  advancePaise: 0,
};

describe("subtotal", () => {
  it("sums quantity × unitPrice across lab and dentist lines", () => {
    const totals = computeInvoiceTotals({
      ...base,
      labItems: [
        { quantity: 2, unitPricePaise: 50_000 },
        { quantity: 1, unitPricePaise: 10_000 },
      ],
      dentistItems: [
        { quantity: 3, unitPricePaise: 2_500 },
        { quantity: 1, unitPricePaise: 0 },
      ],
    });
    // 2×50000 + 1×10000 + 3×2500 + 0 = 117_500
    expect(totals.subtotalPaise).toBe(117_500);
    expect(totals.discountPaise).toBe(0);
    expect(totals.grandTotalPaise).toBe(117_500);
    expect(totals.remainingPaise).toBe(117_500);
  });

  it("is 0 for an empty invoice and never negative", () => {
    const totals = computeInvoiceTotals(base);
    expect(totals).toEqual({
      subtotalPaise: 0,
      discountPaise: 0,
      grandTotalPaise: 0,
      remainingPaise: 0,
    });
  });
});

describe("PERCENT discount (basis points)", () => {
  it("applies 10% (1000 bps) with integer-paise rounding", () => {
    const totals = computeInvoiceTotals({
      ...base,
      dentistItems: [{ quantity: 1, unitPricePaise: 99_900 }],
      discountType: "PERCENT",
      discountValue: 1_000,
    });
    expect(totals.subtotalPaise).toBe(99_900);
    expect(totals.discountPaise).toBe(9_990);
    expect(totals.grandTotalPaise).toBe(89_910);
  });

  it("rounds 10% of 999 paise up to 100 paise (Math.round, not floor)", () => {
    const totals = computeInvoiceTotals({
      ...base,
      dentistItems: [{ quantity: 1, unitPricePaise: 999 }],
      discountType: "PERCENT",
      discountValue: 1_000,
    });
    expect(totals.subtotalPaise).toBe(999);
    // 999 × 1000 / 10000 = 99.9 → 100
    expect(totals.discountPaise).toBe(100);
    expect(totals.grandTotalPaise).toBe(899);
  });

  it("clamps a percentage at 100% (10000 bps) — discount never exceeds the subtotal", () => {
    const totals = computeInvoiceTotals({
      ...base,
      dentistItems: [{ quantity: 1, unitPricePaise: 50_000 }],
      discountType: "PERCENT",
      discountValue: 10_000,
    });
    expect(totals.discountPaise).toBe(50_000);
    expect(totals.grandTotalPaise).toBe(0);
  });

  it("clamps an over-10000 bps input down to 100%", () => {
    const totals = computeInvoiceTotals({
      ...base,
      dentistItems: [{ quantity: 1, unitPricePaise: 50_000 }],
      discountType: "PERCENT",
      discountValue: 25_000, // way past 100%
    });
    expect(totals.discountPaise).toBe(50_000);
    expect(totals.grandTotalPaise).toBe(0);
  });

  it("clamps a negative percentage input to a zero discount", () => {
    const totals = computeInvoiceTotals({
      ...base,
      dentistItems: [{ quantity: 1, unitPricePaise: 10_000 }],
      discountType: "PERCENT",
      discountValue: -500,
    });
    expect(totals.discountPaise).toBe(0);
    expect(totals.grandTotalPaise).toBe(10_000);
  });
});

describe("FIXED discount (paise)", () => {
  it("applies the flat amount when it fits inside the subtotal", () => {
    const totals = computeInvoiceTotals({
      ...base,
      dentistItems: [{ quantity: 1, unitPricePaise: 25_000 }],
      discountType: "FIXED",
      discountValue: 5_000,
    });
    expect(totals.discountPaise).toBe(5_000);
    expect(totals.grandTotalPaise).toBe(20_000);
  });

  it("clamps a FIXED discount larger than the subtotal", () => {
    const totals = computeInvoiceTotals({
      ...base,
      dentistItems: [{ quantity: 1, unitPricePaise: 750 }],
      discountType: "FIXED",
      discountValue: 100_000,
    });
    expect(totals.discountPaise).toBe(750);
    expect(totals.grandTotalPaise).toBe(0);
  });

  it("clamps a negative FIXED discount to 0", () => {
    const totals = computeInvoiceTotals({
      ...base,
      dentistItems: [{ quantity: 1, unitPricePaise: 750 }],
      discountType: "FIXED",
      discountValue: -1,
    });
    expect(totals.discountPaise).toBe(0);
    expect(totals.grandTotalPaise).toBe(750);
  });
});

describe("grand total, outstanding and advance", () => {
  it("adds the previous outstanding balance to the discounted subtotal", () => {
    const totals = computeInvoiceTotals({
      ...base,
      dentistItems: [{ quantity: 1, unitPricePaise: 155_000 }],
      discountType: "PERCENT",
      discountValue: 1_000, // 15_500
      previousOutstandingPaise: 10_000,
    });
    expect(totals.discountPaise).toBe(15_500);
    expect(totals.grandTotalPaise).toBe(149_500); // 155000 − 15500 + 10000
    expect(totals.remainingPaise).toBe(149_500);
  });

  it("treats a negative outstanding as 0 (grand total never drops)", () => {
    const totals = computeInvoiceTotals({
      ...base,
      dentistItems: [{ quantity: 1, unitPricePaise: 10_000 }],
      previousOutstandingPaise: -5_000,
    });
    expect(totals.grandTotalPaise).toBe(10_000);
  });

  it("subtracts the advance from the remaining balance only", () => {
    const totals = computeInvoiceTotals({
      ...base,
      dentistItems: [{ quantity: 1, unitPricePaise: 100_000 }],
      advancePaise: 30_000,
    });
    expect(totals.grandTotalPaise).toBe(100_000);
    expect(totals.remainingPaise).toBe(70_000);
  });

  it("clamps remaining at 0 when the advance covers the grand total", () => {
    const totals = computeInvoiceTotals({
      ...base,
      dentistItems: [{ quantity: 1, unitPricePaise: 100_000 }],
      advancePaise: 250_000,
    });
    expect(totals.grandTotalPaise).toBe(100_000);
    expect(totals.remainingPaise).toBe(0);
  });

  it("legacy advance = 0 behaves exactly like before (remaining === grand)", () => {
    const totals = computeInvoiceTotals({
      ...base,
      labItems: [{ quantity: 1, unitPricePaise: 150_000 }],
      dentistItems: [{ quantity: 1, unitPricePaise: 5_000 }],
      discountType: "FIXED",
      discountValue: 20_000,
      previousOutstandingPaise: 10_000,
      advancePaise: 0,
    });
    expect(totals).toEqual({
      subtotalPaise: 155_000,
      discountPaise: 20_000,
      grandTotalPaise: 145_000,
      remainingPaise: 145_000,
    });
  });

  it("never produces a negative grand total, even at 100% discount + big advance", () => {
    const totals = computeInvoiceTotals({
      ...base,
      labItems: [{ quantity: 1, unitPricePaise: 1 }],
      discountType: "PERCENT",
      discountValue: 10_000,
      previousOutstandingPaise: -999,
      advancePaise: 1_000_000,
    });
    expect(totals.grandTotalPaise).toBe(0);
    expect(totals.remainingPaise).toBe(0);
    expect(totals.discountPaise).toBeGreaterThanOrEqual(0);
  });
});
