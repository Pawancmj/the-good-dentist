import type { Metadata } from "next";

import { DashboardView } from "@/components/admin/dashboard/DashboardView";
import { getCurrentStaff } from "@/lib/server/session";

export const metadata: Metadata = {
  title: "Dashboard",
};

/**
 * /admin — dashboard. Data is fetched client-side from GET /api/admin/stats
 * (session-authorized) so loading, error and retry states are explicit; the
 * page itself stays a thin server component. The session role is resolved
 * SERVER-side so the ADMIN-only clinic report card never renders for STAFF
 * (the reports API re-checks with requireRole anyway).
 */
export default async function AdminDashboardPage() {
  const staff = await getCurrentStaff();
  const role = staff?.role === "ADMIN" ? "ADMIN" : "STAFF";

  return <DashboardView role={role} />;
}
