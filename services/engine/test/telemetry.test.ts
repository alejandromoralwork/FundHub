/**
 * FILE: services/engine/test/telemetry.test.ts
 * WHAT IT TESTS: document-click telemetry (src/telemetry.ts): arms handed out, traces cleaned, the summary
 *   (outcomes, times, action effects against their skipped twins, throughput).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { activeArms, ARMS, cleanTrace, pickArm, summarize, summarizeUploads, type DocTrace } from "../src/telemetry";

test("arms: all by default, TELEMETRY_ARMS limits them, never empty", () => {
  assert.equal(activeArms("").length, ARMS.length);
  assert.deepEqual(activeArms("base").map((a) => a.name), ["base"]);
  assert.deepEqual(activeArms("fast, no-nudge").map((a) => a.name), ["fast", "no-nudge"]);
  assert.deepEqual(activeArms("nonsense").map((a) => a.name), ["base"]);
  assert.equal(pickArm(() => 0.99, activeArms("base,fast")).name, "fast");
  assert.equal(pickArm(() => 0, activeArms("base,fast")).name, "base");
});

test("traces: the extension's payload is cleaned", () => {
  const meta = { t: "2026-12-03T14:00:00.000Z", ext: "0.12.0" };
  assert.equal(cleanTrace({ outcome: "weird" }, meta), null);
  const t = cleanTrace({ id: "abcdef123456", rcs: "B1", outcome: "arrived", ms: 4200.4, ev: [[100, "check-on"], [900, "check-off"], [5, "bogus"], ["x", "nudge"]], hidden: 1, instances: 5 }, meta)!;
  assert.equal(t.id, "abcdef12");
  assert.equal(t.ms, 4200);
  assert.equal(t.arm, "base");
  assert.equal(t.hidden, true);
  assert.deepEqual(t.ev, [
    [100, "check-on"],
    [900, "check-off"],
  ]);
});

test("summary: outcomes, check times, and actions against their skipped twins", () => {
  const mk = (p: Partial<DocTrace>): DocTrace => ({ t: "2026-12-03T14:00:10.000Z", id: "a", rcs: "B1", filing: "L1", arm: "base", ext: "", hidden: false, instances: 2, ms: 3000, outcome: "arrived", ev: [], ...p });
  const ts = [
    // nudge at 3.5 s → check at 4 s → document: the nudge "responded".
    mk({ ms: 6000, ev: [[3500, "nudge"], [4000, "check-on"], [5000, "check-off"], [5200, "doc-start"], [6000, "arrived"]] }),
    // nudge with nothing after it, then stalled.
    mk({ outcome: "stalled", ms: 14000, ev: [[3500, "nudge"], [7000, "reclick"]] }),
    // no-nudge arm: the skipped nudge at 3.5 s, nothing within 3 s, the document much later.
    mk({ arm: "no-nudge", hidden: true, ms: 12000, ev: [[3500, "nudge-skip"], [11000, "doc-start"], [12000, "arrived"]] }),
    mk({ id: "b", t: "2026-12-03T14:01:10.000Z", instances: 3, ms: 2000, ev: [[1000, "doc-start"], [2000, "arrived"]] }),
  ];
  const s = summarize(ts);
  assert.equal(s.overall.clicks, 4);
  assert.equal(s.overall.arrivedPct, 75);
  assert.equal(s.overall.stalledPct, 25);
  assert.equal(s.overall.checkMsMedian, 1000);
  assert.equal(s.overall.actions.nudge.n, 2);
  assert.equal(s.overall.actions.nudge.respondedPct, 50);
  assert.equal(s.overall.actions["nudge-skip"].respondedPct, 0);
  assert.equal(s.overall.actions.reclick.respondedPct, 0);
  assert.equal(s.byArm["no-nudge"].clicks, 1);
  assert.equal(s.byTab.background.clicks, 1);
  assert.deepEqual(
    s.throughput.map((r) => [r.instances, r.instanceMinutes]),
    [
      [2, 1],
      [3, 1],
    ],
  );
});

test("uploads: speed, engine time and how busy the uplink was", () => {
  const rows = [
    { t: "2026-12-03T14:00:10.000Z", bytes: 1_000_000, readMs: 2000, storeMs: 50, ok: true }, // 4000 kbit/s
    { t: "2026-12-03T14:00:11.000Z", bytes: 500_000, readMs: 2000, storeMs: 70, ok: true }, // overlaps: 08–11 s busy
    { t: "2026-12-03T14:00:40.000Z", bytes: 250_000, readMs: 3000, storeMs: 30, ok: true },
  ];
  const s = summarizeUploads(rows);
  assert.equal(s.uploads, 3);
  assert.equal(s.storeMsMedian, 50);
  assert.equal(s.uploadKbitPerSecMedian, 2000);
  assert.equal(s.lastMinutes[0].docs, 3);
  assert.equal(s.lastMinutes[0].busyPct, 10); // 3 s + 3 s of 60 s
});

test("uploads: gzip bytes on the wire, lanes and browser queue time (extension 0.13+)", () => {
  const rows = [
    { t: "2026-12-03T15:00:10.000Z", bytes: 1_000_000, wireBytes: 900_000, readMs: 1800, storeMs: 40, ok: true, lane: "a", queuedMs: 4000 }, // 4000 kbit/s
    { t: "2026-12-03T15:00:12.000Z", bytes: 1_000_000, wireBytes: 900_000, readMs: 3600, storeMs: 40, ok: true, lane: "b", queuedMs: 6000 }, // 2000 kbit/s
    { t: "2026-12-03T15:00:20.000Z", bytes: 400_000, readMs: 1000, storeMs: 40, ok: true }, // older extension: no lane
  ];
  const s = summarizeUploads(rows);
  assert.equal(s.gzipSavedPct, 10);
  assert.equal(s.queuedMsMedian, 6000); // nearest rank
  assert.equal(s.byLane.a.kbitPerSecMedian, 4000);
  assert.equal(s.byLane.b.kbitPerSecMedian, 2000);
  assert.equal(s.byLane["-"].uploads, 1);
  assert.equal(s.lastMinutes[0].mb, 2.2); // on the wire: 0.9 + 0.9 + 0.4
});
