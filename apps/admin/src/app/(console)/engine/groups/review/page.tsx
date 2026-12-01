/**
 * FILE: apps/admin/src/app/(console)/engine/groups/review/page.tsx
 * PART: console (apps/admin)
 * WHAT IT DOES: Review group links: uncertain generated memberships (name rules) and companies sitting in several
 *   fund structures, to confirm or remove in bulk. Data from lib/engine-data.ts groupReviewPage().
 */

import type { Metadata } from "next";
import { GroupReviewView } from "@/components/engine-groups";
import { EngineUnavailable } from "@/components/engine-overview";
import { CAN, can, requireStaff } from "@/lib/auth";
import { groupReviewPage, type GroupReviewFilters } from "@/lib/engine-data";

export const metadata: Metadata = { title: "Review group links" };
export const dynamic = "force-dynamic";

export default async function GroupReviewPage({ searchParams }: { searchParams: Promise<GroupReviewFilters> }) {
  const staff = await requireStaff(CAN.engine);
  const filters = await searchParams;
  try {
    return <GroupReviewView data={await groupReviewPage(filters)} filters={filters} canEdit={can(staff, "engineEdit")} />;
  } catch (err) {
    return <EngineUnavailable error={err instanceof Error ? err.message : String(err)} />;
  }
}
