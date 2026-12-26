/**
 * Shared bearer auth for Vercel Cron routes (both cron endpoints reuse
 * this — one implementation, one audit trail of reasoning).
 *
 * F-9: hash BOTH sides to fixed-length SHA-256 digests before the
 * constant-time compare — no length pre-check means no length oracle,
 * and any bearer length (shorter or longer than the secret) is handled
 * by the same path. Cryptographic equality of the digests implies
 * equality of the inputs (SHA-256 preimage resistance).
 *
 * Callers MUST fail closed first: `getCronSecret()` returns null when
 * CRON_SECRET is unset (and when it is < 32 chars in production) and the
 * route answers 503 — never runs unauthenticated.
 */

import { createHash, timingSafeEqual } from "node:crypto";

/** Constant-time-ish bearer match against the configured cron secret. */
export function bearerMatches(header: string | null, secret: string): boolean {
  if (!header || !header.startsWith("Bearer ")) return false;
  const provided = header.slice("Bearer ".length);
  const a = createHash("sha256").update(provided, "utf8").digest();
  const b = createHash("sha256").update(secret, "utf8").digest();
  return timingSafeEqual(a, b);
}
