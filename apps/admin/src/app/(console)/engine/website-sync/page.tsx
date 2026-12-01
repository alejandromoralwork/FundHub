/**
 * FILE: apps/admin/src/app/(console)/engine/website-sync/page.tsx
 * PART: console (apps/admin)
 * WHAT IT DOES: Website sync: refresh the website DB (Neon) with the engine's service providers and publish the
 *   listings it creates. Data from lib/website-sync.ts, drawn by components/website-sync.tsx.
 */

import type { Metadata } from "next";
import { EngineUnavailable } from "@/components/engine-overview";
import { WebsiteSyncView } from "@/components/website-sync";
import { CAN, requireStaff } from "@/lib/auth";
import { websiteUrl } from "@/lib/site";
import { websiteSyncPage, type SyncFilters } from "@/lib/website-sync";

export const metadata: Metadata = { title: "Website sync" };
export const dynamic = "force-dynamic";
// The refresh writes ~1 000 listings: give the server action time.
export const maxDuration = 300;

export default async function WebsiteSyncPage({ searchParams }: { searchParams: Promise<SyncFilters> }) {
  await requireStaff(CAN.engine);
  const filters = await searchParams;
  try {
    return <WebsiteSyncView data={await websiteSyncPage(filters)} filters={filters} siteUrl={websiteUrl()} />;
  } catch (err) {
    return <EngineUnavailable error={err instanceof Error ? err.message : String(err)} />;
  }
}
