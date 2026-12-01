"use server";
/**
 * FILE: apps/admin/src/lib/website-sync-actions.ts
 * PART: console (apps/admin)
 * WHAT IT DOES: Server actions of the Website sync page: preview / run the bridge (Intelligence DB → website DB)
 *   and publish / unpublish / archive the listings it created. Every change is written to the audit log.
 * WHERE IT RUNS: server only ("use server"), called from components/website-sync.tsx.
 */

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { audit } from "./audit";
import { CAN, requireStaff } from "./auth";
import { runWebsiteSync, setListingStatus, type SyncStats } from "./website-sync";

export type SyncActionResult = { ok?: string; error?: string; stats?: SyncStats };

const describe = (s: SyncStats) =>
  `${s.inScope} providers in scope · ${s.created} new (staged) · ${s.updated} updated · ${s.linkedToManual} linked to existing listings · ${s.archived} archived${s.restored ? ` · ${s.restored} restored` : ""}${s.keptByProvider ? ` · ${s.keptByProvider} left to their provider` : ""}`;

/** Kind: server action. Runs the bridge (or only counts, with dryRun). */
export async function refreshWebsite(dryRun: boolean): Promise<SyncActionResult> {
  const staff = await requireStaff(CAN.engineJobs);
  try {
    const stats = await runWebsiteSync({ dryRun, actor: `staff:${staff.email}` });
    if (!dryRun) {
      await audit(staff, "sync", "website-providers", null, stats);
      revalidatePath("/engine/website-sync");
    }
    return { ok: `${dryRun ? "Preview: " : "Website DB refreshed: "}${describe(stats)}`, stats };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

const statusInput = z.object({ target: z.union([z.array(z.number().int().positive()).min(1).max(5000), z.literal("all-staged")]), status: z.enum(["published", "staged", "archived"]) });

/** Kind: server action. Publishes / unpublishes / archives engine listings. */
export async function setWebsiteListingStatus(input: z.infer<typeof statusInput>): Promise<SyncActionResult> {
  const staff = await requireStaff(CAN.engineJobs);
  const v = statusInput.safeParse(input);
  if (!v.success) return { error: v.error.issues[0]?.message ?? "Invalid values" };
  const n = await setListingStatus(v.data.target, v.data.status);
  await audit(staff, v.data.status === "published" ? "publish" : v.data.status, "website-providers", null, { target: v.data.target, count: n });
  revalidatePath("/engine/website-sync");
  return { ok: `${n} listing${n === 1 ? "" : "s"} ${v.data.status === "published" ? "published on the website" : v.data.status === "staged" ? "hidden (staged)" : "archived"}` };
}
