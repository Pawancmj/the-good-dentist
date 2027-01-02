"use client";

/**
 * Laboratory management (Module 1) — the /admin/laboratory landing view.
 *
 * Layout: header with the "Register sample" action, five dashboard cards
 * fed by GET /api/admin/lab/dashboard, a per-lab breakdown table, then
 * three tabs — Samples (registry), Laboratories (registry manager) and
 * Expenses (payment ledger) — each its own child component.
 *
 * Data flow: TWO fetch keys (dashboard + laboratory registry), both
 * derived from ONE reload token. Any successful mutation anywhere bumps
 * the token, so aggregates, the registry and every mounted tab refetch
 * together; a stale response can never render for a newer query.
 * ADMIN only — every API re-checks with requireRole() regardless of
 * what the UI shows.
 */

import { FlaskConical, Plus, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { LabExpensesTab } from "@/components/admin/laboratory/LabExpensesTab";
import { LabLaboratoriesTab } from "@/components/admin/laboratory/LabLaboratoriesTab";
import { LabSampleForm } from "@/components/admin/laboratory/LabSampleForm";
import { LabSamplesTab } from "@/components/admin/laboratory/LabSamplesTab";
import { Button } from "@/components/ui/button";
import {
  ApiClientError,
  fetchLabDashboard,
  fetchLaboratories,
  type AdminLabDashboard,
  type AdminLaboratory,
} from "@/lib/client/admin";
import { cn } from "@/lib/utils";

const TABS = [
  { key: "samples", label: "Samples" },
  { key: "labs", label: "Laboratories" },
  { key: "expenses", label: "Expenses" },
] as const;

type TabKey = (typeof TABS)[number]["key"];

type DashboardState =
  | { fetchKey: string; status: "loading" }
  | { fetchKey: string; status: "error"; message: string }
  | { fetchKey: string; status: "ready"; dashboard: AdminLabDashboard };

type LaboratoriesState =
  | { fetchKey: string; status: "loading" }
  | { fetchKey: string; status: "error"; message: string }
  | { fetchKey: string; status: "ready"; laboratories: AdminLaboratory[] };

type LaboratoryViewProps = {
  /** Verified server-side session role; the API re-checks everything. */
  role: "ADMIN" | "STAFF";
};

/** Integer paise → `₹1,234.56` (Indian digit grouping). */
function formatPaise(paise: number): string {
  return `₹${(paise / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
}

export function LaboratoryView({ role }: LaboratoryViewProps) {
  const canManage = role === "ADMIN";

  const [reloadToken, setReloadToken] = useState(0);
  const [tab, setTab] = useState<TabKey>("samples");
  const [dashboard, setDashboard] = useState<DashboardState | null>(null);
  const [laboratories, setLaboratories] = useState<LaboratoriesState | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);

  const fetchKey = useMemo(() => JSON.stringify({ reloadToken }), [reloadToken]);

  /* ---------------- dashboard aggregates ---------------- */

  useEffect(() => {
    const controller = new AbortController();
    fetchLabDashboard(controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        setDashboard({ fetchKey, status: "ready", dashboard: result });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        if (error instanceof DOMException && error.name === "AbortError") return;
        setDashboard({
          fetchKey,
          status: "error",
          message:
            error instanceof ApiClientError
              ? error.message
              : "Could not load the laboratory dashboard. Please try again.",
        });
      });
    return () => controller.abort();
  }, [fetchKey]);

  /* ---------------- laboratory registry (filters + dialogs) ---------------- */

  useEffect(() => {
    const controller = new AbortController();
    fetchLaboratories(controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        setLaboratories({ fetchKey, status: "ready", laboratories: result });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        if (error instanceof DOMException && error.name === "AbortError") return;
        setLaboratories({
          fetchKey,
          status: "error",
          message:
            error instanceof ApiClientError
              ? error.message
              : "Could not load the laboratory registry. Please try again.",
        });
      });
    return () => controller.abort();
  }, [fetchKey]);

  const currentDashboard =
    dashboard && dashboard.fetchKey === fetchKey ? dashboard : null;
  const dashboardLoading = !currentDashboard || currentDashboard.status === "loading";

  const currentLaboratories =
    laboratories && laboratories.fetchKey === fetchKey ? laboratories : null;
  const laboratoriesError =
    currentLaboratories?.status === "error" ? currentLaboratories.message : null;
  const laboratoryList =
    currentLaboratories?.status === "ready" ? currentLaboratories.laboratories : null;

  /* ---------------- handlers ---------------- */

  const reload = useCallback(() => setReloadToken((token) => token + 1), []);
  const handleSaved = useCallback((message: string) => {
    setNotice(message);
    setReloadToken((token) => token + 1);
  }, []);

  /* ---------------- render ---------------- */

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-semibold text-ink">
            <FlaskConical aria-hidden="true" className="size-5 text-primary" />
            Laboratory
          </h1>
          <p className="mt-0.5 text-sm text-muted">
            Sample registry, per-lab breakdowns and the clinic&apos;s expense ledger toward
            external laboratories.
          </p>
        </div>
        {canManage ? (
          <Button
            onClick={() => setCreateOpen(true)}
            size="sm"
            disabled={laboratoryList === null}
            title={laboratoryList === null ? "Loading laboratory registry…" : undefined}
          >
            <Plus aria-hidden="true" className="size-4" />
            Register sample
          </Button>
        ) : null}
      </div>

      {/* Success notice */}
      {notice ? (
        <div
          role="status"
          className="flex items-center justify-between gap-3 rounded-xl border border-primary/25 bg-mint px-4 py-3 text-sm text-ink"
        >
          <span>{notice}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            aria-label="Dismiss notification"
            className="text-xs font-medium text-primary hover:underline"
          >
            Dismiss
          </button>
        </div>
      ) : null}

      {/* Laboratory registry load failure (filters/dialogs depend on it) */}
      {laboratoriesError ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
        >
          <span>Could not load the laboratory registry — {laboratoriesError}</span>
          <Button variant="outline" size="sm" onClick={reload}>
            <RefreshCw aria-hidden="true" className="size-4" />
            Try again
          </Button>
        </div>
      ) : null}

      {/* Dashboard cards */}
      {dashboardLoading ? (
        <DashboardSkeleton />
      ) : currentDashboard.status === "error" ? (
        <div
          role="alert"
          className="mx-auto flex max-w-md flex-col items-center gap-3 rounded-2xl border border-line bg-card px-6 py-10 text-center shadow-soft"
        >
          <RefreshCw aria-hidden="true" className="size-9 text-muted" />
          <p className="text-sm font-medium text-ink">Could not load the dashboard</p>
          <p className="text-sm leading-relaxed text-muted">{currentDashboard.message}</p>
          <Button onClick={reload} variant="outline" size="sm" className="mt-1">
            <RefreshCw aria-hidden="true" className="size-4" />
            Try again
          </Button>
        </div>
      ) : (
        <DashboardCards dashboard={currentDashboard.dashboard} />
      )}

      {/* Per-lab breakdown */}
      {!dashboardLoading && currentDashboard.status === "ready" ? (
        <LabBreakdown dashboard={currentDashboard.dashboard} />
      ) : null}

      {/* Tabs */}
      <div
        role="tablist"
        aria-label="Laboratory sections"
        className="flex gap-1 overflow-x-auto rounded-xl border border-line bg-white p-1 shadow-soft"
      >
        {TABS.map((entry) => {
          const active = tab === entry.key;
          return (
            <button
              key={entry.key}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setTab(entry.key)}
              className={cn(
                "shrink-0 rounded-lg px-3.5 py-2 text-sm font-medium transition-colors",
                active ? "bg-primary text-white shadow-soft" : "text-muted hover:text-ink",
              )}
            >
              {entry.label}
            </button>
          );
        })}
      </div>

      <div role="tabpanel" aria-label={TABS.find((entry) => entry.key === tab)?.label}>
        {tab === "samples" ? (
          <LabSamplesTab
            canManage={canManage}
            reloadToken={reloadToken}
            laboratories={laboratoryList}
            laboratoriesError={laboratoriesError}
            onSaved={handleSaved}
          />
        ) : null}
        {tab === "labs" ? (
          <LabLaboratoriesTab
            canManage={canManage}
            laboratories={laboratoryList}
            laboratoriesError={laboratoriesError}
            onSaved={handleSaved}
          />
        ) : null}
        {tab === "expenses" ? (
          <LabExpensesTab
            canManage={canManage}
            reloadToken={reloadToken}
            laboratories={laboratoryList}
            laboratoriesError={laboratoriesError}
            onSaved={handleSaved}
          />
        ) : null}
      </div>

      {/* Register sample (create) */}
      {createOpen && laboratoryList ? (
        <LabSampleForm
          laboratories={laboratoryList}
          onClose={() => setCreateOpen(false)}
          onSaved={handleSaved}
        />
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Dashboard cards + per-lab breakdown
 * ------------------------------------------------------------------ */

function DashboardCards({ dashboard }: { dashboard: AdminLabDashboard }) {
  const cards = [
    { label: "Total samples", value: String(dashboard.totalSamples) },
    { label: "Pending", value: String(dashboard.pendingSamples) },
    { label: "Received", value: String(dashboard.receivedSamples) },
    { label: "Total expenses", value: formatPaise(dashboard.totalExpensesPaise) },
    { label: "Unpaid to labs", value: formatPaise(dashboard.unpaidToLabsPaise) },
  ];

  return (
    <section aria-label="Laboratory dashboard" className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
      {cards.map((card) => (
        <div key={card.label} className="rounded-2xl border border-line bg-card p-4 shadow-soft">
          <p className="text-xs text-muted">{card.label}</p>
          <p className="mt-1 text-xl font-bold text-ink tabular-nums">{card.value}</p>
        </div>
      ))}
    </section>
  );
}

function LabBreakdown({ dashboard }: { dashboard: AdminLabDashboard }) {
  if (dashboard.labs.length === 0) {
    return (
      <section className="rounded-2xl border border-line bg-card px-6 py-8 text-center shadow-soft">
        <p className="text-sm leading-relaxed text-muted">
          No laboratory activity yet — the per-lab breakdown appears once samples are
          registered.
        </p>
      </section>
    );
  }

  return (
    <section className="flex flex-col rounded-2xl border border-line bg-card shadow-soft">
      <div className="border-b border-line px-5 py-3.5">
        <h2 className="text-sm font-semibold text-ink">Per-lab breakdown</h2>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[44rem] text-left text-sm">
          <thead>
            <tr className="border-b border-line text-xs uppercase tracking-wide text-muted">
              <th scope="col" className="px-5 py-3 font-semibold">Lab</th>
              <th scope="col" className="px-5 py-3 font-semibold">Active?</th>
              <th scope="col" className="px-5 py-3 text-right font-semibold">Total</th>
              <th scope="col" className="px-5 py-3 text-right font-semibold">Pending</th>
              <th scope="col" className="px-5 py-3 text-right font-semibold">Received</th>
              <th scope="col" className="px-5 py-3 text-right font-semibold">Sample cost</th>
              <th scope="col" className="px-5 py-3 text-right font-semibold">Expenses</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line-soft">
            {dashboard.labs.map((lab) => (
              <tr key={lab.labId ?? `legacy-${lab.labName}`} className="transition-colors hover:bg-mint/50">
                <td className="whitespace-nowrap px-5 py-3.5 font-medium text-ink">
                  {lab.labName}
                  {lab.labId === null ? (
                    <span className="ml-2 text-[11px] font-normal text-muted">unlinked</span>
                  ) : null}
                </td>
                <td className="px-5 py-3.5">
                  {lab.active === null ? (
                    <span className="text-muted">—</span>
                  ) : (
                    <span
                      className={cn(
                        "rounded-full border px-2.5 py-0.5 text-[11px] font-semibold",
                        lab.active
                          ? "border-primary/25 bg-mint text-primary-deep"
                          : "border-line bg-line-soft text-muted",
                      )}
                    >
                      {lab.active ? "Active" : "Inactive"}
                    </span>
                  )}
                </td>
                <td className="whitespace-nowrap px-5 py-3.5 text-right font-medium text-ink tabular-nums">
                  {lab.total}
                </td>
                <td className="whitespace-nowrap px-5 py-3.5 text-right text-ink/80 tabular-nums">
                  {lab.pending}
                </td>
                <td className="whitespace-nowrap px-5 py-3.5 text-right text-ink/80 tabular-nums">
                  {lab.received}
                </td>
                <td className="whitespace-nowrap px-5 py-3.5 text-right text-ink/80 tabular-nums">
                  {formatPaise(lab.sampleCostPaise)}
                </td>
                <td className="whitespace-nowrap px-5 py-3.5 text-right text-ink/80 tabular-nums">
                  {formatPaise(lab.expensesPaise)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/** Loading placeholder for the five dashboard cards. */
function DashboardSkeleton() {
  return (
    <section
      aria-busy="true"
      aria-live="polite"
      className="grid animate-pulse gap-4 sm:grid-cols-2 lg:grid-cols-5"
    >
      <span className="sr-only">Loading laboratory dashboard…</span>
      {Array.from({ length: 5 }, (_, i) => (
        <div key={i} className="rounded-2xl border border-line bg-card p-4 shadow-soft">
          <div className="h-3 w-20 rounded bg-line-soft" />
          <div className="mt-2.5 h-6 w-24 rounded bg-line-soft" />
        </div>
      ))}
    </section>
  );
}
