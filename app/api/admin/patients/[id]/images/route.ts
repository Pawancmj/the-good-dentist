/**
 * /api/admin/patients/[id]/images — private image gallery (Phase C).
 *
 * GET → 200 { gallery: { timezone, groups[], total, counts } } — ADMIN only.
 *       Groups are visits (newest first) containing their AVAILABLE images
 *       (metadata only — never bytes or storage keys). `?category=` filters
 *       server-side; `counts` always reflects ALL categories for the chips.
 *       400 unknown category · 404 unknown patient · 401 · 403 (STAFF) ·
 *       503 no DB.
 * POST/DELETE → 405.
 *
 * Image URLs are NOT issued here: the client requests them through the
 * audited batch endpoint (POST /api/admin/dental-records/files/urls).
 * All responses are Cache-Control: no-store (patient PII).
 */

import { NextRequest, NextResponse } from "next/server";

import { handleRouteError, jsonError, jsonOk } from "@/lib/server/api";
import { AdminError, getPatientGallery } from "@/lib/server/admin/patient-images";
import { requireRole } from "@/lib/server/guard";
import { dentalImageCategorySchema } from "@/lib/server/validation";

export const runtime = "nodejs";

type RouteContext = { params: Promise<{ id: string }> };

const NO_STORE = { headers: { "Cache-Control": "no-store" } };

export async function GET(request: NextRequest, context: RouteContext) {
  const guard = await requireRole(request, ["ADMIN"]);
  if (guard.response) return guard.response;

  const categoryRaw = request.nextUrl.searchParams.get("category");
  let category;
  if (categoryRaw !== null && categoryRaw !== "") {
    const parsed = dentalImageCategorySchema.safeParse(categoryRaw);
    if (!parsed.success) {
      return jsonError("VALIDATION_ERROR", "Unknown image category.", {
        category: "Choose one of the supported categories.",
      });
    }
    category = parsed.data;
  }

  const { id } = await context.params;
  try {
    const gallery = await getPatientGallery(id, category);
    return jsonOk({ gallery }, NO_STORE);
  } catch (error) {
    if (error instanceof AdminError) {
      return jsonError(error.code, error.message, error.fields);
    }
    return handleRouteError(error, "admin/patients/[id]/images");
  }
}

export async function POST() {
  return NextResponse.json(
    { error: { code: "NOT_FOUND", message: "The gallery is read-only." } },
    { status: 405, headers: { Allow: "GET", "Cache-Control": "no-store" } },
  );
}

export async function DELETE() {
  return NextResponse.json(
    { error: { code: "NOT_FOUND", message: "The gallery is read-only." } },
    { status: 405, headers: { Allow: "GET", "Cache-Control": "no-store" } },
  );
}
