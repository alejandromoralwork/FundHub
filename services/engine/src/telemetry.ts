/**
 * FILE: services/engine/src/telemetry.ts
 * PART: engine (capture server)
 * WHAT IT DOES: Measures what makes LBR documents come faster, so the extension's timings can be tuned on data.
 *   - Every document click in the extension sends one TRACE: its timeline (certificate check shown / cleared,
 *     document request started, document arrived, nudges, second click, tab shown / hidden), the outcome, whether
 *     the tab was in the background, how many instances were running, and the ARM it ran with.
 *   - An ARM is one combination of timings (when to nudge, when to click again, when to reload). The server hands
 *     one to each company at random (POST /coord/next → `arm`), so arms are compared on the same mix of companies,
 *     hours and instances. Arms that leave an action out still record when it WOULD have happened ("nudge-skip",
 *     "reclick-skip"): the baseline that shows whether the action itself makes LBR respond, or LBR would have
 *     responded anyway.
 *   - summarize() turns traces into the comparison (GET /telemetry/summary).
 *   TELEMETRY_ARMS (env, e.g. "base" or "base,fast") limits the arms handed out — set it to the winner to stop the
 *   experiment.
 *   - Every PDF upload is timed on the server (UploadRow): how long its bytes took to arrive (the uplink of the PC
 *     running the browsers → VM; Caddy streams the body) and how long storing it took (the engine itself).
 * WHERE IT RUNS: inside the capture server; traces in <data>/engine/logs/docs-YYYY-MM-DD.jsonl, uploads in
 *   uploads-YYYY-MM-DD.jsonl.
 */

/** Kind: type alias. Timings of one arm (ms after the click, counted from the last sign of life). */
export type Arm = { name: string; nudgeMs: number; nudge: boolean; reclickMs: number; reclick: boolean; reloadMs: number };

/** Kind: constant. The arms being compared. "base" is the default (also for runs without the autopilot). */
export const ARMS: Arm[] = [
  { name: "base", nudgeMs: 3_500, nudge: true, reclickMs: 7_000, reclick: true, reloadMs: 14_000 },
  { name: "fast", nudgeMs: 2_000, nudge: true, reclickMs: 4_500, reclick: true, reloadMs: 10_000 },
  { name: "no-nudge", nudgeMs: 3_500, nudge: false, reclickMs: 7_000, reclick: true, reloadMs: 14_000 },
  { name: "no-reclick", nudgeMs: 3_500, nudge: true, reclickMs: 7_000, reclick: false, reloadMs: 14_000 },
];

/** Kind: function. The arms in play (TELEMETRY_ARMS limits them; unknown names are ignored; never empty). */
export function activeArms(env = process.env.TELEMETRY_ARMS): Arm[] {
  const want = (env ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const arms = want.length ? ARMS.filter((a) => want.includes(a.name)) : ARMS;
  return arms.length ? arms : [ARMS[0]];
}

/** Kind: function. One arm at random. */
export const pickArm = (rand = Math.random, arms = activeArms()) => arms[Math.floor(rand() * arms.length) % arms.length];

/** Kind: type alias. Timeline event kinds (ms since the click). */
export type TraceEventKind = "check-on" | "check-off" | "doc-start" | "arrived" | "nudge" | "nudge-skip" | "reclick" | "reclick-skip" | "visible" | "hidden";
/** Kind: type alias. One document click, as the extension reports it. */
export type DocTrace = {
  t: string; // server time (ISO)
  id: string; // instance
  rcs: string | null;
  filing: string | null;
  arm: string;
  ext: string;
  hidden: boolean; // tab in the background at the click
  instances: number;
  ms: number; // click → outcome
  outcome: "arrived" | "timeout" | "stalled" | "stopped";
  ev: [number, TraceEventKind][];
};

const KINDS = new Set<TraceEventKind>(["check-on", "check-off", "doc-start", "arrived", "nudge", "nudge-skip", "reclick", "reclick-skip", "visible", "hidden"]);
const OUTCOMES = new Set(["arrived", "timeout", "stalled", "stopped"]);

/** Kind: function. Cleans a trace sent by the extension (never trusts its shape). Null when unusable. */
export function cleanTrace(b: any, meta: { t: string; ext: string }): DocTrace | null {
  if (!b || typeof b !== "object" || !OUTCOMES.has(b.outcome)) return null;
  const ev: [number, TraceEventKind][] = Array.isArray(b.ev)
    ? b.ev
        .filter((e: any) => Array.isArray(e) && Number.isFinite(e[0]) && KINDS.has(e[1]))
        .slice(0, 200)
        .map((e: any) => [Math.max(0, Math.round(e[0])), e[1]])
    : [];
  return {
    t: meta.t,
    id: String(b.id ?? "").slice(0, 8),
    rcs: b.rcs ? String(b.rcs).slice(0, 12) : null,
    filing: b.filing ? String(b.filing).slice(0, 16) : null,
    arm: String(b.arm ?? "base").slice(0, 20),
    ext: meta.ext,
    hidden: !!b.hidden,
    instances: Math.max(0, Math.min(100, Number(b.instances) || 0)),
    ms: Math.max(0, Math.round(Number(b.ms) || 0)),
    outcome: b.outcome,
    ev,
  };
}

// ------------------------------------------------------------------ summary

const median = (xs: number[]) => quantile(xs, 0.5);
function quantile(xs: number[], q: number): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
}
const pct = (a: number, b: number) => (b ? Math.round((1000 * a) / b) / 10 : null);
const RESPONSE: TraceEventKind[] = ["check-on", "doc-start", "arrived"];
/** How soon after an action a response counts as "triggered by it". */
export const EFFECT_WINDOW_MS = 3_000;

/** Kind: function. Group statistics of a set of traces. */
function groupStats(ts: DocTrace[]) {
  const arrived = ts.filter((t) => t.outcome === "arrived");
  const checks: number[] = [];
  const firstResponse: number[] = [];
  for (const t of ts) {
    let on: number | null = null;
    for (const [ms, k] of t.ev) {
      if (k === "check-on" && on === null) on = ms;
      if (k === "check-off" && on !== null) checks.push(ms - on), (on = null);
    }
    const first = t.ev.find(([, k]) => RESPONSE.includes(k));
    if (first) firstResponse.push(first[0]);
  }
  return {
    clicks: ts.length,
    arrivedPct: pct(arrived.length, ts.length),
    stalledPct: pct(ts.filter((t) => t.outcome === "stalled").length, ts.length),
    timeoutPct: pct(ts.filter((t) => t.outcome === "timeout").length, ts.length),
    msToDocMedian: median(arrived.map((t) => t.ms)),
    msToDocP90: quantile(arrived.map((t) => t.ms), 0.9),
    checkShownPct: pct(ts.filter((t) => t.ev.some(([, k]) => k === "check-on")).length, ts.length),
    checkMsMedian: median(checks),
    checkMsP90: quantile(checks, 0.9),
    firstResponseMsMedian: median(firstResponse),
  };
}

/**
 * Kind: function. Did an action (or its skipped twin) get a response within EFFECT_WINDOW_MS? Compare "nudge" with
 * "nudge-skip": if both get the same rate, the nudge does not help — LBR answers anyway.
 */
function actionEffects(ts: DocTrace[]) {
  const out: Record<string, { n: number; respondedPct: number | null; arrivedPct: number | null }> = {};
  for (const kind of ["nudge", "nudge-skip", "reclick", "reclick-skip"] as const) {
    let n = 0;
    let responded = 0;
    let arrivedAfter = 0;
    for (const t of ts)
      for (const [ms, k] of t.ev) {
        if (k !== kind) continue;
        n++;
        if (t.ev.some(([m, r]) => RESPONSE.includes(r) && m > ms && m <= ms + EFFECT_WINDOW_MS)) responded++;
        if (t.outcome === "arrived" && t.ms >= ms) arrivedAfter++;
      }
    out[kind] = { n, respondedPct: pct(responded, n), arrivedPct: pct(arrivedAfter, n) };
  }
  return out;
}

/**
 * Kind: function. Throughput: documents per active instance-minute, by how many instances were running. An
 * instance-minute is active when the instance clicked a document in it.
 */
function throughput(ts: DocTrace[]) {
  const cells = new Map<string, { inst: number; docs: number }>();
  for (const t of ts) {
    const key = `${t.id}|${t.t.slice(0, 16)}`;
    const c = cells.get(key) ?? { inst: t.instances, docs: 0 };
    c.inst = Math.max(c.inst, t.instances);
    if (t.outcome === "arrived") c.docs++;
    cells.set(key, c);
  }
  const by = new Map<number, { minutes: number; docs: number; perMinuteAll: Set<string> }>();
  for (const [key, c] of cells) {
    const b = by.get(c.inst) ?? { minutes: 0, docs: 0, perMinuteAll: new Set<string>() };
    b.minutes++;
    b.docs += c.docs;
    b.perMinuteAll.add(key.split("|")[1]);
    by.set(c.inst, b);
  }
  return [...by.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([instances, b]) => ({
      instances,
      instanceMinutes: b.minutes,
      docsPerInstanceMinute: Math.round((100 * b.docs) / b.minutes) / 100,
      docsPerMinuteAllInstances: Math.round((100 * b.docs) / b.perMinuteAll.size) / 100,
    }));
}

/** Kind: function. The full comparison: overall, per arm, background vs visible tab, actions, throughput. */
export function summarize(ts: DocTrace[]) {
  const group = <K extends string>(key: (t: DocTrace) => K) => {
    const m = new Map<K, DocTrace[]>();
    for (const t of ts) m.set(key(t), [...(m.get(key(t)) ?? []), t]);
    return Object.fromEntries([...m.entries()].sort().map(([k, v]) => [k, { ...groupStats(v), actions: actionEffects(v) }]));
  };
  return {
    from: ts[0]?.t ?? null,
    to: ts[ts.length - 1]?.t ?? null,
    overall: { ...groupStats(ts), actions: actionEffects(ts) },
    byArm: group((t) => t.arm),
    byTab: group((t) => (t.hidden ? "background" : "visible")),
    byArmAndTab: group((t) => `${t.arm} / ${t.hidden ? "background" : "visible"}`),
    throughput: throughput(ts),
    notes: [
      "actions.X.respondedPct: share of X followed within 3 s by a certificate check, a document request or the document. Compare nudge vs nudge-skip and reclick vs reclick-skip: the skip rows are the same moments without the action.",
      "msToDoc: click → document in the page (arrived clicks only). checkMs: how long the certificate check stayed on screen.",
      "throughput: documents per active instance-minute by number of instances running; docsPerMinuteAllInstances is the total rate.",
    ],
  };
}

// ------------------------------------------------------------------ uploads (PC → VM)

/** Kind: type alias. One PDF upload as the capture server saw it. */
export type UploadRow = {
  t: string;
  /** The PDF's size. */
  bytes: number;
  /** Bytes that crossed the uplink (gzipped, extension 0.13+); bytes when absent. */
  wireBytes?: number;
  readMs: number;
  storeMs: number;
  ok: boolean;
  /** The upload lane (connection) of the extension's queue, e.g. "a" / "b" (0.13+). */
  lane?: string;
  /** How long the PDF waited in the browser's upload queue before its upload started (0.13+). */
  queuedMs?: number;
};

/**
 * Kind: function. Upload speed and engine time: is the uplink (or the engine) what limits the documents per
 * minute? Per minute: documents, MB, and the share of the minute some upload was arriving (busyPct near 100 =
 * the uplink is saturated).
 */
export function summarizeUploads(rows: UploadRow[]) {
  const wire = (r: UploadRow) => r.wireBytes ?? r.bytes;
  const kbpsOf = (rs: UploadRow[]) => rs.filter((r) => r.readMs > 0 && wire(r) > 50_000).map((r) => Math.round((wire(r) * 8) / r.readMs)); // kbit/s
  const kbps = kbpsOf(rows);
  const minutes = new Map<string, { docs: number; bytes: number; busy: [number, number][] }>();
  for (const r of rows) {
    const m = minutes.get(r.t.slice(0, 16)) ?? { docs: 0, bytes: 0, busy: [] };
    m.docs++;
    m.bytes += wire(r);
    const end = Date.parse(r.t);
    m.busy.push([end - r.readMs, end]);
    minutes.set(r.t.slice(0, 16), m);
  }
  const busyPct = (iv: [number, number][]) => {
    const s = [...iv].sort((a, b) => a[0] - b[0]);
    let total = 0;
    let [a, b] = s[0] ?? [0, 0];
    for (const [x, y] of s.slice(1)) {
      if (x > b) (total += b - a), ([a, b] = [x, y]);
      else b = Math.max(b, y);
    }
    total += b - a;
    return Math.min(100, Math.round(total / 600));
  };
  const perMinute = [...minutes.entries()].map(([m, v]) => ({ minute: m, docs: v.docs, mb: Math.round(v.bytes / 1e4) / 100, busyPct: busyPct(v.busy) }));
  return {
    uploads: rows.length,
    uploadKbitPerSecMedian: median(kbps),
    uploadKbitPerSecP10: quantile(kbps, 0.1),
    readMsMedian: median(rows.map((r) => r.readMs)),
    storeMsMedian: median(rows.map((r) => r.storeMs)),
    storeMsP90: quantile(rows.map((r) => r.storeMs), 0.9),
    docsPerMinuteMedian: median(perMinute.map((m) => m.docs)),
    mbPerMinuteMedian: median(perMinute.map((m) => m.mb)),
    uplinkBusyPctMedian: median(perMinute.map((m) => m.busyPct)),
    queuedMsMedian: median(rows.filter((r) => r.queuedMs != null).map((r) => r.queuedMs!)),
    gzipSavedPct: (() => {
      const z = rows.filter((r) => r.wireBytes != null);
      const b = z.reduce((a, r) => a + r.bytes, 0);
      return b ? Math.round((1 - z.reduce((a, r) => a + r.wireBytes!, 0) / b) * 1000) / 10 : null;
    })(),
    // Per lane (connection): if each lane keeps its speed while the lanes run together, one connection was the
    // limit (not the PC's uplink) — then more lanes (another port / host) mean more documents per minute.
    byLane: Object.fromEntries(
      [...new Set(rows.map((r) => r.lane ?? "-"))].map((l) => {
        const rs = rows.filter((r) => (r.lane ?? "-") === l);
        return [l, { uploads: rs.length, kbitPerSecMedian: median(kbpsOf(rs)), mb: Math.round(rs.reduce((a, r) => a + wire(r), 0) / 1e4) / 100 }];
      }),
    ),
    lastMinutes: perMinute.slice(-15),
    notes: "uploadKbitPerSec: per PDF over 50 kB, bytes on the wire. mb / mbPerMinute: bytes on the wire. uplinkBusyPct: share of each minute with an upload arriving — near 100 means the PC's uplink is the limit; low with few docs/minute means the browsers (LBR, pauses) are.",
  };
}
