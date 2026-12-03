/**
 * FILE: apps/admin/src/app/(console)/engine/lbr/page.tsx
 * PART: console (apps/admin)
 * WHAT IT DOES: The LBR coverage page: how far the LBR capture has got — discovery (RCS numbers known per prefix,
 *   search sweep, name searches), companies captured, key documents saved vs missing, numbers not found, the active
 *   round and the extension's recent runs. Read only.
 * WHERE IT RUNS: on the server; data from lib/engine-data.ts lbrCoveragePage(), drawn by components/engine-lbr.tsx.
 */

import type { Metadata } from "next";
import { EngineUnavailable } from "@/components/engine-overview";
import { LbrCoverage } from "@/components/engine-lbr";
import { CAN, requireStaff } from "@/lib/auth";
import { lbrCoveragePage } from "@/lib/engine-data";

export const metadata: Metadata = { title: "LBR coverage" };
export const dynamic = "force-dynamic";

export default async function LbrCoveragePage() {
  await requireStaff(CAN.engine);
  try {
    return <LbrCoverage data={await lbrCoveragePage()} />;
  } catch (err) {
    return <EngineUnavailable error={err instanceof Error ? err.message : String(err)} />;
  }
}
