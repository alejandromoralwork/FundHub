/**
 * FILE: apps/admin/src/app/(console)/engine/cssf/page.tsx
 * PART: console (apps/admin)
 * WHAT IT DOES: The CSSF register replica: every entity the CSSF lists (by entity type / licence) and the
 *   movements since the first copy — who entered or left the list, licences gained or lost.
 * WHERE IT RUNS: on the server; data from lib/engine-data.ts cssfPage() (views mart.cssf_*), drawn by
 *   components/engine-cssf.tsx.
 */

import type { Metadata } from "next";
import { EngineUnavailable } from "@/components/engine-overview";
import { CssfView } from "@/components/engine-cssf";
import { CAN, requireStaff } from "@/lib/auth";
import { cssfPage, type CssfFilters } from "@/lib/engine-data";

export const metadata: Metadata = { title: "CSSF register" };
export const dynamic = "force-dynamic";

export default async function CssfRegisterPage({ searchParams }: { searchParams: Promise<CssfFilters> }) {
  await requireStaff(CAN.engine);
  const filters = await searchParams;
  try {
    return <CssfView data={await cssfPage(filters)} filters={filters} />;
  } catch (err) {
    return <EngineUnavailable error={err instanceof Error ? err.message : String(err)} />;
  }
}
