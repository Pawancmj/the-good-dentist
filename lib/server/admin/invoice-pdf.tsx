/**
 * Professional A4 invoice PDF (Module 4) — server-side render.
 *
 * Design rules (matches the Dec 28 spec):
 *  - A4, green/white brand theme taken from app/globals.css (olive
 *    `#5f7327` family) so the PDF matches the site.
 *  - Layout: logo + clinic contact block → invoice no./date/doctor/
 *    patient details → TWO sections (Laboratory Charges with Tooth No.
 *    and Lab Name; Dentist/Hospital Charges) → full summary (subtotal,
 *    discount, previous outstanding, grand total, advance, payments,
 *    balance due) → closing footer line → doctor signature area.
 *  - Multi-page: rows are packed into explicit pages by
 *    `paginateTableRows` (pure + unit-tested) so every page repeats its
 *    column headers and NOTHING can overlap or clip — react-pdf never
 *    splits a row mid-glyph.
 *  - Money renders as "Rs. 1,234.56" (Indian grouping): the base-14
 *    PDF fonts have no ₹ glyph, so a raw ₹ would print as a blank box.
 *  - DRAFT invoices carry a large translucent watermark; finalised
 *    invoices do not.
 *  - Everything is derived from the stored invoice — the PDF never
 *    recomputes or trusts client input.
 */

import { readFile } from "node:fs/promises";
import path from "node:path";

import {
  Document,
  Image,
  Page,
  StyleSheet,
  Text,
  View,
  renderToBuffer,
} from "@react-pdf/renderer";

import type { AdminInvoiceDetail, InvoiceItemKindKey } from "./invoices";

/* ------------------------------------------------------------------ *
 * Brand palette (app/globals.css)
 * ------------------------------------------------------------------ */
const GREEN = "#5f7327";
const GREEN_DEEP = "#48571d";
const SAGE = "#a9ba78";
const MINT = "#f1f4e8";
const SURFACE = "#fafaf6";
const INK = "#171914";
const MUTED = "#62665b";
const LINE = "#e3e7d8";

const PAGE_MARGIN = 40;
const PAGE_HEIGHT = 841.89;

/** Space reserved on EVERY page for summary + signature + footer. */
export const FINAL_BLOCK_RESERVE = 256; // summary 160 + signature 70 + footer 26
const HEADER_BLOCK = 128; // logo row + contact lines (page 1)
const META_BLOCK = 96; // bill-to + invoice meta grid (page 1)
const CONTINUATION_HEADER = 36;

/** Table-row packing capacities (pt) for `paginateTableRows`. */
export const FIRST_PAGE_CAPACITY =
  PAGE_HEIGHT - PAGE_MARGIN * 2 - HEADER_BLOCK - META_BLOCK - FINAL_BLOCK_RESERVE;
export const LATER_PAGE_CAPACITY =
  PAGE_HEIGHT - PAGE_MARGIN * 2 - CONTINUATION_HEADER - FINAL_BLOCK_RESERVE;

/* ------------------------------------------------------------------ *
 * Pure helpers (unit-tested)
 * ------------------------------------------------------------------ */

/** Integer paise → grouped rupee string WITHOUT the symbol (see header). */
export function formatRs(paise: number): string {
  const rupees = paise / 100;
  return rupees.toLocaleString("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

const MONTHS = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

/** `YYYY-MM-DD` → `30 Dec 2026` (deterministic, never locale-dependent). */
export function formatDisplayDate(dateKey: string): string {
  const [y, m, d] = dateKey.split("-");
  const month = MONTHS[Number(m) - 1];
  if (!y || !month || !d) return dateKey;
  return `${Number(d)} ${month} ${y}`;
}

export type PdfTableRow = {
  /** Display cells left → right (already formatted). */
  cells: string[];
  /** Estimated height in points — rounded UP so nothing can clip. */
  height: number;
  /** Section title bar (Laboratory Charges / Dentist & Hospital Charges). */
  isSectionHeader?: boolean;
};

/** Estimated row height: long descriptions wrap to extra lines. */
export function estimateRowHeight(description: string, charsPerLine: number): number {
  const lines = Math.max(1, Math.ceil(description.length / charsPerLine));
  return 12 + lines * 11;
}

/**
 * Pack table rows into pages: greedy fill, but a section header never
 * dangles alone at a page bottom (it travels with its first row).
 * Returns one array of rows per PDF page.
 */
export function paginateTableRows(
  rows: readonly PdfTableRow[],
  firstPageCapacity: number,
  laterPageCapacity: number,
): PdfTableRow[][] {
  const pages: PdfTableRow[][] = [];
  let current: PdfTableRow[] = [];
  let used = 0;
  let capacity = firstPageCapacity;

  const flush = (): void => {
    if (current.length > 0) {
      pages.push(current);
      current = [];
      used = 0;
      capacity = laterPageCapacity;
    }
  };

  let index = 0;
  while (index < rows.length) {
    const row = rows[index];
    // A section header is glued to its first data row (no orphan titles).
    const unit: PdfTableRow[] = [row];
    let unitHeight = row.height;
    if (row.isSectionHeader && index + 1 < rows.length && !rows[index + 1].isSectionHeader) {
      unit.push(rows[index + 1]);
      unitHeight += rows[index + 1].height;
      index += 1;
    }
    index += 1;

    if (used + unitHeight > capacity && current.length > 0) flush();
    current.push(...unit);
    used += unitHeight;
  }
  flush();
  return pages.length > 0 ? pages : [[]];
}

/* ------------------------------------------------------------------ *
 * Invoice → table rows
 * ------------------------------------------------------------------ */

type PlannedSection = { title: string; rows: PdfTableRow[] };

function planSection(
  items: AdminInvoiceDetail["items"],
  kind: InvoiceItemKindKey,
  title: string,
): PlannedSection | null {
  const lines = items.filter((item) => item.kind === kind);
  if (lines.length === 0) return null;

  const rows: PdfTableRow[] = [{ cells: [title], height: 22, isSectionHeader: true }];
  for (const line of lines) {
    const description = line.description;
    rows.push({
      cells:
        kind === "LAB"
          ? [
              description,
              line.toothNumber ?? "—",
              line.labName ?? "—",
              String(line.quantity),
              formatRs(line.unitPricePaise),
              formatRs(line.amountPaise),
            ]
          : [
              description,
              String(line.quantity),
              formatRs(line.unitPricePaise),
              formatRs(line.amountPaise),
            ],
      height: estimateRowHeight(description, kind === "LAB" ? 34 : 52),
    });
  }
  return { title, rows };
}

/* ------------------------------------------------------------------ *
 * Document
 * ------------------------------------------------------------------ */

export type InvoicePdfClinic = {
  clinicName: string;
  address: string;
  phone: string;
  email: string;
  whatsappNumber: string;
};

export type InvoicePdfData = {
  invoice: AdminInvoiceDetail;
  clinic: InvoicePdfClinic;
};

let logoCache: Promise<string | null> | null = null;

/** Read the brand logo once per process as a data URI (null if absent). */
function loadLogo(): Promise<string | null> {
  logoCache ??= (async () => {
    try {
      const buffer = await readFile(
        path.join(process.cwd(), "public", "images", "logo.jpeg"),
      );
      return `data:image/jpeg;base64,${buffer.toString("base64")}`;
    } catch {
      return null;
    }
  })();
  return logoCache;
}

const s = StyleSheet.create({
  page: {
    paddingTop: PAGE_MARGIN,
    paddingBottom: PAGE_MARGIN,
    paddingHorizontal: PAGE_MARGIN,
    fontFamily: "Helvetica",
    fontSize: 9,
    color: INK,
    backgroundColor: "#ffffff",
  },
  brandBar: {
    height: 6,
    backgroundColor: GREEN,
    marginBottom: 14,
  },
  headerRow: { flexDirection: "row", alignItems: "flex-start" },
  clinicName: { fontSize: 17, fontFamily: "Helvetica-Bold", color: GREEN_DEEP },
  clinicLine: { fontSize: 8.5, color: MUTED, marginTop: 2 },
  logo: { width: 46, height: 46, marginRight: 12 },
  metaGrid: {
    flexDirection: "row",
    justifyContent: "space-between",
    marginTop: 14,
    gap: 12,
  },
  metaBox: { flex: 1, padding: 10, backgroundColor: SURFACE, borderRadius: 4 },
  metaLabel: { fontSize: 7.5, color: MUTED, textTransform: "uppercase", letterSpacing: 0.6 },
  metaValue: { fontSize: 10, marginTop: 3, color: INK },
  metaValueBold: { fontSize: 11, fontFamily: "Helvetica-Bold", color: GREEN_DEEP, marginTop: 3 },
  sectionBar: {
    backgroundColor: MINT,
    borderTopWidth: 1,
    borderBottomWidth: 1,
    borderColor: SAGE,
    paddingVertical: 5,
    paddingHorizontal: 8,
    marginTop: 14,
    flexDirection: "row",
  },
  sectionTitle: { fontFamily: "Helvetica-Bold", fontSize: 10, color: GREEN_DEEP },
  tableHeader: {
    flexDirection: "row",
    backgroundColor: GREEN,
    paddingVertical: 5,
    paddingHorizontal: 8,
  },
  tableHeaderText: {
    color: "#ffffff",
    fontFamily: "Helvetica-Bold",
    fontSize: 8.5,
  },
  row: {
    flexDirection: "row",
    paddingVertical: 5,
    paddingHorizontal: 8,
    borderBottomWidth: 1,
    borderColor: LINE,
  },
  rowAlt: { backgroundColor: SURFACE },
  cell: { fontSize: 9, color: INK },
  cellRight: { fontSize: 9, color: INK, textAlign: "right" },
  summaryWrap: { flexDirection: "row", justifyContent: "flex-end", marginTop: 16 },
  summary: { width: 270 },
  summaryRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    paddingVertical: 4,
    paddingHorizontal: 8,
  },
  summaryRowMint: { backgroundColor: MINT },
  summaryRowGrand: { backgroundColor: GREEN, paddingVertical: 6 },
  summaryLabel: { fontSize: 9.5, color: INK },
  summaryLabelWhite: { fontSize: 10, color: "#ffffff", fontFamily: "Helvetica-Bold" },
  summaryValue: { fontSize: 9.5, color: INK, fontFamily: "Helvetica-Bold" },
  summaryValueWhite: { fontSize: 10, color: "#ffffff", fontFamily: "Helvetica-Bold" },
  signatureWrap: { flexDirection: "row", justifyContent: "flex-end", marginTop: 34 },
  signature: { width: 220, alignItems: "center" },
  signatureLine: { width: "70%", borderTopWidth: 1, borderColor: INK, marginTop: 26 },
  signatureName: { fontFamily: "Helvetica-Bold", fontSize: 10, marginTop: 5, color: INK },
  signatureQual: { fontSize: 8.5, color: MUTED, marginTop: 1 },
  footer: {
    marginTop: 18,
    paddingVertical: 7,
    backgroundColor: MINT,
    borderTopWidth: 1,
    borderColor: SAGE,
    alignItems: "center",
  },
  footerText: { fontSize: 9, color: GREEN_DEEP, fontFamily: "Helvetica-Bold" },
  continuation: {
    flexDirection: "row",
    justifyContent: "space-between",
    paddingBottom: 8,
    borderBottomWidth: 2,
    borderColor: GREEN,
    marginBottom: 4,
  },
  continuationTitle: { fontFamily: "Helvetica-Bold", fontSize: 11, color: GREEN_DEEP },
  watermark: {
    position: "absolute",
    left: 120,
    top: 380,
    fontSize: 72,
    fontFamily: "Helvetica-Bold",
    color: "rgba(95, 115, 39, 0.10)",
    transform: "rotate(-30deg)",
  },
});

type CellSpec = { key: string; label: string; width: number | string; align?: "right" };

const LAB_COLUMNS: CellSpec[] = [
  { key: "desc", label: "Description", width: "34%" },
  { key: "tooth", label: "Tooth No.", width: 56 },
  { key: "lab", label: "Lab Name", width: 92 },
  { key: "qty", label: "Qty", width: 34, align: "right" },
  { key: "rate", label: "Rate", width: 72, align: "right" },
  { key: "amount", label: "Amount", width: 78, align: "right" },
];

const DENTIST_COLUMNS: CellSpec[] = [
  { key: "desc", label: "Description", width: "52%" },
  { key: "qty", label: "Qty", width: 44, align: "right" },
  { key: "rate", label: "Rate", width: 90, align: "right" },
  { key: "amount", label: "Amount", width: 90, align: "right" },
];

function TableHeaderRow({ columns }: { columns: CellSpec[] }) {
  return (
    <View style={s.tableHeader}>
      {columns.map((column) => (
        <Text
          key={column.key}
          style={[
            s.tableHeaderText,
            { width: column.width, textAlign: column.align ?? "left" },
          ]}
        >
          {column.label}
        </Text>
      ))}
    </View>
  );
}

function DataRow({
  cells,
  columns,
  striped,
}: {
  cells: string[];
  columns: CellSpec[];
  striped: boolean;
}) {
  return (
    <View style={[s.row, striped ? s.rowAlt : undefined]}>
      {columns.map((column, index) => (
        <Text
          key={column.key}
          style={[
            column.align === "right" ? s.cellRight : s.cell,
            { width: column.width },
          ]}
        >
          {cells[index] ?? ""}
        </Text>
      ))}
    </View>
  );
}

function SummaryRow({
  label,
  value,
  variant,
}: {
  label: string;
  value: string;
  variant?: "mint" | "grand" | "balance";
}) {
  if (variant === "grand" || variant === "balance") {
    return (
      <View style={s.summaryRowGrand}>
        <Text style={s.summaryLabelWhite}>{label}</Text>
        <Text style={s.summaryValueWhite}>{value}</Text>
      </View>
    );
  }
  return (
    <View style={[s.summaryRow, variant === "mint" ? s.summaryRowMint : undefined]}>
      <Text style={s.summaryLabel}>{label}</Text>
      <Text style={s.summaryValue}>{value}</Text>
    </View>
  );
}

function HeaderBlock({ data, logo }: { data: InvoicePdfData; logo: string | null }) {
  const { invoice, clinic } = data;
  return (
    <View>
      <View style={s.brandBar} />
      <View style={s.headerRow}>
        {logo ? (
          // react-pdf's Image is a PDF primitive, not a DOM <img> — it has
          // no alt attribute; the logo is decorative (clinic name is text).
          // eslint-disable-next-line jsx-a11y/alt-text
          <Image src={logo} style={s.logo} />
        ) : null}
        <View style={{ flex: 1 }}>
          <Text style={s.clinicName}>{clinic.clinicName}</Text>
          <Text style={s.clinicLine}>{clinic.address}</Text>
          <Text style={s.clinicLine}>
            Phone: {clinic.phone} · WhatsApp: {clinic.whatsappNumber} · {clinic.email}
          </Text>
        </View>
      </View>

      <View style={s.metaGrid}>
        <View style={s.metaBox}>
          <Text style={s.metaLabel}>Bill To</Text>
          <Text style={s.metaValueBold}>{invoice.patientName}</Text>
          <Text style={s.metaValue}>{invoice.patientPhone}</Text>
        </View>
        <View style={s.metaBox}>
          <Text style={s.metaLabel}>Invoice Details</Text>
          <Text style={s.metaValueBold}>
            {invoice.invoiceNumber || "—"} · {formatDisplayDate(invoice.invoiceDate)}
          </Text>
          <Text style={s.metaValue}>
            {invoice.doctorName
              ? `Doctor: ${invoice.doctorName}${
                  invoice.doctorQualifications ? `, ${invoice.doctorQualifications}` : ""
                }`
              : "Doctor: —"}
          </Text>
        </View>
      </View>
    </View>
  );
}

function InvoiceDocument({ data, logo }: { data: InvoicePdfData; logo: string | null }) {
  const { invoice } = data;

  const labSection = planSection(invoice.items, "LAB", "Laboratory Charges");
  const dentistSection = planSection(
    invoice.items,
    "DENTIST",
    "Dentist / Hospital Charges",
  );
  const allRows: PdfTableRow[] = [
    ...(labSection?.rows ?? []),
    ...(dentistSection?.rows ?? []),
  ];
  const pageRows = paginateTableRows(allRows, FIRST_PAGE_CAPACITY, LATER_PAGE_CAPACITY);

  const discountLabel =
    invoice.discountType === "PERCENT"
      ? `Discount (${(invoice.discountValue / 100).toFixed(2).replace(/\.00$/, "")}%)`
      : "Discount";
  const paymentsPaise = invoice.paidPaise;

  return (
    <Document
      title={`Invoice ${invoice.invoiceNumber || invoice.id}`}
      author={data.clinic.clinicName}
      subject={`Invoice for ${invoice.patientName}`}
    >
      {pageRows.map((rows, pageIndex) => {
        const isFirst = pageIndex === 0;
        const isLast = pageIndex === pageRows.length - 1;

        // Split the packed rows into per-section render groups.
        const groups: { title: string; rows: PdfTableRow[] }[] = [];
        for (const row of rows) {
          if (row.isSectionHeader) {
            groups.push({ title: row.cells[0] ?? "", rows: [] });
            continue;
          }
          const group = groups[groups.length - 1];
          if (group) group.rows.push(row);
          else groups.push({ title: "", rows: [row] });
        }

        return (
          <Page key={pageIndex} size="A4" style={s.page}>
            {invoice.status === "DRAFT" ? (
              <Text style={s.watermark}>DRAFT</Text>
            ) : null}

            {isFirst ? (
              <HeaderBlock data={data} logo={logo} />
            ) : (
              <View style={s.continuation}>
                <Text style={s.continuationTitle}>
                  {invoice.invoiceNumber} — continued
                </Text>
                <Text style={s.clinicLine}>Page {pageIndex + 1}</Text>
              </View>
            )}

            {groups.map((group, groupIndex) => {
              const columns =
                group.title === "Laboratory Charges" ? LAB_COLUMNS : DENTIST_COLUMNS;
              return (
                <View key={groupIndex}>
                  {group.title ? (
                    <View style={s.sectionBar}>
                      <Text style={s.sectionTitle}>{group.title}</Text>
                    </View>
                  ) : null}
                  <TableHeaderRow columns={columns} />
                  {group.rows.map((row, rowIndex) => (
                    <DataRow
                      key={rowIndex}
                      cells={row.cells}
                      columns={columns}
                      striped={rowIndex % 2 === 1}
                    />
                  ))}
                </View>
              );
            })}

            {isLast ? (
              <View>
                <View style={s.summaryWrap}>
                  <View style={s.summary}>
                    <SummaryRow label="Subtotal" value={`Rs. ${formatRs(invoice.subtotalPaise)}`} />
                    {invoice.discountPaise > 0 ? (
                      <SummaryRow
                        label={discountLabel}
                        value={`− Rs. ${formatRs(invoice.discountPaise)}`}
                        variant="mint"
                      />
                    ) : null}
                    {invoice.previousOutstandingPaise > 0 ? (
                      <SummaryRow
                        label="Previous Outstanding"
                        value={`Rs. ${formatRs(invoice.previousOutstandingPaise)}`}
                      />
                    ) : null}
                    <SummaryRow
                      label="Grand Total"
                      value={`Rs. ${formatRs(invoice.totalPaise)}`}
                      variant="grand"
                    />
                    <SummaryRow
                      label="Advance Payment"
                      value={`− Rs. ${formatRs(invoice.advancePaise)}`}
                      variant="mint"
                    />
                    {paymentsPaise > 0 ? (
                      <SummaryRow
                        label="Payments Received"
                        value={`− Rs. ${formatRs(paymentsPaise)}`}
                      />
                    ) : null}
                    <SummaryRow
                      label="Balance Due"
                      value={`Rs. ${formatRs(invoice.balancePaise)}`}
                      variant="balance"
                    />
                  </View>
                </View>

                <View style={s.signatureWrap}>
                  <View style={s.signature}>
                    <Text style={s.clinicLine}>For {data.clinic.clinicName}</Text>
                    <View style={s.signatureLine} />
                    <Text style={s.signatureName}>
                      {invoice.doctorName ?? data.clinic.clinicName}
                    </Text>
                    <Text style={s.signatureQual}>
                      {invoice.doctorQualifications ?? "Authorised Signatory"}
                    </Text>
                  </View>
                </View>
              </View>
            ) : null}

            <View style={s.footer}>
              <Text style={s.footerText}>
                Thank you for trusting The Good Dentist. Your smile is our priority.
              </Text>
            </View>
          </Page>
        );
      })}
    </Document>
  );
}

/** Render an invoice to PDF bytes (A4, brand green/white). */
export async function renderInvoicePdf(data: InvoicePdfData): Promise<Buffer> {
  const logo = await loadLogo();
  return renderToBuffer(<InvoiceDocument data={data} logo={logo} />);
}
