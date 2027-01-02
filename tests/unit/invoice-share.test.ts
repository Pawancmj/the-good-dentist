/**
 * Module 5 unit tests — signed invoice share tokens (lib/server/
 * invoice-share.ts). Pure functions only: no database, no env reads.
 *
 * Covers the mint → verify round trip, the injected-clock expiry check,
 * tampered/wrong-secret signatures, every malformed-token shape and the
 * documented token format + 7-day TTL.
 */

import { describe, expect, it } from "vitest";

import {
  INVOICE_SHARE_TTL_SECONDS,
  mintInvoiceShareToken,
  verifyInvoiceShareToken,
  verifyInvoiceShareTokenNow,
} from "@/lib/server/invoice-share";

const SECRET = "unit-test-secret-for-invoice-share";
const OTHER_SECRET = "a-completely-different-secret";
const INVOICE_ID = "clxq7p9n0000v8s0000abcd1";
const NOW = 1_767_225_600; // 2026-01-01T00:00:00Z

describe("mint → verify round trip", () => {
  it("verifies a freshly minted token and returns its claims", () => {
    const expiresAt = NOW + 3600;
    const token = mintInvoiceShareToken(INVOICE_ID, expiresAt, SECRET);

    const result = verifyInvoiceShareToken(token, SECRET, NOW);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.invoiceId).toBe(INVOICE_ID);
      expect(result.expiresAt).toBe(expiresAt);
    }
  });

  it("matches the documented token shape v1.<invoiceId>.<epochSeconds>.<sig>", () => {
    const token = mintInvoiceShareToken(INVOICE_ID, NOW + 60, SECRET);
    expect(token).toMatch(/^v1\.[^/]+\.\d+\.[A-Za-z0-9_-]+$/);
    expect(token.split(".")).toHaveLength(4);
    expect(token.startsWith(`v1.${INVOICE_ID}.`)).toBe(true);
    // Base64url keeps the token URL-safe (no percent-encoding needed).
    expect(token).not.toMatch(/[+/=]/);
  });

  it("verifies against the current clock (verifyInvoiceShareTokenNow)", () => {
    const token = mintInvoiceShareToken(INVOICE_ID, Math.floor(Date.now() / 1000) + 600, SECRET);
    const result = verifyInvoiceShareTokenNow(token, SECRET);
    expect(result.ok).toBe(true);
  });
});

describe("expiry (injected clock)", () => {
  it("accepts a token one second before expiry", () => {
    const expiresAt = NOW + 100;
    const token = mintInvoiceShareToken(INVOICE_ID, expiresAt, SECRET);
    const result = verifyInvoiceShareToken(token, SECRET, expiresAt - 1);
    expect(result.ok).toBe(true);
  });

  it("rejects a token at and past its expiry", () => {
    const expiresAt = NOW + 100;
    const token = mintInvoiceShareToken(INVOICE_ID, expiresAt, SECRET);

    const atExpiry = verifyInvoiceShareToken(token, SECRET, expiresAt);
    expect(atExpiry).toEqual({ ok: false, reason: "expired" });

    const pastExpiry = verifyInvoiceShareToken(token, SECRET, expiresAt + 1);
    expect(pastExpiry).toEqual({ ok: false, reason: "expired" });
  });
});

describe("signatures", () => {
  it("rejects a tampered signature", () => {
    const token = mintInvoiceShareToken(INVOICE_ID, NOW + 600, SECRET);
    const last = token.slice(-1);
    const tampered = `${token.slice(0, -1)}${last === "A" ? "B" : "A"}`;
    expect(tampered).not.toBe(token);
    expect(verifyInvoiceShareToken(tampered, SECRET, NOW)).toEqual({
      ok: false,
      reason: "bad-signature",
    });
  });

  it("rejects a tampered payload (invoice id swapped)", () => {
    const token = mintInvoiceShareToken(INVOICE_ID, NOW + 600, SECRET);
    const [, , expiry, signature] = token.split(".");
    const forged = `v1.someoneelsesinvoice.${expiry}.${signature}`;
    expect(verifyInvoiceShareToken(forged, SECRET, NOW)).toEqual({
      ok: false,
      reason: "bad-signature",
    });
  });

  it("rejects a token signed with the wrong secret", () => {
    const token = mintInvoiceShareToken(INVOICE_ID, NOW + 600, OTHER_SECRET);
    expect(verifyInvoiceShareToken(token, SECRET, NOW)).toEqual({
      ok: false,
      reason: "bad-signature",
    });
  });
});

describe("malformed tokens", () => {
  const malformed = (token: string): void => {
    expect(verifyInvoiceShareToken(token, SECRET, NOW)).toEqual({
      ok: false,
      reason: "malformed",
    });
  };

  it("rejects the wrong number of parts", () => {
    malformed(""); // no parts at all
    malformed("v1.abc123.600"); // 3 parts
    malformed(`v1.${INVOICE_ID}.${NOW}.sig.extra`); // 5 parts
  });

  it("rejects a bad version prefix", () => {
    malformed(`v2.${INVOICE_ID}.${NOW}.sig`);
    malformed(`V1.${INVOICE_ID}.${NOW}.sig`);
  });

  it("rejects an empty invoice id", () => {
    malformed(`v1..${NOW}.sig`);
  });

  it("rejects a non-integer or non-positive expiry", () => {
    malformed(`v1.${INVOICE_ID}.not-a-number.sig`);
    malformed(`v1.${INVOICE_ID}.12.5.sig`); // parseInt stops at "."
    malformed(`v1.${INVOICE_ID}.0.sig`);
    malformed(`v1.${INVOICE_ID}.-100.sig`);
  });

  it("rejects an invoice id that is not cuid-shaped", () => {
    malformed(`v1.${"x".repeat(101)}.${NOW}.sig`);
    malformed(`v1.Has_Uppercase.${NOW}.sig`);
  });
});

describe("TTL constant", () => {
  it("share links live exactly 7 days", () => {
    expect(INVOICE_SHARE_TTL_SECONDS).toBe(7 * 24 * 60 * 60);
    expect(INVOICE_SHARE_TTL_SECONDS).toBe(604_800);
  });
});
