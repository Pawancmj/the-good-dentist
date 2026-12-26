"use client";

/**
 * Images tab (Phase C) — the patient's private image gallery.
 *
 *  - Metadata (visits, categories, sizes) comes from
 *    GET /api/admin/patients/[id]/images — no bytes, no storage keys.
 *  - Thumbnails resolve through the audited BATCH url endpoint (one
 *    request per ≤100 images). Signed URLs expire after ~5 minutes: an
 *    expired or failed thumbnail shows a reload affordance instead of a
 *    broken image, and reloading re-issues only what is missing.
 *  - Category chips are server-computed counts (the whole patient, not
 *    just the current page); selecting one re-fetches with ?category=.
 *  - ADMIN only — the parent renders a locked placeholder for STAFF
 *    (the API re-checks with requireRole anyway).
 *
 * Data flow: ONE fetch key (patient id + category + reload token); stale
 * responses can never render for a newer query.
 */

import { Images, Lock, RefreshCw } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  ApiClientError,
  fetchPatientGallery,
  requestImageUrls,
  type DentalImageCategoryKey,
  type PatientGallery,
} from "@/lib/client/admin";
import { cn } from "@/lib/utils";

type DataState =
  | { fetchKey: string; status: "loading" }
  | { fetchKey: string; status: "error"; message: string }
  | { fetchKey: string; status: "ready"; gallery: PatientGallery };

type PatientImagesTabProps = {
  patientId: string;
  /** Server-derived role flag; the API re-checks every request. */
  canView: boolean;
};

const CATEGORY_FILTERS: { key: DentalImageCategoryKey; label: string }[] = [
  { key: "XRAY", label: "X-ray" },
  { key: "OPG", label: "OPG" },
  { key: "INTRAORAL", label: "Intraoral" },
  { key: "EXTRAORAL", label: "Extraoral" },
  { key: "OTHER", label: "Other" },
];

const CATEGORY_LABELS: Record<DentalImageCategoryKey, string> = {
  XRAY: "X-ray",
  OPG: "OPG",
  INTRAORAL: "Intraoral",
  EXTRAORAL: "Extraoral",
  OTHER: "Other",
};

/** The batch endpoint accepts at most 100 ids per call. */
const URL_BATCH_SIZE = 100;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function PatientImagesTab({ patientId, canView }: PatientImagesTabProps) {
  const [category, setCategory] = useState<DentalImageCategoryKey | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const [data, setData] = useState<DataState | null>(null);
  const [urls, setUrls] = useState<Record<string, string>>({});
  const [brokenIds, setBrokenIds] = useState<Set<string>>(new Set());
  const [urlError, setUrlError] = useState<string | null>(null);
  const [lightboxId, setLightboxId] = useState<string | null>(null);
  const urlTicket = useRef(0);

  const fetchKey = useMemo(
    () => JSON.stringify({ patientId, category, reloadToken }),
    [patientId, category, reloadToken],
  );

  /* -------- thumbnail URLs (batched, missing-only) -------- */

  const loadUrls = useCallback(
    async (ids: string[], replace = false) => {
      if (ids.length === 0) return;
      const ticket = ++urlTicket.current;
      try {
        const chunks: string[][] = [];
        for (let i = 0; i < ids.length; i += URL_BATCH_SIZE) {
          chunks.push(ids.slice(i, i + URL_BATCH_SIZE));
        }
        const results = await Promise.all(chunks.map((chunk) => requestImageUrls(chunk)));
        if (ticket !== urlTicket.current) return;
        // All setState happens after the await — never synchronously in an
        // effect body (react-hooks/set-state-in-effect).
        setUrlError(null);
        setUrls((previous) => {
          const next = replace ? {} : { ...previous };
          for (const item of results.flat()) next[item.fileId] = item.url;
          return next;
        });
        setBrokenIds((previous) => {
          if (previous.size === 0) return previous;
          const next = new Set(previous);
          for (const id of ids) next.delete(id);
          return next;
        });
      } catch {
        if (ticket !== urlTicket.current) return;
        setUrlError("Could not load image previews.");
      }
    },
    [],
  );

  /* -------- gallery metadata (+ thumbnails in the same async chain) -------- */

  useEffect(() => {
    const controller = new AbortController();
    fetchPatientGallery(patientId, category ?? undefined, controller.signal)
      .then((gallery) => {
        if (controller.signal.aborted) return;
        setData({ fetchKey, status: "ready", gallery });
        // Resolve thumbnails inside the promise callback (an async chain,
        // not the effect body). A category change or reload replaces the
        // whole URL map so stale previews never linger.
        const ids = gallery.groups.flatMap((group) => group.images.map((image) => image.id));
        return loadUrls(ids, true);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        if (error instanceof DOMException && error.name === "AbortError") return;
        setData({
          fetchKey,
          status: "error",
          message:
            error instanceof ApiClientError
              ? error.message
              : "Could not load the image gallery. Please try again.",
        });
      });
    return () => controller.abort();
  }, [fetchKey, patientId, category, loadUrls]);

  const current = data && data.fetchKey === fetchKey ? data : null;
  const reload = useCallback(() => setReloadToken((token) => token + 1), []);

  const imageIds = useMemo(() => {
    if (!current || current.status !== "ready") return [] as string[];
    return current.gallery.groups.flatMap((group) => group.images.map((image) => image.id));
  }, [current]);

  /* ---------------- render ---------------- */

  if (!canView) {
    return (
      <section className="rounded-2xl border border-line bg-card shadow-soft">
        <TabHeader count={null} />
        <div className="flex items-start gap-3 px-5 py-5 text-sm text-muted">
          <Lock aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          <p className="leading-relaxed">
            Patient images are restricted to administrators. Contact an ADMIN if
            you need them for this patient.
          </p>
        </div>
      </section>
    );
  }

  if (!current || current.status === "loading") {
    return (
      <section
        aria-busy="true"
        className="animate-pulse rounded-2xl border border-line bg-card p-5 shadow-soft"
      >
        <span className="sr-only">Loading image gallery…</span>
        <div className="h-5 w-40 rounded bg-line-soft" />
        <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
          {Array.from({ length: 4 }).map((_, index) => (
            <div key={index} className="aspect-square rounded-lg bg-line-soft" />
          ))}
        </div>
      </section>
    );
  }

  if (current.status === "error") {
    return (
      <section className="rounded-2xl border border-line bg-card shadow-soft">
        <TabHeader count={null} />
        <div
          role="alert"
          className="flex flex-col items-center gap-3 px-5 py-8 text-center"
        >
          <RefreshCw aria-hidden="true" className="size-7 text-muted" />
          <p className="text-sm text-muted">{current.message}</p>
          <Button variant="outline" size="sm" onClick={reload}>
            <RefreshCw aria-hidden="true" className="size-4" />
            Try again
          </Button>
        </div>
      </section>
    );
  }

  const { gallery } = current;
  const lightboxImage = lightboxId
    ? gallery.groups
        .flatMap((group) =>
          group.images.map((image) => ({ image, treatmentDate: group.treatmentDate })),
        )
        .find((entry) => entry.image.id === lightboxId) ?? null
    : null;

  return (
    <section className="rounded-2xl border border-line bg-card shadow-soft">
      <TabHeader count={gallery.total} />

      {/* Category chips */}
      <div className="flex flex-wrap gap-2 border-b border-line px-5 py-3">
        <button
          type="button"
          onClick={() => setCategory(null)}
          aria-pressed={category === null}
          className={cn(
            "rounded-full border px-3 py-1 text-xs font-semibold transition-colors",
            category === null
              ? "border-primary bg-primary text-white"
              : "border-line bg-white text-muted hover:text-ink",
          )}
        >
          All · {Object.values(gallery.counts).reduce((sum, count) => sum + count, 0)}
        </button>
        {CATEGORY_FILTERS.map((filter) => {
          const count = gallery.counts[filter.key];
          const active = category === filter.key;
          return (
            <button
              key={filter.key}
              type="button"
              onClick={() => setCategory(active ? null : filter.key)}
              aria-pressed={active}
              disabled={count === 0 && !active}
              className={cn(
                "rounded-full border px-3 py-1 text-xs font-semibold transition-colors",
                active
                  ? "border-primary bg-primary text-white"
                  : count === 0
                    ? "border-line bg-line-soft text-muted/60"
                    : "border-line bg-white text-muted hover:text-ink",
              )}
            >
              {filter.label} · {count}
            </button>
          );
        })}
      </div>

      <div className="px-5 py-4">
        {urlError ? (
          <div
            role="status"
            className="mb-4 flex items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-2.5 text-xs text-amber-700"
          >
            <span>{urlError}</span>
            <button
              type="button"
              className="font-semibold underline"
              onClick={() => void loadUrls(imageIds.filter((id) => brokenIds.has(id) || !urls[id]))}
            >
              Retry
            </button>
          </div>
        ) : null}

        {gallery.groups.length === 0 ? (
          <p className="py-6 text-center text-sm leading-relaxed text-muted">
            {category
              ? `No ${CATEGORY_LABELS[category].toLowerCase()} images on record for this patient.`
              : "No images yet — X-rays and clinical photos attached to a visit appear here, grouped by visit date."}
          </p>
        ) : (
          <div className="space-y-6">
            {gallery.groups.map((group) => (
              <div key={group.recordId}>
                <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-ink">{group.treatmentDate}</p>
                    <p className="truncate text-xs text-muted">{group.diagnosis}</p>
                  </div>
                  <Link
                    href={`/admin/dental-records/${group.recordId}`}
                    className="shrink-0 text-xs font-medium text-primary hover:underline"
                  >
                    Open visit
                  </Link>
                </div>

                <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
                  {group.images.map((image) => {
                    const url = urls[image.id];
                    const broken = !url || brokenIds.has(image.id);
                    return (
                      <li key={image.id}>
                        <button
                          type="button"
                          disabled={broken}
                          onClick={() => setLightboxId(image.id)}
                          aria-label={`View ${image.originalName}`}
                          className={cn(
                            "group relative block aspect-square w-full overflow-hidden rounded-lg border border-line bg-line-soft",
                            broken ? "cursor-default" : "hover:border-primary/50",
                          )}
                          title={`${image.originalName} · ${CATEGORY_LABELS[image.category]} · ${formatBytes(image.byteSize)}`}
                        >
                          {broken ? (
                            <span className="flex h-full w-full flex-col items-center justify-center gap-1 text-[11px] text-muted">
                              <RefreshCw aria-hidden="true" className="size-4" />
                              {url ? "Preview failed" : "No preview"}
                            </span>
                          ) : (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img
                              src={url}
                              alt={`${CATEGORY_LABELS[image.category]} — ${image.originalName}`}
                              loading="lazy"
                              className="h-full w-full object-cover"
                              onError={() =>
                                setBrokenIds((previous) => {
                                  const next = new Set(previous);
                                  next.add(image.id);
                                  return next;
                                })
                              }
                            />
                          )}
                          <span className="absolute left-1.5 top-1.5 rounded bg-ink/70 px-1.5 py-0.5 text-[10px] font-semibold text-white">
                            {CATEGORY_LABELS[image.category]}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}

            <div className="flex items-center justify-between gap-3 border-t border-line-soft pt-3">
              <p className="text-xs text-muted">
                Showing {imageIds.length} of {gallery.total} image
                {gallery.total === 1 ? "" : "s"} — previews expire after a few
                minutes; reload if a thumbnail goes blank.
              </p>
              <button
                type="button"
                className="text-xs font-medium text-primary hover:underline"
                onClick={() => void loadUrls(imageIds.filter((id) => brokenIds.has(id) || !urls[id]))}
              >
                Refresh previews
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Lightbox */}
      {lightboxImage && urls[lightboxImage.image.id] ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={lightboxImage.image.originalName}
          className="fixed inset-0 z-[80] flex items-center justify-center bg-ink/85 p-4"
          onClick={() => setLightboxId(null)}
        >
          <div
            className="flex max-h-full max-w-full flex-col items-center gap-3"
            onClick={(event) => event.stopPropagation()}
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={urls[lightboxImage.image.id]}
              alt={`${CATEGORY_LABELS[lightboxImage.image.category]} — ${lightboxImage.image.originalName}`}
              className="max-h-[78vh] max-w-[92vw] rounded-xl bg-white object-contain"
            />
            <div className="flex max-w-[92vw] items-center justify-between gap-4 rounded-xl bg-white/10 px-4 py-2 text-xs text-white">
              <span className="truncate">
                {lightboxImage.image.originalName} ·{" "}
                {CATEGORY_LABELS[lightboxImage.image.category]} ·{" "}
                {formatBytes(lightboxImage.image.byteSize)}
              </span>
              <span className="shrink-0 opacity-80">{lightboxImage.treatmentDate}</span>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setLightboxId(null)}
              className="bg-white/10 text-white hover:bg-white/20 hover:text-white"
            >
              Close
            </Button>
          </div>
        </div>
      ) : null}
    </section>
  );
}

function TabHeader({ count }: { count: number | null }) {
  return (
    <div className="flex items-center justify-between gap-3 border-b border-line px-5 py-4">
      <h2 className="flex items-center gap-2 text-sm font-semibold text-ink">
        <Images aria-hidden="true" className="size-4 text-primary" />
        Images
        <span className="font-normal text-muted">· Private · grouped by visit</span>
      </h2>
      {count !== null && count > 0 ? (
        <span className="rounded-full bg-mint px-3 py-1 text-xs font-semibold text-primary tabular-nums">
          {count}
        </span>
      ) : null}
    </div>
  );
}
