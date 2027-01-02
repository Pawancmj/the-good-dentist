"use client";

/**
 * Laboratories tab — the laboratory registry manager (Module 1).
 *
 * The list itself arrives from the parent (ONE fetch key shared with the
 * dashboard, so counts refresh together); this tab owns the mutations:
 * add / rename / activate / deactivate / delete. Every failure is shown
 * as UI state — duplicate names land inline under the name field, the
 * delete guard's CONFLICT ("Deactivate it instead.") renders verbatim in
 * the confirm dialog — never a raw exception. ADMIN only: the API
 * re-checks with requireRole().
 */

import { FlaskConical, LoaderCircle, Pencil, Plus, RefreshCw, Trash2, X } from "lucide-react";
import { useState, type FormEvent } from "react";

import { Button } from "@/components/ui/button";
import { FieldError, FieldLabel, Input } from "@/components/ui/field";
import {
  ApiClientError,
  createLaboratory,
  deleteLaboratory,
  updateLaboratory,
  type AdminLaboratory,
} from "@/lib/client/admin";
import { cn } from "@/lib/utils";

type LabLaboratoriesTabProps = {
  /** Server-derived role flag; the API re-checks every request. */
  canManage: boolean;
  /** Ready laboratory list from the parent; null while loading/failed. */
  laboratories: AdminLaboratory[] | null;
  /** Registry load failure message, if any (the parent renders the strip). */
  laboratoriesError: string | null;
  onSaved: (message: string) => void;
};

type DialogState =
  | null
  | { kind: "add" }
  | { kind: "edit"; lab: AdminLaboratory }
  | { kind: "delete"; lab: AdminLaboratory };

export function LabLaboratoriesTab({
  canManage,
  laboratories,
  laboratoriesError,
  onSaved,
}: LabLaboratoriesTabProps) {
  const [dialog, setDialog] = useState<DialogState>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  async function toggleActive(lab: AdminLaboratory) {
    if (busyId) return;
    setBusyId(lab.id);
    setActionError(null);
    try {
      await updateLaboratory(lab.id, { active: !lab.active });
      setBusyId(null);
      onSaved(lab.active ? `"${lab.name}" deactivated.` : `"${lab.name}" activated.`);
    } catch (error) {
      setActionError(
        error instanceof ApiClientError
          ? error.message
          : "Could not update the laboratory. Please try again.",
      );
      setBusyId(null);
    }
  }

  const loading = laboratories === null && !laboratoriesError;
  const labs = laboratories ?? [];

  return (
    <section className="flex flex-col rounded-2xl border border-line bg-card shadow-soft">
      <div className="flex items-center justify-between gap-3 border-b border-line px-5 py-4">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-ink">
          Laboratory registry
          <span className="font-normal text-muted">· active first, then alphabetical</span>
          {laboratories ? (
            <span className="rounded-full bg-mint px-2.5 py-0.5 text-xs font-semibold text-primary tabular-nums">
              {labs.length}
            </span>
          ) : null}
        </h2>
        {canManage ? (
          <Button size="sm" onClick={() => setDialog({ kind: "add" })} disabled={loading}>
            <Plus aria-hidden="true" className="size-4" />
            Add laboratory
          </Button>
        ) : null}
      </div>

      {actionError ? (
        <div
          role="alert"
          className="mx-5 mt-4 flex items-center justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
        >
          <span>{actionError}</span>
          <button
            type="button"
            onClick={() => setActionError(null)}
            aria-label="Dismiss error"
            className="text-xs font-medium underline"
          >
            Dismiss
          </button>
        </div>
      ) : null}

      <div className="px-5 py-4">
        {loading ? (
          <LabsSkeleton />
        ) : laboratoriesError ? (
          <div role="alert" className="flex flex-col items-center gap-3 py-8 text-center">
            <RefreshCw aria-hidden="true" className="size-7 text-muted" />
            <p className="max-w-md text-sm leading-relaxed text-muted">
              {laboratoriesError}
            </p>
          </div>
        ) : labs.length === 0 ? (
          <p className="py-6 text-center text-sm leading-relaxed text-muted">
            No laboratories registered yet — add the first lab to start linking samples.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[44rem] text-left text-sm">
              <thead>
                <tr className="border-b border-line text-xs uppercase tracking-wide text-muted">
                  <th scope="col" className="px-5 py-3 font-semibold">Laboratory</th>
                  <th scope="col" className="px-5 py-3 font-semibold">Contact</th>
                  <th scope="col" className="px-5 py-3 text-right font-semibold">Samples</th>
                  <th scope="col" className="px-5 py-3 font-semibold">Status</th>
                  <th scope="col" className="px-5 py-3 text-right font-semibold">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line-soft">
                {labs.map((lab) => (
                  <tr key={lab.id} className="transition-colors hover:bg-mint/50">
                    <td className="px-5 py-3.5 font-medium text-ink">{lab.name}</td>
                    <td className="px-5 py-3.5 text-ink/80">{lab.contact ?? "—"}</td>
                    <td className="whitespace-nowrap px-5 py-3.5 text-right text-ink/80 tabular-nums">
                      {lab.sampleCount}
                    </td>
                    <td className="whitespace-nowrap px-5 py-3.5">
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
                    </td>
                    <td className="whitespace-nowrap px-5 py-3.5 text-right">
                      {canManage ? (
                        <div className="flex items-center justify-end gap-1.5">
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => setDialog({ kind: "edit", lab })}
                            aria-label={`Edit ${lab.name}`}
                          >
                            <Pencil aria-hidden="true" className="size-3.5" />
                            Edit
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={busyId === lab.id}
                            aria-busy={busyId === lab.id}
                            onClick={() => void toggleActive(lab)}
                          >
                            {busyId === lab.id ? (
                              <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" />
                            ) : null}
                            {lab.active ? "Deactivate" : "Activate"}
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="text-red-600 hover:text-red-700"
                            onClick={() => setDialog({ kind: "delete", lab })}
                            aria-label={`Delete ${lab.name}`}
                          >
                            <Trash2 aria-hidden="true" className="size-3.5" />
                            Delete
                          </Button>
                        </div>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {dialog?.kind === "add" ? (
        <LabFormDialog
          onClose={() => setDialog(null)}
          onSaved={onSaved}
        />
      ) : null}
      {dialog?.kind === "edit" ? (
        <LabFormDialog
          initial={dialog.lab}
          onClose={() => setDialog(null)}
          onSaved={onSaved}
        />
      ) : null}
      {dialog?.kind === "delete" ? (
        <DeleteLabDialog
          lab={dialog.lab}
          onClose={() => setDialog(null)}
          onSaved={onSaved}
        />
      ) : null}
    </section>
  );
}

/* ------------------------------------------------------------------ *
 * Dialogs
 * ------------------------------------------------------------------ */

/** Add / rename dialog — duplicate-name 409s land inline under the name. */
function LabFormDialog({
  initial,
  onClose,
  onSaved,
}: {
  initial?: AdminLaboratory;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const isEdit = Boolean(initial);
  const [name, setName] = useState(initial?.name ?? "");
  const [contact, setContact] = useState(initial?.contact ?? "");
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const trimmedName = name.trim();
    if (!trimmedName) return;
    setBusy(true);
    setFormError(null);
    setFields({});
    try {
      if (initial) {
        const patch: { name?: string; contact?: string | null } = {};
        if (trimmedName !== initial.name) patch.name = trimmedName;
        const nextContact = contact.trim();
        if (nextContact !== (initial.contact ?? "")) patch.contact = nextContact || null;
        if (Object.keys(patch).length === 0) {
          setBusy(false);
          setFormError("Nothing changed — edit a field before saving.");
          return;
        }
        await updateLaboratory(initial.id, patch);
        onSaved(`"${trimmedName}" updated.`);
      } else {
        await createLaboratory({
          name: trimmedName,
          ...(contact.trim() ? { contact: contact.trim() } : {}),
        });
        onSaved(`"${trimmedName}" added to the registry.`);
      }
      onClose();
    } catch (error) {
      if (error instanceof ApiClientError) {
        setFormError(error.fields ? null : error.message);
        setFields(error.fields ?? {});
      } else {
        setFormError("Could not save the laboratory. Please try again.");
      }
      setBusy(false);
    }
  }

  const canSubmit = name.trim().length > 0;

  return (
    <div
      className="fixed inset-0 z-[70] flex items-end justify-center bg-ink/50 backdrop-blur-sm sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label={isEdit ? "Edit laboratory" : "Add laboratory"}
      onClick={onClose}
    >
      <div
        className="flex max-h-[92vh] w-full max-w-md flex-col overflow-hidden rounded-t-2xl bg-white shadow-lift sm:rounded-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3 border-b border-line px-5 py-4">
          <div>
            <h2 className="flex items-center gap-2 text-base font-semibold text-ink">
              <FlaskConical aria-hidden="true" className="size-5 text-primary" />
              {isEdit ? "Edit laboratory" : "Add laboratory"}
            </h2>
            <p className="mt-0.5 text-sm text-muted">
              {isEdit ? "Rename the lab or update its contact details." : "Register an external laboratory."}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close dialog"
            className="flex size-9 items-center justify-center rounded-xl border border-line text-ink transition-colors hover:bg-line-soft"
          >
            <X aria-hidden="true" className="size-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="flex-1 overflow-y-auto px-5 py-4">
          <div className="space-y-4">
            <div>
              <FieldLabel htmlFor="lab-registry-name" required>
                Laboratory name
              </FieldLabel>
              <Input
                id="lab-registry-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="e.g. Shivprasad Lab"
                maxLength={200}
                autoComplete="off"
              />
              {fields.name ? <FieldError id="lab-registry-name-error">{fields.name}</FieldError> : null}
            </div>

            <div>
              <FieldLabel htmlFor="lab-registry-contact">Contact</FieldLabel>
              <Input
                id="lab-registry-contact"
                value={contact}
                onChange={(event) => setContact(event.target.value)}
                placeholder="Phone and/or email"
                maxLength={200}
                autoComplete="off"
              />
              {fields.contact ? (
                <FieldError id="lab-registry-contact-error">{fields.contact}</FieldError>
              ) : null}
            </div>
          </div>

          {formError ? (
            <p
              role="alert"
              className="mt-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
            >
              {formError}
            </p>
          ) : null}

          <div className="mt-4 flex items-center justify-end gap-2 border-t border-line-soft pt-3">
            <Button type="button" variant="ghost" size="sm" onClick={onClose} disabled={busy}>
              Cancel
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={busy || !canSubmit}
              aria-busy={busy}
            >
              {busy ? (
                <LoaderCircle aria-hidden="true" className="size-4 animate-spin" />
              ) : (
                <FlaskConical aria-hidden="true" className="size-4" />
              )}
              {isEdit ? "Save changes" : "Add laboratory"}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}

/** Delete confirmation — the server's CONFLICT renders verbatim inline. */
function DeleteLabDialog({
  lab,
  onClose,
  onSaved,
}: {
  lab: AdminLaboratory;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleDelete() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await deleteLaboratory(lab.id);
      onSaved(`"${lab.name}" deleted.`);
      onClose();
    } catch (caught) {
      setError(
        caught instanceof ApiClientError
          ? caught.message
          : "Could not delete the laboratory. Please try again.",
      );
      setBusy(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-[70] flex items-end justify-center bg-ink/50 backdrop-blur-sm sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label={`Delete ${lab.name}`}
      onClick={onClose}
    >
      <div
        className="flex max-h-[92vh] w-full max-w-md flex-col overflow-hidden rounded-t-2xl bg-white shadow-lift sm:rounded-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3 border-b border-line px-5 py-4">
          <h2 className="text-base font-semibold text-ink">Delete laboratory</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close dialog"
            className="flex size-9 items-center justify-center rounded-xl border border-line text-ink transition-colors hover:bg-line-soft"
          >
            <X aria-hidden="true" className="size-4" />
          </button>
        </div>

        <div className="space-y-3 px-5 py-4">
          <p className="text-sm leading-relaxed text-ink">
            Delete <span className="font-semibold">{lab.name}</span> from the registry?
          </p>
          <p className="text-sm leading-relaxed text-muted">
            Only labs with no samples and no payments can be deleted. History is never
            removed — for everything else, deactivate the lab instead.
          </p>
          {error ? (
            <p
              role="alert"
              className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
            >
              {error}
            </p>
          ) : null}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-line px-5 py-4">
          <Button type="button" variant="ghost" size="sm" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={busy}
            aria-busy={busy}
            onClick={() => void handleDelete()}
            className="bg-red-600 text-white shadow-soft hover:bg-red-700"
          >
            {busy ? (
              <LoaderCircle aria-hidden="true" className="size-4 animate-spin" />
            ) : (
              <Trash2 aria-hidden="true" className="size-4" />
            )}
            Delete laboratory
          </Button>
        </div>
      </div>
    </div>
  );
}

/** Loading placeholder for the registry list. */
function LabsSkeleton() {
  return (
    <div aria-busy="true" aria-live="polite" className="space-y-3">
      <span className="sr-only">Loading laboratories…</span>
      {Array.from({ length: 4 }, (_, i) => (
        <div key={i} className="flex items-center gap-4">
          <div className="h-4 w-44 rounded bg-line-soft" />
          <div className="h-4 w-36 rounded bg-line-soft" />
          <div className="ml-auto h-6 w-24 rounded-full bg-line-soft" />
        </div>
      ))}
    </div>
  );
}
