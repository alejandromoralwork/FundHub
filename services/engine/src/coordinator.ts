/**
 * FILE: services/engine/src/coordinator.ts
 * PART: engine (capture server)
 * WHAT IT DOES: The coordinator of the browser-extension instances (one per LBR tab running the autopilot).
 *   The server is the only one that decides who works on which company:
 *   - every instance checks in (beat) every ~10 s: "I am <id>, my page shows company X";
 *   - an instance that finished asks next(): the server gives it the first company of the work list that no
 *     live instance has, and records it as that instance's company;
 *   - a company belongs to the live instance that has it. An instance not heard from for DEAD_MS is gone and its
 *     company is free again. If two instances show the same company (e.g. after a server restart), the first
 *     one keeps it and the other is told to move on (beat → mine: false);
 *   - the company an instance just finished stays out of the list for COOLDOWN_MS (its last uploads finish);
 *   - one switch stops every instance (Stop all, LBR access limit) until somebody presses Start.
 * WHERE IT RUNS: inside the capture server process (memory only: after a restart the instances re-register on
 *   their next beat, within seconds).
 */

/** Gone after this long without a beat (Chrome slows timers of hidden windows to ~1 per minute). */
export const DEAD_MS = 150_000;
export const COOLDOWN_MS = 10 * 60_000;

export type Instance = { id: string; rcs: string | null; since: number; lastSeen: number; done: number; state: string; filter: string };

/** Kind: class. Instances and their companies. `now` is injectable for tests. */
export class Coordinator {
  private instances = new Map<string, Instance>();
  private recent = new Map<string, number>(); // finished company → out of the list until
  stop: { reason: string; until: number } | null = null;

  constructor(private now: () => number = Date.now) {}

  /** Live instances (drops the silent ones). */
  live(): Instance[] {
    const t = this.now();
    for (const [id, i] of this.instances) if (t - i.lastSeen > DEAD_MS) this.instances.delete(id);
    for (const [rcs, until] of this.recent) if (until <= t) this.recent.delete(rcs);
    return [...this.instances.values()];
  }

  /** Companies `id` must not get: those of the other live instances, and the just-finished ones. */
  taken(id = ""): Set<string> {
    const alive = this.live(); // first: also drops expired cooldowns
    const out = new Set<string>(this.recent.keys());
    for (const i of alive) if (i.id !== id && i.rcs) out.add(i.rcs);
    return out;
  }

  private touch(id: string, patch: Partial<Instance> = {}): Instance {
    const t = this.now();
    const i = this.instances.get(id) ?? { id, rcs: null, since: t, lastSeen: t, done: 0, state: "idle", filter: "" };
    Object.assign(i, patch, { lastSeen: t });
    this.instances.set(id, i);
    return i;
  }

  /**
   * Check-in. `rcs` = the company the instance's page shows (null on other pages).
   * @returns mine: false when another live instance has that company (the asking one should move on).
   */
  beat(id: string, rcs: string | null, info: { state?: string; filter?: string } = {}): { mine: boolean } {
    const me = this.touch(id, { state: info.state ?? "idle", filter: info.filter ?? "" });
    if (!rcs) return { mine: true };
    const other = this.live().find((i) => i.id !== id && i.rcs === rcs);
    if (other) return { mine: false };
    me.rcs = rcs;
    return { mine: true };
  }

  /**
   * The instance finished `done` (or gave up on it) and wants its next company: the first candidate nobody has.
   * Synchronous, so two instances asking at the same moment never get the same company.
   */
  next(id: string, candidates: string[], done: string | null = null): string | null {
    if (done) this.recent.set(done, this.now() + COOLDOWN_MS);
    const me = this.touch(id, { state: "opening" });
    if (done) me.done++;
    const busy = this.taken(id);
    const pick = candidates.find((r) => r !== done && !busy.has(r)) ?? null;
    me.rcs = pick;
    return pick;
  }

  /** The instance stopped its autopilot: its company is free again. */
  leave(id: string) {
    this.instances.delete(id);
  }

  /** One switch for every instance (Stop all / LBR access limit); cleared by Start in any instance. */
  stopAll(reason: string, ms: number) {
    this.stop = { reason, until: this.now() + ms };
  }
  resume() {
    this.stop = null;
  }
  stopped(): string | null {
    if (this.stop && this.stop.until > this.now()) return this.stop.reason;
    this.stop = null;
    return null;
  }
}
