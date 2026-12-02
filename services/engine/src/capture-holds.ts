/**
 * FILE: services/engine/src/capture-holds.ts
 * PART: engine (capture server)
 * WHAT IT DOES: Who is working on which company, when several browser windows run the autopilot at once.
 *   - Each window (browser tab) has an `owner` id (the extension makes one per tab, kept across page loads).
 *   - claim(): picks the first company of the work list nobody holds and holds it for that owner, in one step.
 *   - A hold lasts HOLD_MS and is renewed by the window's heartbeat (every ~45 s) and by its page status,
 *     filings and document calls, so a closed / crashed window frees its company within minutes.
 *   - touch(): "this window has company X open". Tells whether X is held by another window (then the autopilot
 *     moves on). After a server restart (holds are in memory) the first window to touch X gets it.
 *   - When a window claims its next company, the one it leaves gets a short cooldown, so another window does
 *     not jump on it while its last uploads finish (it comes back later if it still needs work).
 * WHERE IT RUNS: inside the capture server process (memory only).
 */

export const HOLD_MS = 3 * 60_000;
export const COOLDOWN_MS = 10 * 60_000;

type Hold = { owner: string; until: number };

/** Kind: class. In-memory holds of the capture server. `now` is injectable for tests. */
export class Holds {
  private map = new Map<string, Hold>();
  constructor(private now: () => number = Date.now) {}

  private active(rcs: string): Hold | null {
    const h = this.map.get(rcs);
    if (!h) return null;
    if (h.until > this.now()) return h;
    this.map.delete(rcs);
    return null;
  }

  /** Is `rcs` taken by somebody else than `owner` (a cooldown counts as taken for everyone)? */
  heldByOther(rcs: string, owner = ""): boolean {
    const h = this.active(rcs);
    return !!h && (h.owner === "" || h.owner !== owner);
  }

  /** Companies `owner` must not get: held by other windows, or cooling down. */
  busy(owner = ""): Set<string> {
    const out = new Set<string>();
    for (const rcs of [...this.map.keys()]) if (this.heldByOther(rcs, owner)) out.add(rcs);
    return out;
  }

  /**
   * Window `owner` has `rcs` open (page status, heartbeat). Holds or renews it for that owner unless another
   * window holds it. Without an owner (older extension, document uploads): only renews an existing hold.
   * @returns true when this owner holds it now; false when another window does.
   */
  touch(rcs: string | null | undefined, owner = ""): boolean {
    if (!rcs) return true;
    const h = this.active(rcs);
    const until = this.now() + HOLD_MS;
    if (!owner) {
      if (h && h.owner) h.until = Math.max(h.until, until);
      else if (!h) this.map.set(rcs, { owner: "", until });
      return true;
    }
    if (h && h.owner && h.owner !== owner) return false;
    this.map.set(rcs, { owner, until });
    return true;
  }

  /** The owner moves on: what it held cools down (not handed to another window straight away). */
  release(owner: string, keep: string | null = null) {
    if (!owner) return;
    const until = this.now() + COOLDOWN_MS;
    for (const [rcs, h] of this.map) if (h.owner === owner && rcs !== keep) this.map.set(rcs, { owner: "", until });
  }

  /**
   * Picks the first candidate nobody else holds (and not `current`) and holds it for `owner`. Synchronous:
   * two windows asking at the same moment always get different companies.
   */
  claim(candidates: string[], owner: string, current: string | null = null): string | null {
    this.release(owner);
    const pick = candidates.find((r) => r !== current && !this.heldByOther(r, owner)) ?? null;
    if (pick) this.map.set(pick, { owner, until: this.now() + HOLD_MS });
    return pick;
  }

  /** Windows seen holding something (for the panel: "N windows working"). */
  owners(): number {
    const s = new Set<string>();
    for (const rcs of [...this.map.keys()]) {
      const h = this.active(rcs);
      if (h && h.owner) s.add(h.owner);
    }
    return s.size;
  }
}
