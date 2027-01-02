import type { Metadata } from "next";

import { LaboratoryView } from "@/components/admin/laboratory/LaboratoryView";
import { getCurrentStaff } from "@/lib/server/session";

export const metadata: Metadata = {
  title: "Laboratory",
};

/**
 * /admin/laboratory — laboratory management (Module 1): dashboard
 * aggregates, the sample registry, the lab registry and the expense
 * ledger. ADMIN only: the nav entry is hidden for STAFF and the APIs
 * re-check with requireRole() on every request. The role prop only
 * drives UI affordances.
 */
export default async function AdminLaboratoryPage() {
  const staff = await getCurrentStaff();
  const role = staff?.role === "ADMIN" ? "ADMIN" : "STAFF";

  return <LaboratoryView role={role} />;
}
