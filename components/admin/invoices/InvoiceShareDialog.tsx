"use client";

/**
 * WhatsApp share (Module 5) — mints a signed, expiring invoice link
 * server-side (consent enforced THERE, fail-closed) and hands back a
 * wa.me click-to-chat URL with the message pre-filled.
 *
 * Honesty rules baked into the copy: opening WhatsApp is NOT delivery —
 * the message sends only when the staff member presses send. No token
 * or secret ever appears beyond the share URL itself, and the response
 * says when the link expires.
 */

import { Check, Copy, ExternalLink, LoaderCircle, MessageCircle, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  ApiClientError,
  shareInvoiceLink,
  type InvoiceShareResult,
} from "@/lib/client/admin";

type InvoiceShareDialogProps = {
  invoiceId: string;
  invoiceNumber: string;
  onClose: () => void;
};

type ShareState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; result: InvoiceShareResult };

export function InvoiceShareDialog({
  invoiceId,
  invoiceNumber,
  onClose,
}: InvoiceShareDialogProps) {
  const [state, setState] = useState<ShareState>({ status: "loading" });
  const [copied, setCopied] = useState(false);
  const startedRef = useRef(false);

  const mint = useCallback(() => {
    setState({ status: "loading" });
    shareInvoiceLink(invoiceId)
      .then((result) => setState({ status: "ready", result }))
      .catch((error: unknown) =>
        setState({
          status: "error",
          message:
            error instanceof ApiClientError
              ? error.message
              : "Could not create the invoice link. Please try again.",
        }),
      );
  }, [invoiceId]);

  useEffect(() => {
    // Mint exactly once per open (React strict-mode safe).
    if (startedRef.current) return;
    startedRef.current = true;
    mint();
  }, [mint]);

  async function handleCopy(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard permission denied — the link stays visible and selectable.
    }
  }

  return (
    <div
      className="fixed inset-0 z-[70] flex items-end justify-center bg-ink/50 backdrop-blur-sm sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label={`Share invoice ${invoiceNumber} on WhatsApp`}
      onClick={onClose}
    >
      <div
        className="flex max-h-[92vh] w-full max-w-lg flex-col overflow-hidden rounded-t-2xl bg-white shadow-lift sm:rounded-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3 border-b border-line px-5 py-4">
          <div className="min-w-0">
            <h2 className="flex items-center gap-2 text-base font-semibold text-ink">
              <MessageCircle aria-hidden="true" className="size-5 text-primary" />
              Share on WhatsApp
              <span className="font-mono text-sm text-muted">{invoiceNumber}</span>
            </h2>
            <p className="mt-0.5 text-sm text-muted">
              Secure link · pre-filled message · consent checked on the server
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close share dialog"
            className="flex size-9 items-center justify-center rounded-xl border border-line text-ink transition-colors hover:bg-line-soft"
          >
            <X aria-hidden="true" className="size-4" />
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {state.status === "loading" ? (
            <div className="flex items-center justify-center gap-2 py-8 text-sm text-muted">
              <LoaderCircle aria-hidden="true" className="size-4 animate-spin" />
              Creating a secure link…
            </div>
          ) : null}

          {state.status === "error" ? (
            <div role="alert" className="space-y-3">
              <p className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm leading-relaxed text-red-700">
                {state.message}
              </p>
              <Button type="button" variant="outline" size="sm" onClick={mint}>
                Try again
              </Button>
            </div>
          ) : null}

          {state.status === "ready" ? (
            <>
              <div>
                <p className="text-xs font-semibold uppercase tracking-wide text-muted">
                  Message preview
                </p>
                <pre className="mt-1.5 whitespace-pre-wrap rounded-xl border border-line bg-surface px-4 py-3 text-sm leading-relaxed text-ink">
                  {state.result.message}
                </pre>
              </div>

              <div>
                <p className="text-xs font-semibold uppercase tracking-wide text-muted">
                  Secure invoice link
                </p>
                <div className="mt-1.5 flex items-center gap-2 rounded-xl border border-line bg-surface px-3 py-2">
                  <input
                    readOnly
                    value={state.result.url}
                    aria-label="Invoice share link"
                    className="min-w-0 flex-1 bg-transparent text-xs text-ink outline-none"
                    onFocus={(event) => event.currentTarget.select()}
                  />
                  <button
                    type="button"
                    onClick={() => void handleCopy(state.result.url)}
                    aria-label="Copy invoice link"
                    className="flex shrink-0 items-center gap-1 rounded-lg border border-line bg-white px-2 py-1 text-xs font-medium text-ink transition-colors hover:bg-line-soft"
                  >
                    {copied ? (
                      <Check aria-hidden="true" className="size-3.5 text-primary" />
                    ) : (
                      <Copy aria-hidden="true" className="size-3.5" />
                    )}
                    {copied ? "Copied" : "Copy"}
                  </button>
                </div>
                <p className="mt-1.5 text-xs text-muted">
                  Expires {new Date(state.result.expiresAt).toLocaleString("en-IN")} — after
                  that the patient needs a fresh link.
                </p>
              </div>

              <p className="rounded-xl border border-primary/25 bg-mint px-4 py-3 text-xs leading-relaxed text-primary-deep">
                WhatsApp opens with this message pre-filled. The message is sent only when
                you press send in WhatsApp — opening the app is not delivery, and the
                clinic cannot confirm it from here.
              </p>

              <a
                href={state.result.waUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex w-full items-center justify-center gap-2 rounded-full bg-primary px-5 py-3 text-sm font-semibold text-white transition-colors hover:bg-primary-deep"
              >
                <ExternalLink aria-hidden="true" className="size-4" />
                Open WhatsApp with message
              </a>
            </>
          ) : null}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-line px-5 py-4">
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>
            Close
          </Button>
        </div>
      </div>
    </div>
  );
}
