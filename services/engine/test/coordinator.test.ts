/**
 * FILE: services/engine/test/coordinator.test.ts
 * WHAT IT TESTS: src/coordinator.ts — the server coordinating many extension instances: different companies for
 *   everybody, "another instance has it" on collisions, silent instances dropped, finished companies cooled down,
 *   one stop switch for all.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { COOLDOWN_MS, Coordinator, DEAD_MS } from "../src/coordinator";

const clock = () => {
  let t = 1_000_000;
  return { now: () => t, add: (ms: number) => (t += ms) };
};
const list = Array.from({ length: 40 }, (_, i) => `B${100 + i}`);

test("ten instances asking at once get ten different companies", () => {
  const c = new Coordinator();
  const got = Array.from({ length: 10 }, (_, i) => c.next(`i${i}`, list));
  assert.equal(new Set(got).size, 10);
  assert.equal(c.live().length, 10);
  for (const r of got) assert.ok(c.taken("i10").has(r as string));
});

test("two instances on the same company: the first keeps it, the second is told to move on", () => {
  const c = new Coordinator();
  assert.deepEqual(c.beat("a", "B1"), { mine: true });
  assert.deepEqual(c.beat("b", "B1"), { mine: false });
  assert.deepEqual(c.beat("a", "B1"), { mine: true });
});

test("a silent instance is dropped and its company is free again", () => {
  const k = clock();
  const c = new Coordinator(k.now);
  c.next("a", ["B1"]);
  k.add(DEAD_MS + 1);
  assert.equal(c.next("b", ["B1"]), "B1");
  assert.equal(c.live().length, 1);
});

test("beats keep an instance alive", () => {
  const k = clock();
  const c = new Coordinator(k.now);
  c.next("a", ["B1", "B2"]);
  k.add(DEAD_MS - 1000);
  c.beat("a", "B1");
  k.add(DEAD_MS - 1000);
  assert.equal(c.next("b", ["B1", "B2"]), "B2");
});

test("the finished company cools down, then comes back", () => {
  const k = clock();
  const c = new Coordinator(k.now);
  c.next("a", ["B1", "B2", "B3"]); // B1
  assert.equal(c.next("a", ["B1", "B2", "B3"], "B1"), "B2");
  assert.equal(c.next("b", ["B1", "B2", "B3"]), "B3");
  k.add(COOLDOWN_MS + 1);
  assert.equal(c.next("b", ["B1", "B2", "B3"], "B3"), "B1");
});

test("leave frees the company; stop switch for all until resumed", () => {
  const c = new Coordinator();
  c.next("a", ["B1"]);
  c.leave("a");
  assert.equal(c.next("b", ["B1"]), "B1");
  c.stopAll("limit", 60_000);
  assert.equal(c.stopped(), "limit");
  c.resume();
  assert.equal(c.stopped(), null);
});
