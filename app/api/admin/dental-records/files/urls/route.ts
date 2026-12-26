/**
 * /api/admin/dental-records/files/urls — batch presigned GET URLs for the
 * patient gallery (Phase C).
 *
 * POST → 200 { files: [{ fileId, url, expiresAt }] } — ADMIN only. Issues
 *         short-lived signed URLs for up to 100 AVAILABLE images whose
 *         record is not soft-deleted; ids that no longer qualify are
 *         skipped (one deleted image never fails a whole gallery refresh).
 *         Every issued URL writes its own `dentalfile.download` audit row —
 *         a batch is a convenience, never an audit bypass. 400 validation ·
 *         401 · 403 (STAFF) · 429 · 503 no DB / no storage.
 * GET/DELETE → 405 (single-file URLs keep using
 *         /files/[fileId]/url).
 *
 * No response ever contains R2 credentials — only the signed URLs.
 * All responses are Cache-Control: no-store.
 */

import { NextRequest, NextResponse } from "next/server";

import { handleRouteError, jsonError, jsonOk, jsonRateLimited } from "@/lib/server/api";
import { AdminError, getDentalFileUrls } from "@/lib/server/admin/dental-files";
import { requireRole } from "@/lib/server/guard";
import { checkRateLimit } from "@/lib/server/rate-limit";
import { galleryUrlBatchSchema, parseJsonBody, safeParseWith } from "@/lib/server/validation";

export const runtime = "nodejs";

const NO_STORE = { headers: { "Cache-Control": "no-store" } };

/** Per-staff batch budget: a gallery refresh every few seconds at most. */
const URL_LIMIT = 20;
const RATE_WINDOW_MS = 60_000;

export async function POST(request: NextRequest) {
  const guard = await requireRole(request, ["ADMIN"]);
  if (guard.response) return guard.response;

  // Rate limit keyed by the AUTHENTICATED staff id (429 + Retry-After),
  // applied before any DB/storage work.
  const limit = checkRateLimit(`dental-urls:${guard.staff.id}`, URL_LIMIT, RATE_WINDOW_MS);
  if (!limit.ok) return jsonRateLimited(limit.retryAfterMs);

  const body = parseJsonBody(await request.text());
  if (body === undefined) return jsonError("VALIDATION_ERROR", "Invalid request body.");
  const parsed = safeParseWith(galleryUrlBatchSchema, body);
  if (!parsed.ok) {
    return jsonError("VALIDATION_ERROR", "Please review the highlighted fields.", parsed.fields);
  }

  try {
    const files = await getDentalFileUrls(parsed.data.fileIds, guard.staff.id);
    return jsonOk({ files }, NO_STORE);
  } catch (error) {
    if (error instanceof AdminError) {
      return jsonError(error.code, error.message, error.fields);
    }
    return handleRouteError(error, "admin/dental-records/files/urls");
  }
}

export async function GET() {
  return NextResponse.json(
    {
      error: {
        code: "NOT_FOUND",
        message: "Image URLs are requested through POST for the gallery.",
      },
    },
    { status: 405, headers: { Allow: "POST", "Cache-Control": "no-store" } },
  );
}

export async function DELETE() {
  return NextResponse.json(
    { error: { code: "NOT_FOUND", message: "Image URLs are requested through POST." } },
    { status: 405, headers: { Allow: "POST", "Cache-Control": "no-store" } },
  );
}
