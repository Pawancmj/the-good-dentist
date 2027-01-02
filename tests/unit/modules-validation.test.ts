/**
 * Modules 1–6 unit tests — the new request-validation schemas
 * (lib/server/validation.ts). Zod v4, no database.
 *
 * Covers the invoice wizard (line + percent bounds, defaults), the lab
 * sample / registry / expense schemas and the list-query refinements
 * (inverted date ranges, coercion, strict bodies).
 */

import { describe, expect, it } from "vitest";

import {
  adminInvoiceHistoryQuerySchema,
  adminLabSamplesQuerySchema,
  createLabSampleSchema,
  createLaboratoryPaymentSchema,
  eligibleLabWorkQuerySchema,
  invoiceWizardSchema,
} from "@/lib/server/validation";

describe("invoiceWizardSchema", () => {
  const minimal = {
    patientId: "pat_1",
    invoiceDate: "2026-06-05",
    dentistItems: [{ description: "Consultation", quantity: 1, unitPricePaise: 2_500 }],
  };

  it("rejects an invoice with zero lines", () => {
    const result = invoiceWizardSchema.safeParse({
      patientId: "pat_1",
      invoiceDate: "2026-06-05",
      labItems: [],
      dentistItems: [],
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((issue) => issue.message.includes("at least one line"))).toBe(
        true,
      );
    }
  });

  it("rejects a percentage discount above 10000 bps", () => {
    const result = invoiceWizardSchema.safeParse({
      ...minimal,
      discountType: "PERCENT",
      discountValue: 10_001,
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((issue) => issue.message.includes("cannot exceed 100%"))).toBe(
        true,
      );
    }

    // Exactly 100% is allowed (clamped later by computeInvoiceTotals).
    expect(
      invoiceWizardSchema.safeParse({
        ...minimal,
        discountType: "PERCENT",
        discountValue: 10_000,
      }).success,
    ).toBe(true);
  });

  it("applies documented defaults (NONE discount, 0 advance, empty arrays)", () => {
    const result = invoiceWizardSchema.safeParse(minimal);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).toMatchObject({
        discountType: "NONE",
        discountValue: 0,
        advancePaise: 0,
        labItems: [],
      });
      expect(result.data.dentistItems).toHaveLength(1);
      expect(result.data.notes).toBeUndefined();
      expect(result.data.doctorId).toBeUndefined();
    }
  });

  it("is strict — a client-sent total or unknown key is rejected", () => {
    expect(invoiceWizardSchema.safeParse({ ...minimal, totalPaise: 1 }).success).toBe(false);
  });

  it("rejects a missing patient, bad date and negative money", () => {
    expect(invoiceWizardSchema.safeParse({ ...minimal, patientId: "" }).success).toBe(false);
    expect(invoiceWizardSchema.safeParse({ ...minimal, invoiceDate: "05/06/2026" }).success).toBe(
      false,
    );
    expect(
      invoiceWizardSchema.safeParse({ ...minimal, advancePaise: -1 }).success,
    ).toBe(false);
    expect(
      invoiceWizardSchema.safeParse({
        ...minimal,
        dentistItems: [{ description: "x", quantity: 1, unitPricePaise: -100 }],
      }).success,
    ).toBe(false);
  });
});

describe("createLabSampleSchema", () => {
  const minimal = {
    labName: "Precision Dental Lab",
    instructions: "Zirconia crown 36",
    dateSent: "2026-05-01",
  };

  it("requires a patientId (the registry body is the lab-work body + patient)", () => {
    const without = createLabSampleSchema.safeParse(minimal);
    expect(without.success).toBe(false);
    if (!without.success) {
      expect(without.error.issues.some((issue) => issue.path[0] === "patientId")).toBe(true);
    }

    const withPatient = createLabSampleSchema.safeParse({ ...minimal, patientId: "pat_1" });
    expect(withPatient.success).toBe(true);
  });

  it("keeps the lab-work rules (strict body, required instructions/date)", () => {
    expect(createLabSampleSchema.safeParse({ ...minimal, patientId: "p", bogus: 1 }).success).toBe(
      false,
    );
    expect(
      createLabSampleSchema.safeParse({ labName: "L", instructions: "", dateSent: "2026-05-01" })
        .success,
    ).toBe(false);
    expect(
      createLabSampleSchema.safeParse({ ...minimal, patientId: "p", dateSent: "not-a-date" })
        .success,
    ).toBe(false);
  });
});

describe("adminLabSamplesQuerySchema", () => {
  it("rejects an inverted sent range (sentFrom > sentTo)", () => {
    expect(
      adminLabSamplesQuerySchema.safeParse({ sentFrom: "2026-05-10", sentTo: "2026-05-01" })
        .success,
    ).toBe(false);
    expect(
      adminLabSamplesQuerySchema.safeParse({ sentFrom: "2026-05-01", sentTo: "2026-05-10" })
        .success,
    ).toBe(true);
  });

  it("rejects an inverted received range (receivedFrom > receivedTo)", () => {
    expect(
      adminLabSamplesQuerySchema.safeParse({
        receivedFrom: "2026-05-10",
        receivedTo: "2026-05-01",
      }).success,
    ).toBe(false);
    expect(
      adminLabSamplesQuerySchema.safeParse({
        receivedFrom: "2026-05-01",
        receivedTo: "2026-05-10",
      }).success,
    ).toBe(true);
  });

  it("coerces page/pageSize from query strings and bounds them", () => {
    const ok = adminLabSamplesQuerySchema.safeParse({ page: "2", pageSize: "50" });
    expect(ok.success).toBe(true);
    if (ok.success) expect(ok.data).toMatchObject({ page: 2, pageSize: 50 });

    expect(adminLabSamplesQuerySchema.safeParse({ page: "0" }).success).toBe(false);
    expect(adminLabSamplesQuerySchema.safeParse({ pageSize: "101" }).success).toBe(false);
    expect(adminLabSamplesQuerySchema.safeParse({}).success).toBe(true);
  });

  it("accepts every documented sort key and rejects unknown ones", () => {
    for (const sort of ["dateSent", "receivedOn", "patientName", "amount"]) {
      expect(adminLabSamplesQuerySchema.safeParse({ sort }).success).toBe(true);
    }
    expect(adminLabSamplesQuerySchema.safeParse({ sort: "costPaise" }).success).toBe(false);
  });
});

describe("createLaboratoryPaymentSchema", () => {
  const minimal = {
    laboratoryId: "lab_1",
    paidOn: "2026-05-02",
    amountPaise: 50_000,
    method: "UPI",
  };

  it("accepts a valid expense entry (with optional reference/note)", () => {
    expect(
      createLaboratoryPaymentSchema.safeParse({ ...minimal, reference: "UPI-1", note: "Crown" })
        .success,
    ).toBe(true);
  });

  it("rejects a non-positive amount", () => {
    expect(createLaboratoryPaymentSchema.safeParse({ ...minimal, amountPaise: 0 }).success).toBe(
      false,
    );
    expect(createLaboratoryPaymentSchema.safeParse({ ...minimal, amountPaise: -100 }).success).toBe(
      false,
    );
    expect(
      createLaboratoryPaymentSchema.safeParse({ ...minimal, amountPaise: 12.5 }).success,
    ).toBe(false);
  });

  it("requires laboratoryId, a valid date and a known method (strict body)", () => {
    const noLab = { paidOn: minimal.paidOn, amountPaise: minimal.amountPaise, method: minimal.method };
    expect(createLaboratoryPaymentSchema.safeParse(noLab).success).toBe(false);
    expect(
      createLaboratoryPaymentSchema.safeParse({ ...minimal, paidOn: "yesterday" }).success,
    ).toBe(false);
    expect(createLaboratoryPaymentSchema.safeParse({ ...minimal, method: "BITCOIN" }).success).toBe(
      false,
    );
    expect(createLaboratoryPaymentSchema.safeParse({ ...minimal, bogus: true }).success).toBe(false);
  });
});

describe("adminInvoiceHistoryQuerySchema", () => {
  it("rejects from > to", () => {
    expect(
      adminInvoiceHistoryQuerySchema.safeParse({ from: "2026-06-30", to: "2026-06-01" }).success,
    ).toBe(false);
    expect(
      adminInvoiceHistoryQuerySchema.safeParse({ from: "2026-06-01", to: "2026-06-30" }).success,
    ).toBe(true);
  });

  it("accepts the DRAFT status filter and coerces pagination", () => {
    const ok = adminInvoiceHistoryQuerySchema.safeParse({
      status: "DRAFT",
      page: "1",
      pageSize: "10",
      sort: "totalPaise",
      dir: "asc",
    });
    expect(ok.success).toBe(true);
    if (ok.success) expect(ok.data).toMatchObject({ page: 1, pageSize: 10 });

    expect(adminInvoiceHistoryQuerySchema.safeParse({ status: "ARCHIVED" }).success).toBe(false);
    expect(adminInvoiceHistoryQuerySchema.safeParse({ sort: "paidPaise" }).success).toBe(false);
  });
});

describe("eligibleLabWorkQuerySchema", () => {
  it("requires patientId and accepts an optional invoiceId", () => {
    expect(eligibleLabWorkQuerySchema.safeParse({}).success).toBe(false);
    expect(eligibleLabWorkQuerySchema.safeParse({ patientId: "pat_1" }).success).toBe(true);

    const withDraft = eligibleLabWorkQuerySchema.safeParse({
      patientId: "pat_1",
      invoiceId: "inv_1",
    });
    expect(withDraft.success).toBe(true);
    if (withDraft.success) expect(withDraft.data.invoiceId).toBe("inv_1");
  });

  it("is strict — unknown query keys are rejected", () => {
    expect(
      eligibleLabWorkQuerySchema.safeParse({ patientId: "pat_1", includeInvoiced: "true" }).success,
    ).toBe(false);
  });
});
