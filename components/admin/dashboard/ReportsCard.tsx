"use client";

/**
 * Clinic report card (Phase D) — date-range billing + lab aggregates
 * from GET /api/admin/reports (ADMIN-only; the API re-checks).
 *
 *  - The range is two clinic-local calendar dates; the first load uses
 *    the server's default window (last 30 days through today) resolved
 *    IN the report payload, so the inputs and the figures always agree.
 *  - Money comes as integer paise and is formatted once here — never
 *    parsed back from a string.
 *  - Explicit loading / error / ready states; "Run report" snapshots the
 *    draft range into the fetch key so stale responses can't render.
 */

import {
  CircleAlert,
  FlaskConical,
  IndianRupee,
  RefreshCw,
  Wallet,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { StatCard } from "@/components/admin/dashboard/StatCard";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/field";
import {
  ApiClientError,
  fetchClinicReport,
  type ClinicReport,
} from "@/lib/client/admin";

type LoadState =
  | { fetchKey: string; status: "loading" }
  | { fetchKey: string; status: "error"; message: string }
  | { fetchKey: string; status: "ready"; report: ClinicReport };

/** Draft range submitted by the user; the fetch always uses a snapshot. */
type Range = { from: string; to: string };

function dateKeyOf(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function shiftDays(dateKey: string, days: number): string {
  const date = new Date(`${dateKey}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function formatPaise(paise: number): string {
  return `₹${(paise / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
}

export function ReportsCard() {
  const today = useMemo(() => dateKeyOf(new Date()), []);
  const [draft, setDraft] = useState<Range>({ from: shiftDays(today, -30), to: today });
  const [applied, setApplied] = useState<Range>({ from: draft.from, to: draft.to });
  const [reloadToken, setReloadToken] = useState(0);
  const [state, setState] = useState<LoadState | null>(null);

  const fetchKey = useMemo(
    () => JSON.stringify({ applied, reloadToken }),
    [applied, reloadToken],
  );

  useEffect(() => {
    const controller = new AbortController();
    fetchClinicReport(applied.from, applied.to, controller.signal)
      .then((report) => {
        if (controller.signal.aborted) return;
        setState({ fetchKey, status: "ready", report });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        if (error instanceof DOMException && error.name === "AbortError") return;
        setState({
          fetchKey,
          status: "error",
          message:
            error instanceof ApiClientError
              ? error.message
              : "Could not load the clinic report.",
        });
      });
    return () => controller.abort();
  }, [fetchKey, applied]);

  const current = state && state.fetchKey === fetchKey ? state : null;

  const run = useCallback(() => {
    if (draft.from > draft.to) return; // the button is disabled anyway
    setApplied({ ...draft });
  }, [draft]);

  const invalidRange = draft.from > draft.to;
  const rangeDirty = draft.from !== applied.from || draft.to !== applied.to;

  return (
    <section className="rounded-2xl border border-line bg-card p-5 shadow-soft">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-sm font-semibold text-ink">
            <IndianRupee aria-hidden="true" className="size-4 text-primary" />
            Clinic report
            <span className="font-normal text-muted">· billing &amp; lab</span>
          </h2>
          <p className="mt-0.5 text-xs text-muted">
            Invoiced vs received over a date range (clinic-local dates).
          </p>
        </div>

        <div className="flex flex-wrap items-end gap-2">
          <div>
            <label htmlFor="report-from" className="block text-[11px] font-medium text-muted">
              From
            </label>
            <Input
              id="report-from"
              type="date"
              value={draft.from}
              max={draft.to}
              onChange={(event) => setDraft((previous) => ({ ...previous, from: event.target.value }))}
              className="h-9 w-36 py-1 text-xs"
            />
          </div>
          <div>
            <label htmlFor="report-to" className="block text-[11px] font-medium text-muted">
              To
            </label>
            <Input
              id="report-to"
              type="date"
              value={draft.to}
              min={draft.from}
              onChange={(event) => setDraft((previous) => ({ ...previous, to: event.target.value }))}
              className="h-9 w-36 py-1 text-xs"
            />
          </div>
          <Button
            size="sm"
            variant={rangeDirty ? "primary" : "outline"}
            disabled={invalidRange || (!rangeDirty && current?.status === "loading")}
            onClick={run}
          >
            {rangeDirty ? "Run report" : "Refresh"}
          </Button>
        </div>
      </div>

      {invalidRange ? (
        <p role="alert" className="mt-3 text-xs font-medium text-red-600">
          The from date must be on or before the to date.
        </p>
      ) : null}

      <div className="mt-4">
        {!current || current.status === "loading" ? (
          <div
            aria-busy="true"
            className="grid animate-pulse gap-4 sm:grid-cols-2 xl:grid-cols-4"
          >
            <span className="sr-only">Loading clinic report…</span>
            {Array.from({ length: 4 }).map((_, index) => (
              <div key={index} className="h-28 rounded-2xl bg-line-soft" />
            ))}
          </div>
        ) : current.status === "error" ? (
          <div
            role="alert"
            className="flex flex-col items-center gap-3 rounded-2xl border border-line bg-white px-5 py-8 text-center"
          >
            <CircleAlert aria-hidden="true" className="size-7 text-muted" />
            <p className="text-sm text-muted">{current.message}</p>
            <Button variant="outline" size="sm" onClick={() => setReloadToken((t) => t + 1)}>
              <RefreshCw aria-hidden="true" className="size-4" />
              Try again
            </Button>
          </div>
        ) : (
          (() => {
            const { report } = current;
            return (
              <div className="space-y-4">
                <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
                  <StatCard
                    label="Invoiced"
                    value={formatPaise(report.billing.invoicedPaise)}
                    hint={`${report.billing.invoiceCount} invoice${
                      report.billing.invoiceCount === 1 ? "" : "s"
                    }${report.billing.voidCount ? ` · ${report.billing.voidCount} void` : ""} · ${report.from} → ${report.to}`}
                    icon={IndianRupee}
                    tone="primary"
                  />
                  <StatCard
                    label="Received"
                    value={formatPaise(report.billing.receivedPaise)}
                    hint={`${report.billing.paymentCount} payment${
                      report.billing.paymentCount === 1 ? "" : "s"
                    } in range`}
                    icon={Wallet}
                  />
                  <StatCard
                    label="Outstanding"
                    value={formatPaise(report.billing.outstandingPaise)}
                    hint="Balance on invoices issued in range"
                    icon={CircleAlert}
                    tone={report.billing.outstandingPaise > 0 ? "warning" : "muted"}
                  />
                  <StatCard
                    label="Lab spend"
                    value={formatPaise(report.lab.spendPaise)}
                    hint={`${report.lab.orderCount} order${
                      report.lab.orderCount === 1 ? "" : "s"
                    } · ${report.lab.openCount} open · ${report.lab.completedCount} completed`}
                    icon={FlaskConical}
                  />
                </div>
                <p className="text-right text-[11px] text-muted">
                  Range {report.from} → {report.to} · clinic time ({report.timezone}) ·
                  read-only aggregate
                </p>
              </div>
            );
          })()
        )}
      </div>
    </section>
  );
}
