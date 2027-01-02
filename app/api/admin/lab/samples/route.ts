/**
 * /api/admin/lab/samples — sample registry (Module 1).
 *
 * GET  → 200 { samples, pagination } — server-side search (patient name
 *        OR sample id), filters (lab / status / sent range / received
 *        range), sort and pagination. 400 invalid query · 401 · 403 ·
 *        503 no DB.
 * POST → 201 { sample } — ADMIN only — patient + sample fields; the
 *        server allocates the unique LAB-YYYY-NNNN id in the create
 *        transaction, validates the lab link (unknown 404 / deactivated
 *        409) and audits labwork.create in the same transaction.
 *        400 validation · 404 · 409 · 401 · 403.
 * DELETE → 405 (samples are edited through /api/admin/lab-work/[id]).
 *
 * All responses are Cache-Control: no-store.
 */

import { NextRequest, NextResponse } from "next/server";

import { handleRouteError, jsonCreated, jsonError, jsonOk } from "@/lib/server/api";
import {
  AdminError,
  createLabSample,
  listLabSamples,
} from "@/lib/server/admin/lab-work";
import { requireRole } from "@/lib/server/guard";
import {
  adminLabSamplesQuerySchema,
  createLabSampleSchema,
  parseJsonBody,
  safeParseWith,
} from "@/lib/server/validation";

export const runtime = "nodejs";

const NO_STORE = { headers: { "Cache-Control": "no-store" } };

export async function GET(request: NextRequest) {
  const guard = await requireRole(request, ["ADMIN"]);
  if (guard.response) return guard.response;

  const query = Object.fromEntries(request.nextUrl.searchParams.entries());
  const parsed = safeParseWith(adminLabSamplesQuerySchema, query);
  if (!parsed.ok) {
    return jsonError("VALIDATION_ERROR", "Please review the highlighted fields.", parsed.fields);
  }

  try {
    const page = await listLabSamples(parsed.data);
    if (!page) {
      return jsonError(
        "SERVICE_UNAVAILABLE",
        "Lab samples are temporarily unavailable — the database is not configured.",
      );
    }
    return jsonOk(page, NO_STORE);
  } catch (error) {
    if (error instanceof AdminError) {
      return jsonError(error.code, error.message, error.fields);
    }
    return handleRouteError(error, "admin/lab/samples");
  }
}

export async function POST(request: NextRequest) {
  const guard = await requireRole(request, ["ADMIN"]);
  if (guard.response) return guard.response;

  const body = parseJsonBody(await request.text());
  if (body === undefined) return jsonError("VALIDATION_ERROR", "Invalid request body.");
  const parsed = safeParseWith(createLabSampleSchema, body);
  if (!parsed.ok) {
    return jsonError("VALIDATION_ERROR", "Please review the highlighted fields.", parsed.fields);
  }

  try {
    const sample = await createLabSample(parsed.data, guard.staff.id);
    return jsonCreated({ sample }, NO_STORE);
  } catch (error) {
    if (error instanceof AdminError) {
      return jsonError(error.code, error.message, error.fields);
    }
    return handleRouteError(error, "admin/lab/samples");
  }
}

export async function DELETE() {
  return NextResponse.json(
    { error: { code: "NOT_FOUND", message: "Samples are edited through /api/admin/lab-work/[id]." } },
    { status: 405, headers: { Allow: "GET, POST", "Cache-Control": "no-store" } },
  );
}
