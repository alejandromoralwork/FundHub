/**
 * FILE: services/engine/test/capture-runs.test.ts
 * WHAT IT TESTS: the work is always in a round (ensureRound starts an initial round by itself and adds companies
 *   found later) and the autopilot runs are recorded (ops.lbr_capture_runs / ops.lbr_capture_events).
 *   Run on a throwaway database only: ENGINE_DATABASE_URL=… (e.g. `npm run engine:db:local`, port 5434) — it closes
 *   the active round of the database it runs on.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { eq, inArray, sql } from "drizzle-orm";
import { db, pool } from "@fundhub/engine-db/client";
import { activeRound, addUncaptured, closeRound, ensureRound } from "@fundhub/engine-db/core/rounds";
import { countRunDocument, listRuns, recordEvent, recordNotShown, touchRun } from "@fundhub/engine-db/core/capture-runs";
import { companies, companyIdentifiers, lbrCaptureEvents, lbrCaptureRounds, lbrCaptureRuns, sourceRecords } from "@fundhub/engine-db/schema";

async function dbReady() {
  try {
    const r = await pool.query("select to_regclass('ops.lbr_capture_runs') as t");
    return r.rows[0].t !== null;
  } catch {
    return false;
  }
}
const ready = await dbReady();

test("always in a round, and runs recorded", { skip: !ready && "engine database (with migration 0011) not reachable" }, async () => {
  const tag = `R${Date.now().toString(36)}`;
  const rcsA = `B98${String(Date.now()).slice(-5)}`;
  const rcsB = `B97${String(Date.now()).slice(-5)}`;
  const made: string[] = [];
  const rounds: number[] = [];
  const inst = `test-${tag}`;
  const mk = async (rcs: string) => {
    const [c] = await db.insert(companies).values({ canonicalName: `${tag} ${rcs} SA`, normalizedName: `${tag} ${rcs}` }).returning({ id: companies.id });
    await db.insert(companyIdentifiers).values({ companyId: c.id, scheme: "rcs", value: rcs, source: "gleif" });
    made.push(c.id);
  };
  try {
    await closeRound();
    await mk(rcsA);
    // No round: the first ask starts an initial round with the companies not captured yet.
    const first = await ensureRound();
    assert.equal(first.started, true);
    assert.equal(first.round?.kind, "initial");
    rounds.push(first.round!.id);
    const inRound = async (rcs: string) => (await db.execute(sql`select 1 from ops.lbr_capture_round_items where round_id = ${first.round!.id} and rcs = ${rcs}`)).rows.length === 1;
    assert.equal(await inRound(rcsA), true);
    // Asked again: the same round, nothing started.
    const again = await ensureRound();
    assert.equal(again.started, false);
    assert.equal(again.round?.id, first.round!.id);
    // A company found later joins the initial round, once.
    await mk(rcsB);
    assert.ok((await addUncaptured(first.round!.id)) >= 1);
    assert.equal(await inRound(rcsB), true);
    assert.equal(await addUncaptured(first.round!.id), 0);

    // A run: start → done → a document → failed → stop.
    await recordEvent({ instanceId: inst, rcs: null, event: "start", detail: "filter: all", ext: "0.14.0" });
    await touchRun(inst);
    await recordEvent({ instanceId: inst, rcs: rcsA, event: "done", detail: "documents: done" });
    await countRunDocument(inst);
    await recordEvent({ instanceId: inst, rcs: rcsB, event: "failed", detail: "page did not become savable" });
    let [run] = await db.select().from(lbrCaptureRuns).where(eq(lbrCaptureRuns.instanceId, inst));
    assert.deepEqual([run.roundId, run.companiesDone, run.companiesFailed, run.documentsSaved, run.endedAt], [first.round!.id, 1, 1, 1, null]);
    assert.equal((await listRuns(500)).find((r: any) => r.id === run.id)?.state, "running");
    await recordEvent({ instanceId: inst, rcs: null, event: "stop", detail: "Stopped by you." });
    [run] = await db.select().from(lbrCaptureRuns).where(eq(lbrCaptureRuns.instanceId, inst));
    assert.equal(run.stopReason, "Stopped by you.");
    assert.ok(run.endedAt);
    // Starting again opens a new run; every event is a row with its run and round.
    await recordEvent({ instanceId: inst, rcs: null, event: "start" });
    assert.equal((await db.select().from(lbrCaptureRuns).where(eq(lbrCaptureRuns.instanceId, inst))).length, 2);
    const evs = await db.select().from(lbrCaptureEvents).where(eq(lbrCaptureEvents.instanceId, inst));
    assert.deepEqual(evs.map((e) => e.event), ["start", "done", "failed", "stop", "start"]);
    assert.ok(evs.every((e) => e.runId && e.roundId === first.round!.id));
    assert.equal((await activeRound())?.id, first.round!.id);
  } finally {
    await db.delete(lbrCaptureEvents).where(eq(lbrCaptureEvents.instanceId, inst));
    await db.delete(lbrCaptureRuns).where(eq(lbrCaptureRuns.instanceId, inst));
    if (rounds.length) await db.delete(lbrCaptureRounds).where(inArray(lbrCaptureRounds.id, rounds));
    if (made.length) {
      await db.delete(companyIdentifiers).where(inArray(companyIdentifiers.companyId, made));
      await db.delete(companies).where(inArray(companies.id, made));
    }
  }
});

test("a number LBR does not show is marked not found the second time, an hour apart", { skip: !ready && "engine database (with migration 0011) not reachable" }, async () => {
  const n = String(Date.now()).slice(-5);
  const gone = `B96${n}`;
  const captured = `B95${n}`;
  try {
    await db.insert(sourceRecords).values({ source: "rcs", externalId: captured, state: "found" });
    // First time: only recorded.
    assert.deepEqual(await recordNotShown(gone, "t"), { times: 1, marked: false });
    // Again within the same hour: still not proof.
    await recordNotShown(gone, "t");
    assert.equal((await db.select().from(sourceRecords).where(eq(sourceRecords.externalId, gone))).length, 0);
    // An hour later: marked not found (it leaves the work lists, which skip found / not_found numbers).
    await db.execute(sql`update ops.lbr_capture_events set at = at - interval '2 hours' where rcs = ${gone}`);
    assert.deepEqual(await recordNotShown(gone, "t"), { times: 2, marked: true });
    const [rec] = await db.select().from(sourceRecords).where(eq(sourceRecords.externalId, gone));
    assert.equal(rec.state, "not_found");
    // A company already captured is never marked this way.
    await recordNotShown(captured, "t");
    await db.execute(sql`update ops.lbr_capture_events set at = at - interval '2 hours' where rcs = ${captured}`);
    assert.equal((await recordNotShown(captured, "t")).marked, false);
    const [cap] = await db.select().from(sourceRecords).where(eq(sourceRecords.externalId, captured));
    assert.equal(cap.state, "found");
  } finally {
    await db.delete(lbrCaptureEvents).where(inArray(lbrCaptureEvents.rcs, [gone, captured]));
    await db.delete(sourceRecords).where(inArray(sourceRecords.externalId, [gone, captured]));
  }
});

test.after(() => pool.end());
