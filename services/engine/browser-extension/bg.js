/*
 * FILE: services/engine/browser-extension/bg.js   (extension background service worker)
 * WHAT IT DOES: relays what content.js / the popup need to and from the FundHub engine
 *   (`engine capture-server`): page captures, documents, the work list ("queue"),
 *   progress numbers, a company's status. It also handles the "open next company" shortcut (Alt+Shift+N):
 *   one keypress = you ask for the next company, it opens in the current LBR tab.
 *   Engine address and token come from the popup's Connection card (chrome.storage.local `engineUrl`,
 *   `engineToken`): the Azure VM (https://…/engine, token required) or a local receiver (http://127.0.0.1:4477).
 *   Search sweep: "open next search" (button or Alt+Shift+S) opens the next planned LBR search in the current tab,
 *   ONE search per click — exactly what typing it in LBR's search box does. Nothing runs on a timer.
 */
const DEFAULT_ENGINE = "https://alejandro-code.centralindia.cloudapp.azure.com/engine";
const SEARCH = (term) => "https://www.lbr.lu/mjrcs-web-front/consult-search-list?search=" + encodeURIComponent(term);
const COMPANY = (rcs) => "https://www.lbr.lu/mjrcs-web-front/consult-company/" + encodeURIComponent(rcs) + "?tab=deposit";

/** The engine address (no trailing slash) and its token, from the popup's Connection card. */
async function engine() {
  const { engineUrl, engineToken } = await chrome.storage.local.get({ engineUrl: DEFAULT_ENGINE, engineToken: "" });
  return { base: String(engineUrl || DEFAULT_ENGINE).replace(/\/+$/, ""), token: String(engineToken || "").trim() };
}

async function call(path, body) {
  const { base, token } = await engine();
  // The engine records which extension version sent each capture (capture files keep it for re-imports).
  const headers = { "X-FundHub-Ext": chrome.runtime.getManifest().version };
  if (token) headers.Authorization = "Bearer " + token;
  if (body) headers["Content-Type"] = "application/json";
  // Every failure carries a `code` so the popup can say what to do: offline | down | token | notengine | toolarge.
  let res;
  try {
    res = await fetch(base + path, body ? { method: "POST", headers, body: JSON.stringify(body) } : { headers });
  } catch (err) {
    return { ok: false, code: "offline", error: "Cannot reach the engine at " + base + " — is the VM on?" };
  }
  if (res.status === 401) return { ok: false, code: "token", error: "Engine token missing or wrong — set it in the popup (Settings)" };
  // Caddy answers 502/503/504 when nothing listens on 127.0.0.1:4477.
  if (res.status === 502 || res.status === 503 || res.status === 504)
    return { ok: false, code: "down", error: "The capture server on the VM is not running — start it (code-server: Run Task → Capture server: start)" };
  if (res.status === 413) return { ok: false, code: "toolarge", error: "Too large for the engine proxy (" + res.status + ")" };
  if (res.status === 408) return { ok: false, code: "timeout", error: "Upload timed out (slow connection) — it is retried" };
  const ct = res.headers.get("content-type") || "";
  if (!ct.includes("application/json")) return { ok: false, code: "notengine", error: "Not a FundHub engine at " + base + " (HTTP " + res.status + ")" };
  return res.json();
}

// ---------------------------------------------------------------- document upload queue (all tabs share it)
// The PC → VM uplink, not LBR, sets the pace of the documents (docs/lbr-capture-system.md §7: LBR answers a click
// in ~1.2 s; one upload of 0.6 MB takes many seconds over the single long-distance connection). So the tabs no longer
// wait for their uploads: a PDF is handed to this queue (kept in IndexedDB, so a service-worker restart loses
// nothing) and the tab clicks the next document at once. The queue uploads several at a time, gzipped, spread over
// LANES (separate TCP connections: Chrome keeps credentialed and uncredentialed requests on different connections,
// and another address — e.g. an HTTP/1.1 port, popup storage `uploadBases` — adds more). Tabs only pause while the
// queue is full (QUEUE_MAX_BYTES / QUEUE_MAX_ITEMS): back-pressure without piling up uploads that time out.
const QUEUE_MAX_BYTES = 30_000_000;
const QUEUE_MAX_ITEMS = 60;
/**
 * Uploads at once per lane. On the engine address (HTTP/2: every upload of a lane shares one connection) 2 keep that
 * connection busy. On an extra address that speaks HTTP/1.1 (e.g. the VM's port 8443) each upload gets its own
 * connection, up to Chrome's 6 per host:port — so 6 uploads at once mean 6 parallel connections.
 */
const PER_LANE = 2;
const PER_EXTRA_LANE = 6;
const queue = []; // { id, meta, body: ArrayBuffer, gz, at, tabId, tries }
let active = 0;
const inFlight = new Set(); // items uploading now
const retrying = new Set(); // items waiting to be tried again
const laneBusy = new Map(); // lane name → uploads running
let seq = 0;

const idb = new Promise((resolve, reject) => {
  const r = indexedDB.open("fundhub-uploads", 1);
  r.onupgradeneeded = () => r.result.createObjectStore("q", { keyPath: "id" });
  r.onsuccess = () => resolve(r.result);
  r.onerror = () => reject(r.error);
});
const idbDo = async (mode, fn) => {
  const db = await idb;
  return new Promise((resolve, reject) => {
    const tx = db.transaction("q", mode);
    const out = fn(tx.objectStore("q"));
    tx.oncomplete = () => resolve(out && "result" in out ? out.result : undefined);
    tx.onerror = () => reject(tx.error);
  });
};

/** The upload lanes: the engine address on two connections, plus any extra address set in storage (uploadBases). */
async function lanes() {
  const { base } = await engine();
  const { uploadBases, uploadLanes } = await chrome.storage.local.get({ uploadBases: [], uploadLanes: 2 });
  const out = [{ name: "a", base, credentials: "omit", slots: PER_LANE }];
  if (Number(uploadLanes) !== 1) out.push({ name: "b", base, credentials: "include", slots: PER_LANE });
  (Array.isArray(uploadBases) ? uploadBases : [])
    .map((b) => String(b || "").trim().replace(/\/+$/, ""))
    .filter((b) => /^https?:\/\//.test(b))
    .forEach((b, i) => out.push({ name: "x" + (i + 1), base: b, credentials: "omit", slots: PER_EXTRA_LANE }));
  return out;
}

const queueBytes = () => queue.reduce((a, q) => a + q.body.byteLength, 0);
const queueState = () => ({ pending: queue.length + active + retrying.size, pendingBytes: queueBytes(), full: queue.length >= QUEUE_MAX_ITEMS || queueBytes() >= QUEUE_MAX_BYTES });

async function gzip(bytes) {
  try {
    return { body: await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer(), gz: true };
  } catch (_) {
    return { body: bytes.buffer, gz: false };
  }
}

/** Takes a PDF from a tab: stored, queued, answered at once. */
async function enqueueDocument(p, tabId) {
  const bin = atob(p.data);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const { body, gz } = await gzip(bytes);
  const item = { id: Date.now() + "-" + seq++, meta: { url: p.url || "", filingNumber: p.filingNumber || null, rcs: p.rcs || null, inst: p.inst || "", size: bytes.length }, body, gz, at: Date.now(), tabId: tabId ?? null, tries: 0 };
  await idbDo("readwrite", (st) => st.put(item)).catch(() => {}); // persistence is best effort
  queue.push(item);
  pump();
  return { ok: true, queued: true, ...queueState() };
}

/** One upload over one lane. @returns the engine's answer, or { ok: false, code, retry: true } for a passing failure. */
async function uploadOnce(item, lane) {
  const q = new URLSearchParams({ url: item.meta.url, lane: lane.name, qms: String(Date.now() - item.at) });
  if (item.meta.filingNumber) q.set("filing", item.meta.filingNumber);
  if (item.meta.rcs) q.set("rcs", item.meta.rcs);
  if (item.meta.inst) q.set("inst", item.meta.inst); // the run it belongs to (ops.lbr_capture_runs)
  const { token } = await engine();
  const headers = { "Content-Type": "application/pdf", "X-FundHub-Ext": chrome.runtime.getManifest().version };
  if (item.gz) headers["Content-Encoding"] = "gzip";
  if (token) headers.Authorization = "Bearer " + token;
  try {
    const res = await fetch(lane.base + "/document?" + q, { method: "POST", headers, body: item.body, credentials: lane.credentials });
    if (res.status === 408 || res.status === 502 || res.status === 503 || res.status === 504)
      return { ok: false, retry: true, code: res.status === 408 ? "timeout" : "down", error: "Upload failed (HTTP " + res.status + ")" };
    if (res.status === 401) return { ok: false, retry: true, code: "token", error: "Engine token missing or wrong — set it in the popup (Settings)" };
    if (res.status === 413) return { ok: false, code: "toolarge", error: "Document too large for the engine (over 20 MB)" };
    const ct = res.headers.get("content-type") || "";
    if (!ct.includes("application/json")) return { ok: false, retry: true, code: "notengine", error: "Not a FundHub engine at " + lane.base + " (HTTP " + res.status + ")" };
    return res.json();
  } catch (err) {
    return { ok: false, retry: true, code: "offline", error: "Cannot reach the engine at " + lane.base };
  }
}

let pumping = false;
async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    const ls = await lanes();
    const free = (l) => l.slots - (laneBusy.get(l.name) || 0);
    while (queue.length && ls.some((l) => free(l) > 0)) {
      // The lane with the most free slots (the HTTP/1.1 lane, with its 6, takes most of the load).
      const lane = ls.reduce((a, b) => (free(b) > free(a) ? b : a));
      const item = queue.shift();
      active++;
      laneBusy.set(lane.name, (laneBusy.get(lane.name) || 0) + 1);
      inFlight.add(item);
      runUpload(item, lane).finally(() => {
        inFlight.delete(item);
        active--;
        laneBusy.set(lane.name, laneBusy.get(lane.name) - 1);
        pump();
      });
    }
  } finally {
    pumping = false;
  }
  keepAlive();
}

async function runUpload(item, lane) {
  const r = await uploadOnce(item, lane);
  if (!r.ok && r.retry) {
    // Engine down, network drop, timeout: keep the PDF and try again later (3 s, 10 s, 30 s, then every 60 s).
    item.tries++;
    const wait = [3000, 10000, 30000][item.tries - 1] || 60000;
    if (item.tries === 4) coordLog(item, "upload-retry", `${item.meta.filingNumber || "document"}: ${r.error} — still retrying every 60 s`);
    retrying.add(item);
    setTimeout(() => {
      retrying.delete(item);
      queue.unshift(item);
      pump();
    }, wait);
    return;
  }
  await idbDo("readwrite", (st) => st.delete(item.id)).catch(() => {});
  if (r.ok) {
    docs++;
    badge();
  } else coordLog(item, "upload-failed", `${item.meta.filingNumber || "document"}: ${r.error || "refused"}`);
  // Tell the tab (if it is still there) so its panel counts the document.
  if (item.tabId != null) chrome.tabs.sendMessage(item.tabId, { type: "upload-done", filingNumber: item.meta.filingNumber, rcs: item.meta.rcs, result: r, pending: queueState().pending }).catch(() => {});
}

/** A failed upload in the run log (GET /coord/log): such documents come back later with the work-list filter `docs`. */
async function coordLog(item, event, detail) {
  const k = item.tabId != null ? "tab:" + item.tabId : null;
  const state = k ? (await chrome.storage.session.get(k))[k] || {} : {};
  call("/coord/log", { id: state.iid || "", rcs: item.meta.rcs, event, detail: String(detail).slice(0, 300) }).catch(() => {});
}

// A service worker that sits idle is stopped by Chrome: while uploads are pending, an API call every 20 s keeps it up.
let keepAliveTimer = null;
function keepAlive() {
  if (keepAliveTimer || !(queue.length || active)) return;
  keepAliveTimer = setInterval(() => {
    if (!(queue.length || active)) return clearInterval(keepAliveTimer), (keepAliveTimer = null);
    chrome.runtime.getPlatformInfo(() => {});
  }, 20_000);
}

// Started again (browser restart, worker stopped): upload what was still queued.
idbDo("readonly", (st) => st.getAll())
  .then((items) => {
    for (const it of (items || []).sort((a, b) => a.at - b.at)) if (!queue.some((q) => q.id === it.id)) queue.push({ ...it, tries: 0 });
    pump();
  })
  .catch(() => {});

/** Opens a URL in the active tab if it is an LBR tab, otherwise in a new tab. */
async function openLbr(url) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab && /^https:\/\/www\.lbr\.lu\//.test(tab.url || "")) await chrome.tabs.update(tab.id, { url });
  else await chrome.tabs.create({ url });
}
const openCompany = (rcs) => openLbr(COMPANY(rcs));

/** Opens the search of one sweep word (its results list). Remembered for the panel. */
async function openSweepItem(item) {
  await chrome.storage.local.set({ lastSweepOpen: { term: item.term, at: Date.now() } });
  await openLbr(SEARCH(item.term));
}

/** Badge: documents saved in this browser session. */
let docs = 0;
const badge = () => {
  chrome.action.setBadgeBackgroundColor({ color: "#0b2a4a" });
  chrome.action.setBadgeText({ text: docs ? String(docs) : "" });
};

// ---------------------------------------------------------------- per-tab run state (chrome.storage.session)
const tabKey = (sender) => (sender && sender.tab && sender.tab.id != null ? "tab:" + sender.tab.id : null);
// ---------------------------------------------------------------- tab turns for LBR's certificate check
// The check often completes only in the visible tab. Tabs stuck on it in the background queue up per window;
// one at a time is made the active tab of its window (the window is never focused / raised), until its check
// clears (focus-done) or FOCUS_TURN_MS passes; then the next one. Tabs re-ask every 3 s while still stuck.
const FOCUS_TURN_MS = 25_000;
const turns = new Map(); // windowId → { holder: tabId | null, since: ms, queue: tabId[] }
async function nextTurn(windowId) {
  const w = turns.get(windowId);
  if (!w || (w.holder != null && Date.now() - w.since < FOCUS_TURN_MS)) return;
  w.holder = null;
  while (w.queue.length) {
    const id = w.queue.shift();
    try {
      await chrome.tabs.update(id, { active: true });
      w.holder = id;
      w.since = Date.now();
      setTimeout(() => nextTurn(windowId), FOCUS_TURN_MS + 500);
      return;
    } catch (_) {
      /* tab closed: try the next one */
    }
  }
}
function needFocus(tab) {
  const w = turns.get(tab.windowId) || { holder: null, since: 0, queue: [] };
  turns.set(tab.windowId, w);
  if (w.holder !== tab.id && !w.queue.includes(tab.id)) w.queue.push(tab.id);
  nextTurn(tab.windowId);
}
function focusDone(tab) {
  const w = turns.get(tab.windowId);
  if (!w) return;
  w.queue = w.queue.filter((id) => id !== tab.id);
  if (w.holder === tab.id) {
    w.holder = null;
    nextTurn(tab.windowId);
  }
}
chrome.tabs.onRemoved.addListener((id, info) => {
  chrome.storage.session.remove("tab:" + id);
  const w = turns.get(info.windowId);
  if (w) {
    w.queue = w.queue.filter((t) => t !== id);
    if (w.holder === id) (w.holder = null), nextTurn(info.windowId);
  }
});
// ---------------------------------------------------------------- autopilot tab thrown off a company page
// LBR sometimes answers a company it cannot show with a redirect to its home page (www.lbr.lu/…), where content.js
// does not run (or has nothing to do), so the run would hang there. bg.js watches the autopilot tabs: one that
// stays on an LBR page that is not a company page, a search list or the access-limit page for REDIRECT_WAIT_MS
// skips the company it was sent to (tab state `autopilot.target`) and opens the next one from the coordinator.
// After REDIRECT_MAX of these in a row (logged out of LBR?) the run stops.
const REDIRECT_WAIT_MS = 8_000;
const REDIRECT_MAX = 5;
const offCompanyPage = (url) =>
  /^https:\/\/(www\.)?lbr\.lu(\/|$)/i.test(url || "") && !/consult-company\/|consult-search-list|AccessLimitation/i.test(url || "");
const redirectTimers = new Map(); // tabId → timer
chrome.tabs.onUpdated.addListener((tabId, info, t) => {
  if (info.status !== "complete" && !info.url) return;
  clearTimeout(redirectTimers.get(tabId));
  redirectTimers.delete(tabId);
  if (!offCompanyPage(t.url)) return;
  redirectTimers.set(tabId, setTimeout(() => redirectedTab(tabId).catch(() => {}), REDIRECT_WAIT_MS));
});

async function redirectedTab(tabId, attempt = 0) {
  redirectTimers.delete(tabId);
  const t = await chrome.tabs.get(tabId).catch(() => null);
  if (!t || !offCompanyPage(t.url)) return; // moved on meanwhile
  const k = "tab:" + tabId;
  const state = (await chrome.storage.session.get(k))[k] || {};
  const ap = state.autopilot || {};
  if (!ap.on) return;
  // LBR's certificate check or access limit on this page: not a redirect, content.js handles those.
  const page = await chrome.tabs.sendMessage(tabId, { type: "page-state" }).catch(() => null); // null: no content.js there (home page)
  if (page && page.limit) return;
  if (page && (page.check || page.busy)) {
    redirectTimers.set(tabId, setTimeout(() => redirectedTab(tabId, attempt).catch(() => {}), REDIRECT_WAIT_MS));
    return;
  }
  const save =(patch) => chrome.storage.session.set({ [k]: { ...state, autopilot: { ...ap, ...patch } } });
  const id = state.iid || "";
  const target = ap.target || null;
  const redirects = (ap.redirects || 0) + (attempt ? 0 : 1);
  const log = (event, detail) => call("/coord/log", { id, rcs: target, event, detail }).catch(() => {});
  if (!attempt) log("redirect", `LBR sent the tab to ${String(t.url).slice(0, 120)} instead of the company (${redirects} in a row) — moving on`);
  if (redirects >= REDIRECT_MAX) {
    const reason = `LBR sent ${redirects} companies in a row to its home page (logged out of LBR?). Check LBR in this tab, then press Start.`;
    await save({ on: false, reason, redirects: 0 });
    call("/coord/leave", { id }).catch(() => {});
    return log("stop", reason);
  }
  // Home page (not the login page): LBR may not show this number at all. The engine marks it not found after the
  // second time, at least an hour apart (it then leaves the lists for good); the login page only means the session ended.
  const home = !/\/login/i.test(String(t.url || ""));
  const discovery = ap.mode === "discovery";
  if (target && !attempt && !discovery) await call("/skip", { rcs: target, ...(home ? { reason: "home", id } : {}) }).catch(() => {});
  // Discovery: a search LBR answered with its home page — skip that word (the popup's "Reset skipped" brings it back).
  if (discovery && ap.term && !attempt) await call("/sweep/skip", { term: ap.term }).catch(() => {});
  const c = await call("/coord/next", { id, done: target, filter: ap.filter || "", ...(discovery ? { mode: "discovery" } : {}) }).catch(() => null);
  if (!c || !c.ok) {
    if (c && c.code === "token") return save({ on: false, reason: c.error, redirects });
    // Engine not reachable: try again (up to ~10 min), the tab stays where it is meanwhile.
    if (attempt < 20) redirectTimers.set(tabId, setTimeout(() => redirectedTab(tabId, attempt + 1).catch(() => {}), 30_000));
    return save({ redirects });
  }
  if (c.stop) return save({ on: false, reason: c.stop, redirects: 0 });
  if (discovery) {
    if (!c.term) return save({ on: false, reason: "no search left to run.", redirects: 0 });
    await save({ term: c.term, redirects });
    if (c.waitMs > 0) await new Promise((r) => setTimeout(r, c.waitMs));
    return chrome.tabs.update(tabId, { url: SEARCH(c.term) });
  }
  if (!c.rcs) {
    call("/coord/leave", { id }).catch(() => {});
    return save({ on: false, reason: "the work list is empty.", redirects: 0 });
  }
  await save({ target: c.rcs, redirects, arm: c.arm || null });
  if (c.waitMs > 0) await new Promise((r) => setTimeout(r, c.waitMs));
  await chrome.tabs.update(tabId, { url: COMPANY(c.rcs) });
}

// 0.9.1: the run state moved from chrome.storage.local (shared by all tabs) to per-tab session state.
// 0.14: the "Also save every PDF" switch (autoDocs) is gone: the kept filing types are a fixed list.
chrome.runtime.onInstalled.addListener(() => chrome.storage.local.remove(["autopilot", "bulkResume", "reloads", "autoDocs"]));

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  (async () => {
    try {
      switch (msg.type) {
        case "capture":
          return reply(await call("/capture", msg.payload));
        case "document":
          return reply(await enqueueDocument(msg.payload, sender.tab && sender.tab.id));
        // Tabs ask before each document click: pause while the upload queue is full.
        case "upload-status":
          return reply({ ok: true, ...queueState() });
        // Filings of a company still waiting in the queue (a reloaded page must not request them again).
        case "queued-filings":
          return reply({ ok: true, filings: [...queue, ...inFlight, ...retrying].filter((q) => q.meta.rcs === msg.rcs && q.meta.filingNumber).map((q) => q.meta.filingNumber) });
        case "filings":
          return reply(await call("/filings?rcs=" + encodeURIComponent(msg.rcs)));
        case "next":
          return reply(await call("/next"));
        case "queue":
          return reply(await call(`/queue?n=${msg.n || 10}&filter=${encodeURIComponent(msg.filter || "")}&id=${encodeURIComponent(msg.id || "")}`));
        // Coordination of the instances by the engine (see services/engine/src/coordinator.ts).
        case "need-focus":
          if (sender.tab) needFocus(sender.tab);
          return reply({ ok: true });
        case "focus-done":
          if (sender.tab) focusDone(sender.tab);
          return reply({ ok: true });
        case "coord-beat":
          return reply(await call("/coord/beat", { id: msg.id, rcs: msg.rcs || null, state: msg.state || "", filter: msg.filter || "" }));
        case "coord-next":
          return reply(await call("/coord/next", { id: msg.id, done: msg.done || null, filter: msg.filter || "", ...(msg.mode ? { mode: msg.mode } : {}) }));
        case "coord-leave":
          return reply(await call("/coord/leave", { id: msg.id }));
        case "coord-log":
          return reply(await call("/coord/log", { id: msg.id, rcs: msg.rcs || null, event: msg.event, detail: msg.detail || "" }));
        // One trace per document click (services/engine/src/telemetry.ts).
        case "doc-trace":
          return reply(await call("/telemetry/doc", msg.payload || {}));
        case "coord-stop":
          return reply(await call("/coord/stop", { reason: msg.reason || "" }));
        case "coord-resume":
          return reply(await call("/coord/resume", {}));
        case "stats":
          return reply(await call("/stats"));
        // Per-tab run state (autopilot, document-run resume, reload counter): each window runs on its own.
        case "tab-get": {
          const k = tabKey(sender);
          return reply({ ok: true, state: k ? (await chrome.storage.session.get(k))[k] || {} : {} });
        }
        case "tab-set": {
          const k = tabKey(sender);
          if (!k) return reply({ ok: false, error: "not a tab" });
          const state = { ...((await chrome.storage.session.get(k))[k] || {}), ...msg.patch };
          for (const [f, v] of Object.entries(msg.patch || {})) if (v === null) delete state[f];
          await chrome.storage.session.set({ [k]: state });
          return reply({ ok: true });
        }
        case "engine-info": {
          const { base, token } = await engine();
          return reply({ ok: true, base, hasToken: !!token });
        }
        case "company":
          return reply(await call("/company?rcs=" + encodeURIComponent(msg.rcs)));
        case "skip":
          return reply(await call("/skip", { rcs: msg.rcs }));
        // Capture rounds ("loops"): status, register, control.
        case "round":
          return reply(await call("/round"));
        case "rounds":
          return reply(await call("/rounds"));
        case "round-start":
          return reply(await call("/round/start", msg.options));
        case "round-close":
          return reply(await call("/round/close", {}));
        case "round-reset":
          return reply(await call("/round/reset-skipped", {}));
        // LBR search sweep.
        case "sweep":
          return reply(await call("/sweep?n=" + (msg.n || 6)));
        case "sweep-plan":
          return reply(await call("/sweep/plan", {}));
        case "sweep-skip":
          return reply(await call("/sweep/skip", { term: msg.term }));
        case "sweep-reset":
          return reply(await call("/sweep/reset-skipped", {}));
        case "open-sweep":
          await openSweepItem(msg.item);
          return reply({ ok: true });
        case "open":
          await openCompany(msg.rcs);
          return reply({ ok: true });
        // Autopilot: the next company in the SAME tab that asked (works while you use other tabs / windows).
        // Discovery autopilot: the next search in the SAME tab that asked.
        case "open-search-here":
          if (sender.tab && sender.tab.id != null) await chrome.tabs.update(sender.tab.id, { url: SEARCH(msg.term) });
          return reply({ ok: true });
        case "open-here":
          if (sender.tab && sender.tab.id != null) await chrome.tabs.update(sender.tab.id, { url: COMPANY(msg.rcs) });
          else await openCompany(msg.rcs);
          return reply({ ok: true });
        default:
          return reply({ ok: false, error: "unknown message" });
      }
    } catch (err) {
      reply({ ok: false, error: "FundHub engine not reachable (" + err.message + ")" });
    }
  })();
  return true; // async reply
});

// Alt+Shift+N: open the next company of the work list (respecting the popup's filter).
chrome.commands.onCommand.addListener(async (command) => {
  if (command === "open-next-search") {
    // Alt+Shift+S: the next search of the sweep (one keypress = one search).
    try {
      const r = await call("/sweep?n=1");
      if (r.next && r.next[0]) await openSweepItem(r.next[0]);
    } catch (_) {}
    return;
  }
  if (command !== "open-next") return;
  try {
    const { filter } = await chrome.storage.local.get({ filter: "" });
    const r = await call(`/queue?n=1&filter=${encodeURIComponent(filter)}`);
    if (r.items && r.items[0]) await openCompany(r.items[0].rcs);
  } catch (_) {
    /* engine not running: the popup shows it */
  }
});
