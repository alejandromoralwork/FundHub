/**
 * FILE: packages/engine-db/src/core/capture-runs.ts
 * PART: shared package (packages/engine-db) — record of the LBR capture work
 * WHAT IT DOES: Keeps in the database what the browser extension's autopilot did, next to the rounds
 *   (core/rounds.ts: what happened to each company of a round):
 *   - ops.lbr_capture_runs: one row per run of one window (Start → Stop), in its round, with companies done /
 *     failed, new PDFs saved and how it ended;
 *   - ops.lbr_capture_events: the run log (start, done, failed, taken, redirect, reload, stalled, upload-failed,
 *     stop…), one row per event, with its run and round.
 *   The capture server calls recordEvent for every run-log line, touchRun on every check-in and
 *   countRunDocument for every new PDF.
 *   - Numbers LBR does not show (recordNotShown): LBR answers an RCS number it cannot show with a redirect to its
 *     home page. Once is not proof (it also happens to real companies, e.g. a glitch), so each time is an event
 *     "not-shown"; at NOT_SHOWN_TIMES of them, at least an hour apart, the number is marked not found
 *     (staging.source_records state 'not_found'): it leaves the work lists and rounds for good. A company already
 *     captured is never marked this way.
 * WHERE IT RUNS: capture server (services/engine), admin console (reads).
 */

import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { db } from "../client";
import { lbrCaptureEvents, lbrCaptureRuns, sourceRecords } from "../schema";
import { activeRound, recordVisit } from "./rounds";

/** Kind: async function. The open run of an instance (latest without an end), or null. */
async function openRun(instanceId: string) {
  const [r] = await db
    .select({ id: lbrCaptureRuns.id, roundId: lbrCaptureRuns.roundId })
    .from(lbrCaptureRuns)
    .where(and(eq(lbrCaptureRuns.instanceId, instanceId), isNull(lbrCaptureRuns.endedAt)))
    .orderBy(desc(lbrCaptureRuns.startedAt))
    .limit(1);
  return r ?? null;
}

/**
 * Kind: async function. Records one run-log event. "start" opens a run (ending any run the instance left open),
 * "stop" ends it with its reason, "done" / "failed" count a company. Every event gets a row.
 */
export async function recordEvent(e: { instanceId: string; rcs: string | null; event: string; detail?: string; ext?: string }) {
  const round = await activeRound();
  let run = e.instanceId ? await openRun(e.instanceId) : null;
  if (e.event === "start" && e.instanceId) {
    if (run) await db.update(lbrCaptureRuns).set({ endedAt: new Date(), stopReason: "started again" }).where(eq(lbrCaptureRuns.id, run.id));
    const [n] = await db.insert(lbrCaptureRuns).values({ instanceId: e.instanceId, roundId: round?.id ?? null, extVersion: e.ext || null }).returning({ id: lbrCaptureRuns.id, roundId: lbrCaptureRuns.roundId });
    run = n;
  } else if (run) {
    const patch =
      e.event === "stop"
        ? { endedAt: new Date(), stopReason: e.detail || null, lastSeenAt: new Date() }
        : e.event === "done"
          ? { companiesDone: sql`${lbrCaptureRuns.companiesDone} + 1`, lastSeenAt: new Date() }
          : e.event === "failed"
            ? { companiesFailed: sql`${lbrCaptureRuns.companiesFailed} + 1`, lastSeenAt: new Date() }
            : { lastSeenAt: new Date() };
    // A run follows the active round (an automatic next round started while it ran).
    await db.update(lbrCaptureRuns).set({ ...patch, roundId: round?.id ?? run.roundId }).where(eq(lbrCaptureRuns.id, run.id));
  }
  await db.insert(lbrCaptureEvents).values({ instanceId: e.instanceId || null, runId: run?.id ?? null, roundId: round?.id ?? null, rcs: e.rcs, event: e.event, detail: e.detail || null, extVersion: e.ext || null });
}

/** Kind: async function. A check-in of a running instance: its run is alive. */
export async function touchRun(instanceId: string) {
  await db.execute(sql`update ops.lbr_capture_runs set last_seen_at = now() where instance_id = ${instanceId} and ended_at is null`);
}

/** Kind: async function. A new PDF stored from this instance's run. */
export async function countRunDocument(instanceId: string) {
  await db.execute(sql`update ops.lbr_capture_runs set documents_saved = documents_saved + 1 where instance_id = ${instanceId} and ended_at is null`);
}

/** Kind: async function. Recent runs with their round (admin console, GET /runs). */
export async function listRuns(limit = 50) {
  return (
    await db.execute(sql`
      select r.id, r.instance_id, r.round_id, rd.name as round_name, r.started_at, r.last_seen_at, r.ended_at, r.stop_reason,
             r.companies_done, r.companies_failed, r.documents_saved, r.ext_version,
             case when r.ended_at is not null then 'ended' when r.last_seen_at > now() - interval '5 minutes' then 'running' else 'lost' end as state
      from ops.lbr_capture_runs r left join ops.lbr_capture_rounds rd on rd.id = r.round_id
      order by r.started_at desc limit ${limit}`)
  ).rows;
}

/** Kind: constant. How many "not shown" answers (at least an hour apart) mark an RCS number not found. */
export const NOT_SHOWN_TIMES = 2;

/**
 * Kind: async function. LBR sent the tab to its home page instead of company `rcs`. Records it, and marks the
 * number not found once it happened NOT_SHOWN_TIMES times in different hours (and the company was never captured).
 * @returns times: how often it happened (distinct hours); marked: whether it is now marked not found.
 */
export async function recordNotShown(rcs: string, instanceId = ""): Promise<{ times: number; marked: boolean }> {
  await recordEvent({ instanceId, rcs, event: "not-shown", detail: "LBR sent the tab to its home page instead of the company" });
  const [{ times }] = (
    await db.execute<{ times: number }>(sql`select count(distinct date_trunc('hour', at))::int as times from ops.lbr_capture_events where rcs = ${rcs} and event = 'not-shown'`)
  ).rows;
  if (times < NOT_SHOWN_TIMES) return { times, marked: false };
  const [existing] = await db.select({ id: sourceRecords.id, state: sourceRecords.state }).from(sourceRecords).where(and(eq(sourceRecords.source, "rcs"), eq(sourceRecords.externalId, rcs))).limit(1);
  if (existing) return { times, marked: existing.state === "not_found" };
  await db.insert(sourceRecords).values({ source: "rcs", externalId: rcs, scope: rcs[0], state: "not_found" });
  await recordVisit(rcs, { status: "not_found" });
  await recordEvent({ instanceId, rcs, event: "not-found", detail: `marked not found on LBR: not shown ${times} times` });
  return { times, marked: true };
}
