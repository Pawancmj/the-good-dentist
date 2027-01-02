import type { Metadata } from "next";

import { InvoicesView } from "@/components/admin/invoices/InvoicesView";
import { getCurrentStaff } from "@/lib/server/session";

export const metadata: Metadata = {
  title: "Invoices",
};

/**
 * /admin/invoices — invoice history + the 10-step billing wizard
 * (Modules 2–6). ADMIN only: the nav entry is hidden for STAFF and the
 * API re-checks with requireRole() on every request. The role prop only
 * drives UI affordances.
 */
export default async function AdminInvoicesPage() {
  const staff = await getCurrentStaff();
  const role = staff?.role === "ADMIN" ? "ADMIN" : "STAFF";

  return <InvoicesView role={role} />;
}
