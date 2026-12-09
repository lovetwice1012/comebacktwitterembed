import "server-only";

import { readRootConfig } from "@/lib/env";
import type { DashboardSession } from "@/lib/types";

import { dashboardAdminUserIds } from "../../src/dashboardAdminPolicy";

export function getDashboardAdminUserIds() {
  return dashboardAdminUserIds(readRootConfig().dashboard?.adminUserIds, process.env.DASHBOARD_ADMIN_USER_IDS);
}

export function isDashboardAdminUserId(userId: string | null | undefined) {
  if (!userId) return false;
  return getDashboardAdminUserIds().includes(userId);
}

export function isDashboardAdminSession(session: Pick<DashboardSession, "user"> | null | undefined) {
  return isDashboardAdminUserId(session?.user.id);
}
