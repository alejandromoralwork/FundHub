/**
 * FILE: services/engine/test/holds.test.ts
 * WHAT IT TESTS: src/capture-holds.ts — several autopilot windows never get the same company, a window that
 *   lands on another's company is told so, holds expire when a window goes away, a left company cools down.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { COOLDOWN_MS, HOLD_MS, Holds } from "../src/capture-holds";

const clock = () => {
  let t = 1_000_000;
  return { now: () => t, add: (ms: number) => (t += ms) };
};

test("ten windows claiming at once get ten different companies", () => {
  const h = new Holds();
  const list = Array.from({ length: 30 }, (_, i) => `B${100 + i}`);
  const got = Array.from({ length: 10 }, (_, i) => h.claim(list, `w${i}`));
  assert.equal(new Set(got).size, 10);
  assert.equal(h.owners(), 10);
  // The 11th sees the first ten as busy.
  for (const r of got) assert.ok(h.busy("w10").has(r as string));
});

test("a window landing on another's company is told; the owner keeps it", () => {
  const h = new Holds();
  assert.equal(h.claim(["B1"], "a"), "B1");
  assert.equal(h.touch("B1", "b"), false);
  assert.equal(h.touch("B1", "a"), true);
  assert.ok(!h.heldByOther("B1", "a"));
});

test("after an engine restart (no holds) the first window to touch a company gets it", () => {
  const h = new Holds();
  assert.equal(h.touch("B7", "x"), true);
  assert.equal(h.touch("B7", "y"), false);
});

test("holds expire without heartbeat; heartbeat keeps them", () => {
  const c = clock();
  const h = new Holds(c.now);
  h.claim(["B1", "B2"], "a");
  h.touch("B2", "b");
  c.add(HOLD_MS - 1000);
  h.touch("B2", "b"); // heartbeat
  c.add(2000);
  assert.ok(!h.heldByOther("B1", "z"), "B1: no heartbeat, expired");
  assert.ok(h.heldByOther("B2", "z"), "B2: kept by heartbeat");
});

test("the company a window leaves cools down for everyone, then comes back", () => {
  const c = clock();
  const h = new Holds(c.now);
  h.claim(["B1", "B2", "B3"], "a"); // B1
  assert.equal(h.claim(["B1", "B2", "B3"], "a", "B1"), "B2"); // moves on, B1 cools down
  assert.equal(h.claim(["B1", "B2", "B3"], "b"), "B3");
  c.add(COOLDOWN_MS + 1);
  assert.ok(!h.heldByOther("B1", "b"));
});

test("document uploads without owner only renew, never take a company", () => {
  const h = new Holds();
  h.claim(["B1"], "a");
  assert.equal(h.touch("B1"), true);
  assert.equal(h.touch("B1", "b"), false, "still a's");
});
