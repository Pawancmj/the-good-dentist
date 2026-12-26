/**
 * Phase E unit tests — reminder template rendering/validation and the
 * mock WhatsApp provider (no database, no network).
 */

import { describe, expect, it } from "vitest";

import {
  extractPlaceholders,
  formatReminderDate,
  formatReminderTime,
  renderReminderTemplate,
  DEFAULT_REMINDER_TEMPLATE,
} from "@/lib/server/reminders/template";
import { sendAppointmentReminder } from "@/lib/whatsapp";
import { updateReminderTemplateSchema } from "@/lib/server/validation";

const VARS = {
  patientName: "Asha Verma",
  clinicName: "The Good Dentist",
  date: "Friday, 25 December 2026",
  time: "10:30 am",
  doctor: "Dr. Nidhi Paliwal",
  service: "Dental Cleaning",
};

describe("renderReminderTemplate", () => {
  it("falls back to the built-in default for null/empty templates", () => {
    const fromNull = renderReminderTemplate(null, VARS);
    const fromEmpty = renderReminderTemplate("   ", VARS);
    // The default template is rendered with the vars substituted (not the raw text).
    expect(fromNull).toBe(renderReminderTemplate(DEFAULT_REMINDER_TEMPLATE, VARS));
    expect(fromEmpty).toBe(fromNull);
    expect(fromNull).toContain("Asha Verma");
    expect(fromNull).toContain("Friday, 25 December 2026");
    expect(fromNull).toContain("10:30 am");
    // The default must never leak unrendered tokens.
    expect(fromNull).not.toMatch(/\{(patientName|date|time|clinicName|doctor|service)\}/);
  });

  it("renders a custom template with every known placeholder replaced", () => {
    const custom = `Hello {patientName}, {service} on {date} at {time} with {doctor} at {clinicName}.`;
    const rendered = renderReminderTemplate(custom, VARS);
    expect(rendered).toBe(
      "Hello Asha Verma, Dental Cleaning on Friday, 25 December 2026 at 10:30 am with Dr. Nidhi Paliwal at The Good Dentist.",
    );
  });

  it("leaves unknown placeholders untouched (save-time validation rejects them)", () => {
    const rendered = renderReminderTemplate("Hi {patientName} — ref {bookingId}", VARS);
    expect(rendered).toContain("Asha Verma");
    expect(rendered).toContain("{bookingId}");
  });
});

describe("extractPlaceholders", () => {
  it("returns distinct placeholders, sorted", () => {
    expect(extractPlaceholders("{date} and {patientName} then {date}")).toEqual([
      "{date}",
      "{patientName}",
    ]);
    expect(extractPlaceholders("no tokens here")).toEqual([]);
  });
});

describe("reminder date/time formatting (clinic timezone)", () => {
  // 2026-12-25 05:00 UTC = 10:30 Asia/Kolkata.
  const instant = new Date("2026-12-25T05:00:00.000Z");

  it("formats the date in the clinic timezone", () => {
    expect(formatReminderDate(instant, "Asia/Kolkata")).toBe("Friday, 25 December 2026");
  });

  it("formats the time in the clinic timezone with a lowercase meridiem", () => {
    expect(formatReminderTime(instant, "Asia/Kolkata")).toBe("10:30 am");
  });

  it("rolls the date across midnight in the clinic timezone", () => {
    // 2026-12-24 19:00 UTC = 00:30 IST on the 25th.
    expect(formatReminderDate(new Date("2026-12-24T19:00:00.000Z"), "Asia/Kolkata")).toBe(
      "Friday, 25 December 2026",
    );
  });
});

describe("updateReminderTemplateSchema", () => {
  it("accepts null (reset to default) and an empty string", () => {
    expect(updateReminderTemplateSchema.safeParse({ reminderTemplate: null }).success).toBe(true);
    expect(updateReminderTemplateSchema.safeParse({ reminderTemplate: "  " }).success).toBe(true);
  });

  it("accepts a well-formed custom template (trimmed)", () => {
    const result = updateReminderTemplateSchema.safeParse({
      reminderTemplate: "  Hi {patientName}, see you on {date} at {time}.  ",
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.reminderTemplate).toBe(
        "Hi {patientName}, see you on {date} at {time}.",
      );
    }
  });

  it("rejects unknown placeholders", () => {
    const result = updateReminderTemplateSchema.safeParse({
      reminderTemplate: "Hi {patientName} on {date} at {time} — ref {bookingRef}",
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((issue) => issue.message.includes("placeholder"))).toBe(true);
    }
  });

  it("rejects templates missing a required placeholder", () => {
    for (const missing of ["{patientName}", "{date}", "{time}"]) {
      const template = ["{patientName}", "{date}", "{time}"]
        .filter((token) => token !== missing)
        .join(" ");
      const result = updateReminderTemplateSchema.safeParse({ reminderTemplate: template });
      expect(result.success).toBe(false);
    }
  });

  it("rejects a missing field and over-long templates", () => {
    expect(updateReminderTemplateSchema.safeParse({}).success).toBe(false);
    expect(
      updateReminderTemplateSchema.safeParse({
        reminderTemplate: `x${"y".repeat(2000)}`,
      }).success,
    ).toBe(false);
  });
});

describe("sendAppointmentReminder (mock provider)", () => {
  it("accepts a dialable number with a deterministic message id", async () => {
    const first = await sendAppointmentReminder("9876543210", "Reminder one");
    expect(first.ok).toBe(true);
    expect(first.provider).toBe("mock");
    expect(first.deliveryStatus).toBe("accepted");
    expect(first.providerMessageId).toMatch(/^mock_[0-9a-f]{20}$/);

    const again = await sendAppointmentReminder("9876543210", "Reminder one");
    expect(again.providerMessageId).toBe(first.providerMessageId);

    const different = await sendAppointmentReminder("9876543210", "Reminder two");
    expect(different.providerMessageId).not.toBe(first.providerMessageId);
  });

  it("fails locally for a number that cannot dial — never any network", async () => {
    const result = await sendAppointmentReminder("123", "Reminder");
    expect(result.ok).toBe(false);
    expect(result.provider).toBe("mock");
    expect(result.deliveryStatus).toBe("failed");
    expect(result.providerMessageId).toBeNull();
    expect(result.error).toMatch(/dialable/i);
  });

  it("tolerates formatting characters in the number (digits are kept)", async () => {
    const result = await sendAppointmentReminder("+91 98765-43210", "Reminder");
    expect(result.ok).toBe(true);
  });
});
