"use client";

/**
 * Invoice PDF preview (Module 4) — session-authenticated A4 PDF in an
 * iframe, with download and print. The bytes are rendered server-side
 * from the stored invoice; this dialog only displays them.
 */

import { Download, FileText, LoaderCircle, Printer, X } from "lucide-react";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { invoicePdfUrl } from "@/lib/client/admin";
import { cn } from "@/lib/utils";

type InvoicePdfDialogProps = {
  invoiceId: string;
  invoiceNumber: string;
  onClose: () => void;
};

export function InvoicePdfDialog({ invoiceId, invoiceNumber, onClose }: InvoicePdfDialogProps) {
  const [loaded, setLoaded] = useState(false);
  const [frame, setFrame] = useState<HTMLIFrameElement | null>(null);
  const url = invoicePdfUrl(invoiceId);

  function handlePrint() {
    // Print the rendered PDF itself — never a browser print of the page.
    frame?.contentWindow?.print();
  }

  return (
    <div
      className="fixed inset-0 z-[70] flex items-end justify-center bg-ink/50 backdrop-blur-sm sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label={`Invoice PDF ${invoiceNumber}`}
      onClick={onClose}
    >
      <div
        className="flex max-h-[94vh] w-full max-w-3xl flex-col overflow-hidden rounded-t-2xl bg-white shadow-lift sm:rounded-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3 border-b border-line px-5 py-4">
          <div className="min-w-0">
            <h2 className="flex items-center gap-2 text-base font-semibold text-ink">
              <FileText aria-hidden="true" className="size-5 text-primary" />
              PDF preview
              <span className="font-mono text-sm text-muted">{invoiceNumber}</span>
            </h2>
            <p className="mt-0.5 text-sm text-muted">
              A4 · green &amp; white · multi-page with repeated headers
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close PDF preview"
            className="flex size-9 items-center justify-center rounded-xl border border-line text-ink transition-colors hover:bg-line-soft"
          >
            <X aria-hidden="true" className="size-4" />
          </button>
        </div>

        <div className="relative min-h-[50vh] flex-1 bg-line-soft/60">
          {!loaded ? (
            <div className="absolute inset-0 flex items-center justify-center gap-2 text-sm text-muted">
              <LoaderCircle aria-hidden="true" className="size-4 animate-spin" />
              Rendering PDF…
            </div>
          ) : null}
          <iframe
            ref={setFrame}
            src={url}
            title={`Invoice ${invoiceNumber} PDF`}
            onLoad={() => setLoaded(true)}
            className={cn(
              "h-[62vh] w-full border-0 bg-white transition-opacity",
              loaded ? "opacity-100" : "opacity-0",
            )}
          />
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line px-5 py-4">
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>
            Close
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handlePrint}
            disabled={!loaded}
          >
            <Printer aria-hidden="true" className="size-4" />
            Print
          </Button>
          <a
            href={url}
            download={`${invoiceNumber || "invoice"}.pdf`}
            className={cn(
              "inline-flex items-center gap-2 rounded-full bg-primary px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-primary-deep",
              !loaded && "pointer-events-none opacity-60",
            )}
          >
            <Download aria-hidden="true" className="size-4" />
            Download
          </a>
        </div>
      </div>
    </div>
  );
}
