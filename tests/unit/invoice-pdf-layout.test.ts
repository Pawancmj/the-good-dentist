/**
 * Module 4 unit tests — pure PDF layout helpers
 * (lib/server/admin/invoice-pdf.tsx): table pagination, money/date
 * formatting and row-height estimation. No rendering, no database.
 */

import { describe, expect, it } from "vitest";

import {
  FIRST_PAGE_CAPACITY,
  LATER_PAGE_CAPACITY,
  estimateRowHeight,
  formatDisplayDate,
  formatRs,
  paginateTableRows,
  type PdfTableRow,
} from "@/lib/server/admin/invoice-pdf";

function row(height: number, isSectionHeader = false): PdfTableRow {
  return { cells: ["x"], height, ...(isSectionHeader ? { isSectionHeader } : {}) };
}

describe("page capacities", () => {
  it("are positive and the first page is the smaller one", () => {
    expect(FIRST_PAGE_CAPACITY).toBeGreaterThan(0);
    expect(LATER_PAGE_CAPACITY).toBeGreaterThan(0);
    // Page 1 carries the logo/contact header + bill-to block on top of
    // the reserved summary/signature/footer, so it fits FEWER rows than
    // continuation pages (which only have a slim header).
    expect(FIRST_PAGE_CAPACITY).toBeLessThan(LATER_PAGE_CAPACITY);
  });
});

describe("paginateTableRows", () => {
  it("keeps rows that fit on the first page in ONE page", () => {
    const rows = [row(40), row(40), row(40)];
    const pages = paginateTableRows(rows, 200, 400);
    expect(pages).toHaveLength(1);
    expect(pages[0]).toHaveLength(3);
  });

  it("overflows into later pages with the smaller first-page capacity", () => {
    // 5 × 40pt = 200pt; only 120pt fits on page 1 → spills over.
    const rows = [row(40), row(40), row(40), row(40), row(40)];
    const pages = paginateTableRows(rows, 120, 80);

    expect(pages.length).toBeGreaterThan(1);
    // Every row survives, in order, exactly once.
    const flattened = pages.flat();
    expect(flattened).toHaveLength(rows.length);
    expect(flattened).toEqual(rows);
    // First page honours the first-page capacity; the rest the later one.
    const pageHeight = (page: PdfTableRow[]) => page.reduce((sum, r) => sum + r.height, 0);
    expect(pageHeight(pages[0])).toBeLessThanOrEqual(120);
    for (const page of pages.slice(1)) {
      expect(pageHeight(page)).toBeLessThanOrEqual(80);
    }
  });

  it("never leaves a section header dangling alone at a page bottom", () => {
    // Header (22) + first row (30) must travel together: with 60pt on
    // page 1, a bare header would fit after the first row — it must not.
    const header = row(22, true);
    const rows = [row(30), header, row(30), row(30), row(30), row(30)];
    const pages = paginateTableRows(rows, 60, 60);

    expect(pages.length).toBeGreaterThan(1);
    for (const page of pages) {
      const last = page[page.length - 1];
      // A page never ENDS on a section header (headers are glued to the
      // row that follows them) unless it is the very last row overall.
      if (last?.isSectionHeader) expect(page).toBe(pages[pages.length - 1]);
    }
    // The header shares a page with the row it introduces.
    const pageWithHeader = pages.find((page) => page.includes(header))!;
    const headerIndex = pageWithHeader.indexOf(header);
    expect(pageWithHeader[headerIndex + 1]).toBe(rows[2]);
  });

  it("returns one empty page for empty input", () => {
    const pages = paginateTableRows([], 100, 100);
    expect(pages).toEqual([[]]);
    expect(pages).toHaveLength(1);
    expect(pages[0]).toHaveLength(0);
  });
});

describe("formatRs", () => {
  it("groups paise into Indian digit groups with 2 decimals", () => {
    expect(formatRs(123_456_789)).toBe("12,34,567.89");
    expect(formatRs(100)).toBe("1.00");
    expect(formatRs(12_345)).toBe("123.45");
    expect(formatRs(0)).toBe("0.00");
    expect(formatRs(5)).toBe("0.05");
  });
});

describe("formatDisplayDate", () => {
  it("renders YYYY-MM-DD as '30 Dec 2026' deterministically", () => {
    expect(formatDisplayDate("2026-12-30")).toBe("30 Dec 2026");
    expect(formatDisplayDate("2026-01-05")).toBe("5 Jan 2026");
    expect(formatDisplayDate("2026-06-01")).toBe("1 Jun 2026");
  });

  it("returns the input unchanged when it is not a date key", () => {
    expect(formatDisplayDate("not-a-date")).toBe("not-a-date");
  });
});

describe("estimateRowHeight", () => {
  it("is at least one line tall (12 + 11pt)", () => {
    expect(estimateRowHeight("", 34)).toBeGreaterThanOrEqual(23);
    expect(estimateRowHeight("x", 34)).toBe(23);
  });

  it("grows with the description length", () => {
    const short = estimateRowHeight("Crown 36", 34);
    const medium = estimateRowHeight("Zirconia crown 36 — shade A2, layered porcelain", 34);
    const long = estimateRowHeight("x".repeat(300), 34);

    expect(medium).toBeGreaterThan(short);
    expect(long).toBeGreaterThan(medium);
    // 300 chars / 34 per line = 9 lines → 12 + 9×11 = 111pt
    expect(long).toBe(12 + Math.ceil(300 / 34) * 11);
  });
});
