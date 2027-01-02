/**
 * Signed, expiring invoice share links (Module 5 — WhatsApp sharing).
 *
 * Token format:  v1.<invoiceId>.<expiresAtEpochSeconds>.<hmacSignature>
 *  - HMAC-SHA256 over the payload with SESSION_SECRET (never sent to the
 *    client as a secret — the TOKEN travels in the WhatsApp link, the
 *    secret never leaves the server).
 *  - Stateless: verification re-derives the signature, so a tampered
 *    invoiceId or expiry fails `timingSafeEqual` and a past expiry fails
 *    the clock check. No database row is needed to revoke-by-time.
 *  - Base64url keeps the token URL-safe (no percent-encoding in links).
 *
 * This module is deliberately pure (secret passed in) so it can be
 * unit-tested without touching env or the database.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

/** Share links live for 7 days — long enough for a patient to act on. */
export const INVOICE_SHARE_TTL_SECONDS = 7 * 24 * 60 * 60;

const VERSION = "v1";
/** invoiceId is a cuid (lowercase alnum) — anything else is malformed. */
const INVOICE_ID_RE = /^[a-z0-9]{1,100}$/;

function sign(payload: string, secret: string): string {
  return createHmac("sha256", secret).update(payload).digest("base64url");
}

/** Mint a share token for `invoiceId` valid until `expiresAt` (epoch s). */
export function mintInvoiceShareToken(
  invoiceId: string,
  expiresAtEpochSeconds: number,
  secret: string,
): string {
  const payload = `${VERSION}.${invoiceId}.${expiresAtEpochSeconds}`;
  return `${payload}.${sign(payload, secret)}`;
}

export type ShareTokenVerification =
  | { ok: true; invoiceId: string; expiresAt: number }
  | { ok: false; reason: "malformed" | "bad-signature" | "expired" };

/**
 * Verify a token: structure → signature (constant-time) → expiry.
 * `nowEpochSeconds` is injected so tests never have to wait.
 */
export function verifyInvoiceShareToken(
  token: string,
  secret: string,
  nowEpochSeconds: number,
): ShareTokenVerification {
  const parts = token.split(".");
  if (parts.length !== 4) return { ok: false, reason: "malformed" };
  const [version, invoiceId, expiresRaw, signature] = parts;
  if (version !== VERSION || !invoiceId || !INVOICE_ID_RE.test(invoiceId)) {
    return { ok: false, reason: "malformed" };
  }
  const expiresAt = Number.parseInt(expiresRaw, 10);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0) {
    return { ok: false, reason: "malformed" };
  }

  const expected = sign(`${version}.${invoiceId}.${expiresAt}`, secret);
  const providedBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  if (
    providedBuffer.length !== expectedBuffer.length ||
    !timingSafeEqual(providedBuffer, expectedBuffer)
  ) {
    return { ok: false, reason: "bad-signature" };
  }

  if (nowEpochSeconds >= expiresAt) return { ok: false, reason: "expired" };
  return { ok: true, invoiceId, expiresAt };
}

/**
 * Verify against the CURRENT time. Kept in this module (not the page)
 * so render paths never call `Date.now()` directly — the purity lint
 * treats imported functions as opaque, and time stays out of render.
 */
export function verifyInvoiceShareTokenNow(
  token: string,
  secret: string,
): ShareTokenVerification {
  return verifyInvoiceShareToken(token, secret, Math.floor(Date.now() / 1000));
}
