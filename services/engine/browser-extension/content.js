/*
 * FILE: services/engine/browser-extension/content.js   (runs on LBR pages, isolated from LBR's own code)
 * WHAT IT DOES — only on pages YOU open:
 *   1. Auto-save: when a company page (…/consult-company/B…) or a search-results page has finished loading —
 *      and LBR's anti-robot check is NOT on screen — the page is sent to the FundHub engine (once per page
 *      state), together with the company data the page itself loaded (hook.js).
 *   2. Documents: every filing PDF the page receives is sent too, linked to the filing row you clicked.
 *   3. "Save the missing key documents" (by hand from the panel, or by the autopilot): opens the company's documents
 *      of the kept filing types (a fixed list, decided by the engine) that are not saved yet, one after another.
 *      Stops by itself on LBR's check / access limit, or when you press Stop. Never leaves the page.
 *   4. The FundHub panel (bottom-right, can be minimised): this company in the engine (captured? filings,
 *      documents saved), progress, and the next companies — you choose; nothing opens by itself.
 *   5. Search sweep (popup tab "1 · Find companies" turns on sweepMode): on a search-results page, what the search found (companies new
 *      to FundHub, list full or not, words added) and a "Next search →" button (one key = one search). The Autopilot card's
 *      "▶ Discovery" runs the same searches unattended: the engine hands out the next term (/coord/next
 *      mode=discovery), the tab opens it, the results page (RCS number, name, status of up to 199 companies) is
 *      saved, pause 3–6 s, next term. No company pages, no PDFs.
 */
(() => {
  const CHECK_RE = /captcha resolution|r[ée]solution du captcha|verifying\.\.\.|error occurred while validating the captcha|access limitation/i;
  const FILING_RE = /\bL\d{9}\b/;
  const ICON = chrome.runtime.getURL("icons/icon32.png");

  const settings = { enabled: true, keepLocalCopy: false, minimized: false, filter: "", sweepMode: false };
  /**
   * This tab's own run state (autopilot, document-run resume marker, reload counter), kept by bg.js per tab in
   * chrome.storage.session: several windows / tabs can each run the autopilot without sharing counters or resumes.
   */
  let tab = {};
  const tabSet = (patch) => {
    tab = { ...tab, ...patch };
    return send({ type: "tab-set", patch });
  };
  const tabReady = new Promise((r) => chrome.runtime.sendMessage({ type: "tab-get" }, (v) => r(v && v.ok ? v.state || {} : {}))).then(async (v) => {
    tab = v;
    // This tab's id for the engine's coordination of several windows (kept across page loads of the tab).
    if (!tab.iid) await tabSet({ iid: (crypto.randomUUID && crypto.randomUUID()) || String(Math.random()).slice(2) });
    return tab;
  });
  const owner = () => tab.iid || "";
  /** One line in the engine's run log (journal 🧭, logs/extension-*.jsonl, GET /coord/log): what this instance decided. */
  const logEv = (event, detail = "") => send({ type: "coord-log", id: owner(), rcs: rcsOfPage(), event, detail: String(detail).slice(0, 300) });
  let lastKey = "";
  let apiData = [];
  let lastClick = { filing: null, at: 0 };
  let bulk = null; // { total, done, stop, waitingFor, resolve }
  /** Filings whose document was saved while this page is open (manual clicks or the run): never requested twice. */
  const savedFilings = new Set();
  let sweepKeyTarget = null; // the word Space / N would search now (null while the page is being booked)
  let sweepKeyBusy = false;
  const ui = { company: null, next: [], toast: "", note: "", stats: null, round: null, lastResult: null, sweepNext: [], sweepResult: null, sweepWarn: "" };

  const send = (msg) => new Promise((resolve) => chrome.runtime.sendMessage(msg, (r) => resolve(r || { ok: false, error: chrome.runtime.lastError?.message || "no answer" })));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const pageKind = () => (/\/consult-company\//.test(location.pathname) ? "company" : /consult-search-list/.test(location.pathname + location.search) ? "list" : null);
  const currentSearch = () => (new URLSearchParams(location.search).get("search") || "").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();
  const rcsOfPage = () => (location.pathname.match(/consult-company\/([A-Za-z]\d{1,7})/) || [])[1] || null;

  // ---------------------------------------------------------------- panel (shadow DOM: LBR's CSS cannot touch it)
  const host = document.createElement("div");
  host.id = "fundhub-ext";
  const root = host.attachShadow({ mode: "open" });
  // The panel lives in a shadow root, so the body's innerText never includes it.
  const text = () => document.body?.innerText || "";
  const checkOnScreen = () => CHECK_RE.test(text());
  /** LBR's access-limit (quota) page: the only thing that stops a run for good. */
  const LIMIT_RE = /access limitation/i;
  const limitOnScreen = () => LIMIT_RE.test(text()) || /AccessLimitation/i.test(location.href);
  // bg.js asks before moving an autopilot tab off a non-company page: is LBR's check or access limit showing here?
  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    // busy: the autopilot here is about to open a company itself (asking the engine / waiting its turn).
    if (msg && msg.type === "page-state") reply({ check: checkOnScreen(), limit: limitOnScreen(), busy: apOpening || apNextAt > 0 });
    // bg.js's upload queue finished one of this tab's documents.
    if (msg && msg.type === "upload-done") uploadDone(msg);
  });
  /**
   * How long LBR's certificate check may stay on screen before the page is reloaded (it normally lasts ~1 s;
   * when it hangs, a reload is what clears it).
   */
  const CHECK_MAX_MS = 25_000;
  /** Page reloads allowed per company (within 15 min) to get past a hung check / a document that never comes. */
  const RELOAD_MAX = 3;
  /**
   * Reloads the page to unstick LBR (hung certificate check, document that never arrives, page that never loads).
   * The run continues by itself after the reload: "Save all documents" resumes (bulkResume) and the autopilot
   * re-arms on the new page. @returns false when this company already used its RELOAD_MAX reloads.
   */
  async function recoverByReload(why) {
    const key = rcsOfPage() || location.pathname;
    await tabReady;
    const reloads = tab.reloads;
    const prev = reloads && reloads.key === key && Date.now() - reloads.at < 15 * 60_000 ? reloads.n : 0;
    if (prev >= RELOAD_MAX) return false;
    await tabSet({ reloads: { key, n: prev + 1, at: Date.now() } });
    logEv("reload", `${why} (${prev + 1}/${RELOAD_MAX})`);
    ui.note = `↻ ${why} — reloading the page (${prev + 1}/${RELOAD_MAX}), the run continues by itself…`;
    render();
    await sleep(1000);
    location.reload();
    await sleep(60_000); // the page is going away
    return true;
  }
  /**
   * Waits for LBR's certificate check to clear; reloads the page when it hangs.
   * @returns true when clear; false on the access limit or when reloads are used up (the caller stops).
   */
  async function passCheck() {
    if (!checkOnScreen()) return true;
    if (await waitCheckClears()) return true;
    if (limitOnScreen()) return false;
    // Before reloading: scroll the page and move the mouse, which often makes LBR's check go through.
    await nudgePage();
    if (await waitCheckClears(10_000)) return true;
    if (limitOnScreen()) return false;
    return recoverByReload("LBR's certificate check is stuck");
  }
  /**
   * Scrolls the page down and back up, with mouse moves and a scroll event: activity that often wakes LBR's
   * certificate check (or makes a slow one appear) without reloading the page. Takes ~3 s.
   */
  async function nudgePage() {
    ui.note = "LBR seems stuck — scrolling the page to wake it up…";
    render();
    const h = Math.max(document.body?.scrollHeight || 0, 1200);
    const move = (y) => document.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 200 + Math.round(Math.random() * 400), clientY: y, view: window }));
    // Key presses (down / up arrows, page down / up, shift) on the focused element: like scrolling, they often make
    // a slow check appear.
    const KEYS = [
      ["ArrowDown", 40],
      ["PageDown", 34],
      ["ArrowUp", 38],
      ["PageUp", 33],
      ["Shift", 16],
    ];
    const press = (i) => {
      const [key, keyCode] = KEYS[i % KEYS.length];
      const target = document.activeElement && document.activeElement !== document.body ? document.activeElement : document;
      for (const type of ["keydown", "keyup"]) target.dispatchEvent(new KeyboardEvent(type, { key, code: key, keyCode, which: keyCode, bubbles: true, cancelable: true, view: window }));
    };
    const start = window.scrollY;
    for (const [i, y] of [h * 0.3, h * 0.6, h, h * 0.5, 0, start].entries()) {
      window.scrollTo({ top: y, behavior: "smooth" });
      window.dispatchEvent(new Event("scroll"));
      move(100 + Math.round(Math.random() * 300));
      press(i);
      await sleep(450);
    }
    if (ui.note.startsWith("LBR seems stuck")) ui.note = "";
    render();
  }
  /**
   * LBR verifies the LuxTrust certificate with a short "Verifying…" screen. Waits until it is gone.
   * @returns true when the check is gone; false on an access limit, or when the check lasts over CHECK_MAX_MS.
   */
  async function waitCheckClears(maxMs = CHECK_MAX_MS) {
    const t0 = Date.now();
    while (checkOnScreen()) {
      if (limitOnScreen() || Date.now() - t0 > maxMs) return false;
      if (!ui.note.startsWith("LBR is checking")) {
        ui.note = "LBR is checking the certificate… continuing as soon as it is done.";
        render();
      }
      await sleep(500);
    }
    if (ui.note.startsWith("LBR is checking")) {
      ui.note = "";
      render();
    }
    return true;
  }

  const CSS = `
    :host { all: initial; }
    .p { position: fixed; right: 14px; bottom: 14px; z-index: 2147483647; width: 340px; background: #fff; color: #14202e;
         border: 1px solid #d5dbe3; border-radius: 12px; box-shadow: 0 10px 28px rgba(11,42,74,.25);
         font: 12.5px/1.45 system-ui, "Segoe UI", Arial, sans-serif; overflow: hidden; }
    .h { display: flex; align-items: center; gap: 8px; padding: 8px 10px; background: #0b2a4a; color: #fff; }
    .h img { width: 20px; height: 20px; border-radius: 4px; }
    .h .t { font-weight: 650; flex: 1; }
    .dot { font-size: 11px; opacity: .9; }
    .x { background: transparent; border: 0; color: #fff; cursor: pointer; font-size: 14px; padding: 0 4px; }
    .b { padding: 8px 10px 10px; }
    .card { background: #f5f7fa; border-radius: 8px; padding: 7px 9px; margin-bottom: 8px; }
    .rcs { font-family: ui-monospace, Consolas, monospace; color: #0b2a4a; font-weight: 600; }
    .muted { color: #6b7785; font-size: 11.5px; }
    .ok { color: #0a7a3d; } .warn { color: #b45309; }
    .bar { height: 6px; background: #e4e8ee; border-radius: 3px; overflow: hidden; margin: 5px 0 2px; }
    .bar div { height: 100%; background: #f2b233; transition: width .3s; }
    .tag { display: inline-block; font-size: 10px; padding: 0 5px; border-radius: 8px; background: #e8f0fb; color: #0b5cad; margin-right: 4px; }
    .tag.sp { background: #fdf3dc; color: #8a5a00; }
    .btn { font: inherit; font-size: 12px; border: 1px solid #0b2a4a; background: #0b2a4a; color: #fff; border-radius: 6px; padding: 3px 9px; cursor: pointer; }
    .btn.ghost { background: #fff; color: #0b2a4a; }
    .row { display: flex; gap: 6px; align-items: center; justify-content: space-between; }
    .next { margin-top: 4px; }
    .next a { display: flex; gap: 8px; padding: 3px 4px; border-radius: 6px; color: inherit; text-decoration: none; }
    .next a:hover { background: #f5f7fa; }
    .next .n { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .toast { margin-top: 6px; }
    kbd { border: 1px solid #d5dbe3; border-bottom-width: 2px; border-radius: 4px; padding: 0 4px; font-size: 10.5px; background: #fff; }
    .round { border: 1px solid #0b2a4a; border-radius: 8px; padding: 6px 8px; margin-bottom: 8px; }
    .go { display: flex; flex-direction: column; gap: 2px; margin-top: 8px; padding: 8px 10px; border-radius: 8px; background: #0b2a4a; color: #fff; text-decoration: none; }
    .go:hover { background: #12406e; }
    .go .lbl { font-size: 10px; letter-spacing: .06em; text-transform: uppercase; opacity: .8; }
    .go .rcs2 { font-family: ui-monospace, Consolas, monospace; font-weight: 700; color: #f2b233; }
    .go .arrow { align-self: flex-end; font-weight: 650; color: #f2b233; }
  `;

  function render() {
    if (!document.body) return;
    if (!host.isConnected) document.body.appendChild(host);
    const kind = pageKind();
    const head = `<div class="h"><img src="${ICON}" alt=""><span class="t">FundHub capture</span>
      <span class="dot">${settings.enabled ? "● on" : "○ off"}</span><button class="x" id="min" title="${settings.minimized ? "Expand" : "Minimise"}">${settings.minimized ? "▢" : "–"}</button></div>`;
    if (settings.minimized) {
      root.innerHTML = `<style>${CSS}</style><div class="p" style="width:auto">${head}</div>`;
      root.getElementById("min").onclick = toggleMin;
      return;
    }
    let body = "";
    // The current capture round.
    if (ui.round) {
      const s = ui.round.stats;
      const pct = s.total ? Math.round((s.done / s.total) * 100) : 0;
      body += `<div class="round"><div class="row"><b>${esc(ui.round.name)}</b><span class="muted">${esc(s.done)} / ${esc(s.total)}</span></div>
        <div class="bar"><div style="width:${pct}%"></div></div>
        <div class="muted">changed ${esc(s.changed)} · unchanged ${esc(s.unchanged)} · new filings ${esc(s.new_filings)} · new PDFs ${esc(s.new_documents)}</div></div>`;
    }
    // This company in the engine.
    if (kind === "company") {
      const c = ui.company;
      const rcs = rcsOfPage();
      if (!c) body += `<div class="card"><span class="rcs">${esc(rcs)}</span> <span class="muted">not in the engine yet — saving when the page is ready</span></div>`;
      else {
        const docPct = c.with_docs ? Math.round((c.docs_saved / c.with_docs) * 100) : 0;
        body += `<div class="card">
          <div><span class="rcs">${esc(rcs)}</span> ${esc(c.name || "")}</div>
          <div>${c.sp ? '<span class="tag sp">service provider</span>' : ""}${c.kind === "asset_manager" ? '<span class="tag">asset manager</span>' : ""}<span class="muted">${esc(c.category || "")}</span></div>
          <div class="muted">${c.captured_at ? "✓ captured " + esc(new Date(c.captured_at).toLocaleString()) : "not captured yet"} · ${esc(c.filings)} filings · sources: ${esc((c.sources || []).join(", "))}</div>
          ${
            ui.lastResult && ui.lastResult.rcs === rcs
              ? `<div>${
                  ui.lastResult.status === "unchanged"
                    ? '<span class="muted">No change since the last pass.</span>'
                    : `<span class="ok">${ui.lastResult.status === "new" ? "New in the engine" : "Changed"}${ui.lastResult.newFilings ? ` · ${esc(ui.lastResult.newFilings)} new filings` : ""}</span>`
                }</div>`
              : ""
          }
          <div class="row"><span class="muted" title="${esc(c.docs_filings || "")}">Key documents ${esc(c.docs_saved)}/${esc(c.with_docs)}</span><span class="muted">${docPct}%</span></div>
          <div class="bar"><div style="width:${docPct}%"></div></div>
          ${
            bulk
              ? `<div class="row"><span>📄 Saving documents ${bulk.done}/${bulk.total}…</span><button class="btn ghost" id="stop">Stop</button></div>`
              : c.docs_wanted === false
                ? `<span class="muted">Documents not kept for this company (only ${esc(c.docs_scope || "CSSF entities that are not funds")})</span>`
                : c.with_docs > c.docs_saved
                ? `<button class="btn" id="bulk">Save the ${esc(c.with_docs - c.docs_saved)} missing key documents</button>`
                : c.with_docs
                  ? `<span class="ok">All documents saved</span>`
                  : ""
          }
        </div>`;
      }
    } else if (kind === "list") {
      const sw = ui.sweepResult;
      if (sw)
        body += `<div class="card"><div><span class="rcs">${esc(sw.term)}</span> <span class="ok">✓ done</span>${
          sw.capped ? ` <span class="muted">(list full: LBR shows only ${esc(sw.rows)} of them)</span>` : ""
        }</div><div class="muted">${esc(sw.rows)} companies · <b>${esc(sw.newNumbers)} new</b> to FundHub · +${esc(sw.addedWords)} words to search</div></div>`;
      else body += `<div class="card muted">Search results are saved automatically (companies only; sole traders skipped).</div>`;
    }
    else body += `<div class="card muted">Open a company page to save it.</div>`;
    if (ui.note) body += `<div class="warn">${esc(ui.note)}</div>`;
    if (ui.toast) body += `<div class="toast">${ui.toast}</div>`;
    if (ui.sweepWarn) body += `<div class="warn">${esc(ui.sweepWarn)}</div>`;
    // Sweep mode: NEXT search instead of the next company. One click = one search.
    const sx = settings.sweepMode ? ui.sweepNext.find((t) => t.term !== currentSearch()) : null;
    // On a results page, offer the next word only once this page is booked (otherwise the same word comes back).
    const waitBooking = settings.sweepMode && kind === "list" && currentSearch() && !ui.listAnswered;
    sweepKeyTarget = settings.sweepMode && !waitBooking ? sx : null;
    if (settings.sweepMode) {
      if (waitBooking) body += `<div class="muted" style="margin-top:6px">Saving this page… the next search appears in a moment.</div>`;
      else if (sx)
        body += `<a href="#" class="go" id="sweepGo"><span class="lbl">Next search (sweep)</span>
          <span><span class="rcs2">${esc(sx.term)}</span> ${sx.phase === 1 ? "common word" : sx.phase === 2 ? "letters" : "related names"} · in ${esc(sx.seen)} known names</span><span class="arrow">Search →</span></a>
          <div class="row"><a href="#" class="muted" id="sweepSkip">skip (<kbd>X</kbd>)</a><span class="muted">press <kbd>Space</kbd> or <kbd>N</kbd> — one key, no mouse</span></div>`;
      else if (ui.sweepError === "not found") body += `<div class="warn" style="margin-top:6px">The capture receiver is running old code: restart it (Ctrl+C, then start it again) to use the sweep.</div>`;
      else body += `<div class="ok" style="margin-top:6px">Search sweep complete (or not planned yet — see the FundHub popup).</div>`;
    }
    body += autopilotCard();
    // NEXT company — prominent; you click (or Alt+Shift+N), or the autopilot does.
    const nx = settings.sweepMode ? null : ui.next.find((c) => c.rcs !== rcsOfPage());
    if (nx)
      body += `<a href="#" class="go" data-open="${esc(nx.rcs)}"><span class="lbl">Next${ui.round ? " in round" : ""}</span>
        <span><span class="rcs2">${esc(nx.rcs)}</span> ${esc(nx.name || "")}</span><span class="arrow">Open →</span></a>
        <div class="muted" style="text-align:right">or <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>N</kbd></div>`;
    else if (ui.round && !settings.sweepMode) body += `<div class="ok" style="margin-top:6px">Round complete — close it from the FundHub popup.</div>`;
    // Then the following ones.
    const rest = settings.sweepMode ? [] : ui.next.filter((c) => c !== nx && c.rcs !== rcsOfPage());
    if (rest.length) {
      body += `<div class="row" style="margin-top:8px"><b>After that</b></div><div class="next">`;
      body += rest
        .slice(0, 4)
        .map((c) => `<a href="#" data-open="${esc(c.rcs)}"><span class="rcs">${esc(c.rcs)}</span><span class="n" title="${esc(c.name)}">${esc(c.name)}</span>${c.serviceProvider ? '<span class="tag sp">SP</span>' : ""}</a>`)
        .join("");
      body += "</div>";
    }
    if (ui.stats) body += `<div class="muted" style="margin-top:6px">Captured ${esc(ui.stats.captured)} · documents ${esc(ui.stats.docs_saved)} · ${esc(ui.stats.remaining)} left</div>`;
    root.innerHTML = `<style>${CSS}</style><div class="p">${head}<div class="b">${body}</div></div>`;
    root.getElementById("min").onclick = toggleMin;
    root.getElementById("bulk")?.addEventListener("click", saveAllDocuments);
    root.getElementById("stop")?.addEventListener("click", () => bulk && ((bulk.stop = true), (bulk.userStop = true)));
    root.getElementById("apStart")?.addEventListener("click", () => autopilotStart("companies"));
    root.getElementById("apStartD")?.addEventListener("click", () => autopilotStart("discovery"));
    root.getElementById("apStop")?.addEventListener("click", () => autopilotStop("Stopped by you."));
    // Stop every instance (all windows, all browsers): the engine tells them on their next check-in (≤ 10 s).
    root.getElementById("apStopAll")?.addEventListener("click", async () => {
      await send({ type: "coord-stop", reason: "Stopped by you (all windows)." });
      if (autopilotOn()) await autopilotStop("Stopped by you (all windows).");
    });
    root.getElementById("sweepGo")?.addEventListener("click", (e) => {
      e.preventDefault();
      send({ type: "open-sweep", item: sx });
    });
    root.getElementById("sweepSkip")?.addEventListener("click", async (e) => {
      e.preventDefault();
      await send({ type: "sweep-skip", term: sx.term });
      refresh();
    });
    root.querySelectorAll("[data-open]").forEach((a) =>
      a.addEventListener("click", (e) => {
        e.preventDefault();
        send({ type: "open", rcs: a.dataset.open });
      }),
    );
  }
  // Sweep keys — ONE key per search, so the wrist rests: Space / N = next search, X = skip the word.
  // Searches stay one per key press; the company autopilot (section 3) is the only thing that runs by itself.
  document.addEventListener(
    "keydown",
    async (e) => {
      if (!sweepKeyTarget || sweepKeyBusy || e.repeat || e.ctrlKey || e.altKey || e.metaKey) return;
      const el = e.composedPath()[0];
      if (el && (el.isContentEditable || /^(input|textarea|select)$/i.test(el.tagName || ""))) return;
      const k = e.key.toLowerCase();
      if (k !== " " && k !== "n" && k !== "x") return;
      e.preventDefault();
      const item = sweepKeyTarget;
      sweepKeyTarget = null; // one press = one action, even if the key bounces
      sweepKeyBusy = true;
      try {
        if (k === "x") {
          await send({ type: "sweep-skip", term: item.term });
          await refresh();
        } else await send({ type: "open-sweep", item });
      } finally {
        sweepKeyBusy = false;
      }
    },
    true,
  );
  function toggleMin() {
    settings.minimized = !settings.minimized;
    chrome.storage.local.set({ minimized: settings.minimized });
    render();
  }
  const toast = (html) => {
    ui.toast = html;
    render();
  };

  async function refresh() {
    const rcs = rcsOfPage();
    await tabReady;
    const [q, st, co, sw] = await Promise.all([
      send({ type: "queue", n: 6, filter: settings.filter, id: owner() }),
      send({ type: "stats" }),
      rcs ? send({ type: "company", rcs }) : Promise.resolve(null),
      settings.sweepMode ? send({ type: "sweep", n: 3 }) : Promise.resolve(null),
    ]);
    ui.sweepNext = (sw && sw.next) || [];
    ui.sweepError = sw && !sw.ok ? sw.error : null;
    // A sweep search that LBR answered with a company page (exact match) instead of a results list.
    const { lastSweepOpen } = await chrome.storage.local.get("lastSweepOpen");
    ui.sweepWarn =
      rcs && lastSweepOpen && Date.now() - lastSweepOpen.at < 30_000
        ? `LBR opened a company page for the search "${lastSweepOpen.term}" (one exact match): it is saved; carry on with the next search.`
        : "";
    if (!q.ok) ui.note = "FundHub engine not reachable" + (q.error ? " — " + q.error : "") + ". Open the FundHub popup: it shows what is wrong and how to fix it.";
    else if (ui.note.startsWith("FundHub engine")) ui.note = "";
    ui.next = q.items || [];
    ui.round = q.round || null;
    ui.stats = st.stats || null;
    ui.company = co && co.company ? co.company : null;
    if (typeof q.instances === "number") ui.instances = q.instances; // instances running (all windows / browsers)
    render();
  }

  // Tell hook.js (in the page) whether LBR's own extra download of each document should be skipped.
  const sendCfg = () => window.postMessage({ __fundhubCfg: true, suppressDownloads: settings.enabled && !settings.keepLocalCopy }, location.origin);

  chrome.storage.local.get(settings, (v) => {
    Object.assign(settings, v);
    sendCfg();
    refresh();
  });
  chrome.storage.onChanged.addListener((c) => {
    for (const k of Object.keys(c)) if (k in settings) settings[k] = c[k].newValue;
    sendCfg();
    if (c.filter || c.sweepMode) refresh();
    else render();
  });

  // ---------------------------------------------------------------- 1. auto-save pages
  let capturing = false;
  /**
   * Saves the page when it is ready. `force` = save even if this exact page state was already sent
   * (used before "Save all documents", so the company's filings are known).
   * @returns the receiver's answer, or null when nothing was sent.
   */
  /** What makes a page state "new" (saved once per state). */
  const pageKey = (t = text()) => location.href + "|" + t.length + "|" + ((t.match(FILING_RE) || [])[0] || "");
  async function maybeCapture(force = false) {
    // Never during "Save all documents": saving walks the filings pages and LBR redraws the table under the clicks.
    if (!settings.enabled || capturing || (bulk && !force)) return null;
    const kind = pageKind();
    if (!kind) return null;
    const t = text();
    if (CHECK_RE.test(t)) {
      // The certificate check lasts a moment; the page watcher calls again and saves once it is gone.
      if (limitOnScreen()) {
        ui.note = "LBR shows its access limit — nothing is saved until it is lifted.";
        if (autopilotOn()) await autopilotStop("LBR shows its access limit (quota). Wait a while, then press Start again.");
      } else ui.note = "LBR is checking the certificate… continuing as soon as it is done.";
      render();
      return null;
    }
    if (ui.note.startsWith("LBR is checking") || ui.note.startsWith("LBR shows its access limit")) ui.note = "";
    // Never save a page the browser has translated (Google Translate marks <html> with "translated-ltr/rtl").
    if (/translated-(ltr|rtl)/.test(document.documentElement.className)) {
      ui.note = "This page is translated by the browser — choose \"Show original\" so FundHub saves LBR's own text.";
      render();
      return null;
    }
    if (ui.note.startsWith("This page is translated")) ui.note = "";
    // A company is saved from its "List of filings" tab (the filings are part of what we record).
    // Struck-off companies ("radiée", with a Deletion date) may have no filings list: save them anyway.
    const filingsShown = /consult the filing|filing n°/i.test(t) || /deletion date|date de radiation/i.test(t);
    const ready = kind === "list" ? /\d+ search result\(s\)|your search was not successful|aucun r[ée]sultat/i.test(t) : /registration date/i.test(t) && /legal form/i.test(t) && filingsShown;
    if (!ready) {
      if (kind === "company" && /registration date/i.test(t) && !filingsShown && !ui.note) {
        ui.note = 'Open the "List of filings" tab to save this company.';
        render();
      }
      return null;
    }
    if (ui.note.startsWith('Open the "List of filings"')) ui.note = "";
    const key = pageKey(t);
    if (key === lastKey && !force) return null;
    lastKey = key;
    capturing = true;
    try {
      // LBR shows the filings in pages of 200: add the rows of the other pages, so the engine gets the full list.
      const full = kind === "company" ? await withAllFilingPages(t) : t;
      return await sendCapture(kind, full);
    } finally {
      capturing = false;
    }
  }

  async function sendCapture(kind, t) {
    const payload = { url: location.href, text: t, html: document.documentElement.outerHTML, api: apiData.slice(-5) };
    const r = await send({ type: "capture", payload });
    if (r.ok && r.rcs) ui.lastResult = { rcs: r.rcs, status: r.status, newFilings: r.newFilings || 0 };
    if (r.ok && r.kind === "list") ui.sweepResult = r.sweep || null;
    if (kind === "list") ui.listAnswered = true;
    if (r.ok)
      toast(
        r.kind === "list"
          ? `<span class="ok">✓ Search list: ${esc(r.companies)} companies saved · ${esc(r.newNumbers ?? 0)} new to FundHub</span>`
          : `<span class="ok">✓ ${esc(r.rcs)} saved — ${esc(r.status)} (${esc(r.filings)} filings${r.linkedDocuments ? `, ${esc(r.linkedDocuments)} documents linked` : ""})</span>`,
      );
    else toast(`<span class="warn">⚠ ${esc(r.rcs || "")} ${esc(r.error)}</span>`);
    await refresh();
    // An interrupted "Save all documents" for this company? Continue it (already-saved documents are skipped).
    // Not awaited, and only once this page save has finished: the documents run waits for `capturing` to clear,
    // and this function runs inside the save (awaiting it here was a deadlock: "Saving documents 0/N" forever).
    // With the autopilot on, autopilotStep below saves the missing documents itself.
    if (kind === "company" && r.ok && !autopilotOn())
      (async () => {
        while (capturing) await sleep(300);
        await maybeResumeBulk();
      })();
    // Discovery autopilot: a results page (or the company page LBR opened for an exact match) is booked: next search.
    if (autopilotOn() && apMode() === "discovery") discoveryStep(r, kind);
    else if (kind === "company") autopilotStep(r);
    return r;
  }

  // The portal is a single-page app that keeps changing (widgets, animations): a plain "wait until quiet" timer
  // would never fire. So: try 1.5 s after a change, but never later than 4 s after the first pending change,
  // and also check every 3 s (cheap: nothing is sent unless the page state is new).
  let timer = null;
  let firstPending = 0;
  const schedule = () => {
    const now = Date.now();
    if (!firstPending) firstPending = now;
    clearTimeout(timer);
    const wait = Math.max(0, Math.min(1500, 4000 - (now - firstPending)));
    timer = setTimeout(() => {
      firstPending = 0;
      maybeCapture();
    }, wait);
  };
  setInterval(() => maybeCapture(), 3000);
  new MutationObserver((muts) => {
    if (muts.every((m) => m.target === host || host.contains(m.target))) return; // our own panel
    schedule();
  }).observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  let href = location.href;
  setInterval(() => {
    if (location.href !== href) {
      href = location.href;
      apiData = [];
      lastKey = "";
      ui.toast = "";
      ui.company = null;
      ui.sweepResult = null;
      ui.listAnswered = false;
      if (bulk) bulk.stop = true;
      refresh();
      schedule();
    }
    if (!host.isConnected) render();
  }, 1000);

  // ---------------------------------------------------------------- 2. documents and data from hook.js
  document.addEventListener(
    "click",
    (e) => {
      if (e.target === host) return;
      const row = e.target.closest?.("tr, li, [role=row], .row") || e.target.parentElement;
      const m = row && (row.innerText || "").match(FILING_RE);
      if (m) lastClick = { filing: m[0], at: Date.now() };
    },
    true,
  );

  window.addEventListener("message", async (ev) => {
    if (ev.source !== window || !ev.data || !ev.data.__fundhub) return;
    const msg = ev.data;
    if (msg.kind === "api") {
      apiData.push({ url: msg.url, json: msg.json });
      return;
    }
    if (msg.kind === "doc-start") {
      if (bulk) bulk.docStarted = Date.now();
      return;
    }
    if (msg.kind === "pdf" && settings.enabled) {
      const filingNumber = (msg.url.match(FILING_RE) || [])[0] || (Date.now() - lastClick.at < 60_000 ? lastClick.filing : null);
      // The document is in hand: let "Save all documents" click the next one while this one uploads.
      if (bulk && bulk.waitingFor && (!filingNumber || filingNumber === bulk.waitingFor)) bulk.resolve(true);
      // Handed to bg.js's upload queue (answered at once); the upload itself runs there, see uploadDone.
      const handoff = send({ type: "document", payload: { url: msg.url, contentType: msg.contentType, data: msg.data, filingNumber, rcs: rcsOfPage(), inst: owner() } });
      handoffs.add(handoff);
      const r = await handoff.finally(() => handoffs.delete(handoff));
      if (r.ok) {
        if (filingNumber) savedFilings.add(filingNumber); // queued = never requested again from this page
        ui.uploadsPending = r.pending;
        toast(`<span class="muted">📄 ${esc(filingNumber || "document")} queued for upload (${esc(r.pending)} in the queue)</span>`);
      } else toast(`<span class="warn">⚠ document: ${esc(r.error)}</span>`);
    }
  });
  /** One of this tab's documents reached the engine (or was refused). */
  function uploadDone({ filingNumber, rcs, result: r, pending }) {
    if (!r) return;
    if (typeof pending === "number") ui.uploadsPending = pending;
    if (r.ok) {
      if (filingNumber) savedFilings.add(filingNumber);
      if (ui.company && rcs === rcsOfPage() && r.linked && !r.alreadySaved) ui.company.docs_saved += 1;
      toast(r.alreadySaved ? `<span class="muted">📄 ${esc(filingNumber)} was already saved — skipped</span>` : `<span class="ok">📄 ${esc(filingNumber || "document")} saved${r.linked ? "" : " (not linked to a filing)"}</span>`);
    } else {
      if (filingNumber) savedFilings.delete(filingNumber);
      toast(`<span class="warn">⚠ document ${esc(filingNumber || "")}: ${esc(r.error)}</span>`);
    }
  }

  // ---------------------------------------------------------------- 3. save all documents of this company
  /**
   * The "consult the filing" control of a filing row. On LBR it is an SVG PDF icon
   * (`svg.fa-file-pdf[aria-label="Consult the filing"]`), not a link or button.
   */
  function consultControl(row) {
    return (
      row.querySelector('[aria-label="Consult the filing"], svg.fa-file-pdf, .pdf') ||
      [...row.querySelectorAll("a[href], button, [role=button], [tabindex]")].filter((el) => el.getClientRects().length > 0).pop() ||
      null
    );
  }
  /** Clicks any element, including SVG icons (SVG elements have no .click() method). */
  function clickElement(el) {
    el.scrollIntoView({ block: "center" });
    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
      el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
    }
  }
  /** Filing rows currently on the page: { filing, row } (first cell holds the filing number). */
  function filingRows() {
    const out = [];
    const seen = new Set();
    for (const row of document.querySelectorAll("tr")) {
      const first = row.querySelector("td");
      const t = (first?.textContent || "").trim();
      if (/^L\d{9}$/.test(t) && !seen.has(t)) {
        seen.add(t);
        out.push({ filing: t, row });
      }
    }
    return out;
  }

  // ---- the filings list is paginated (200 rows per page)
  /** Pause between two documents of "Save all documents". */
  const DOC_PAUSE_MS = [500, 1200];
  /** How long to wait for a clicked document before checking what went wrong (LBR's check can come late). */
  const DOC_WAIT_MS = 30_000;
  /** PDFs being handed to bg.js's upload queue (a moment each; the uploads themselves run in bg.js). */
  const handoffs = new Set();
  /**
   * Back-pressure: waits while bg.js's upload queue (shared by every tab) is full, instead of clicking documents
   * faster than the uplink carries them. Returns at once when the queue has room.
   */
  async function waitUploadRoom() {
    for (let i = 0; ; i++) {
      const q = await send({ type: "upload-status" });
      if (!q.ok || !q.full || (bulk && bulk.stop)) return;
      if (i === 0) {
        ui.note = `Upload queue full (${q.pending} documents, ${Math.round(q.pendingBytes / 1e6)} MB) — waiting for the uplink…`;
        render();
      }
      await sleep(1000);
    }
  }
  const paginator = () => document.querySelector('[id$="_deposit-list-table_paginate"]');
  /** Highest page number shown in the paginator (1 when there is no paginator). */
  const filingPageCount = () => Math.max(1, ...[...(paginator()?.querySelectorAll("span.page") || [])].map((x) => Number(x.textContent.trim()) || 1));
  const firstFilingShown = () => (filingRows()[0] || {}).filing || null;
  /** Waits until the table shows other rows than `before` (the page changed); false after 10 s. */
  async function waitRowsChange(before) {
    for (let i = 0; i < 50; i++) {
      await sleep(200);
      const now = firstFilingShown();
      if (now && now !== before) return true;
    }
    return false;
  }
  /** Moves to the next filings page; false when there is none (or it did not load). */
  async function nextFilingsPage() {
    const next = paginator()?.querySelector(".fa-chevron-right.chevron-enabled");
    if (!next) return false;
    const before = firstFilingShown();
    clickElement(next);
    return waitRowsChange(before);
  }
  async function gotoFirstFilingsPage() {
    const one = [...(paginator()?.querySelectorAll("span.page") || [])].find((x) => x.textContent.trim() === "1");
    if (!one || one.classList.contains("text-decoration-underline")) return true;
    const before = firstFilingShown();
    clickElement(one);
    return waitRowsChange(before);
  }
  /** The rows on screen as page-text lines (filing no., date, type, details…), like the page's own text. */
  const rowsAsText = () =>
    filingRows()
      .map(({ row }) => [...row.cells].map((td) => (td.innerText || "").trim()).filter(Boolean).join("\n"))
      .join("\n");
  /**
   * Page text plus the rows of filings pages 2…n (inserted before the footer), then back to page 1.
   * Without a paginator: the text unchanged. If a page does not load: what was gathered, with a warning.
   */
  async function withAllFilingPages(t) {
    if (filingPageCount() <= 1 && !paginator()?.querySelector(".fa-chevron-right.chevron-enabled")) return t;
    const extra = [];
    let complete = true;
    for (let guard = 0; guard < 50; guard++) {
      if (!paginator()?.querySelector(".fa-chevron-right.chevron-enabled")) break;
      if (!(await nextFilingsPage())) {
        complete = false;
        break;
      }
      extra.push(rowsAsText());
    }
    await gotoFirstFilingsPage();
    if (!complete) toast('<span class="warn">⚠ Could not load every page of filings — saved what was shown. Save the page again later.</span>');
    if (!extra.length) return t;
    const footer = t.search(/\n\s*Site map\s*\n/i);
    return footer >= 0 ? t.slice(0, footer) + "\n" + extra.join("\n") + t.slice(footer) : t + "\n" + extra.join("\n");
  }

  /**
   * Timings after a document click, counted from the last sign of life (no certificate check, no download):
   * nudge (scroll + mouse + keys) every nudgeMs, click the document again once at reclickMs, give up ("stalled",
   * the caller reloads the page) at reloadMs. The engine hands each company one ARM (a timing variant) at random
   * to compare them; an arm with nudge / reclick off still records when it WOULD have acted ("nudge-skip",
   * "reclick-skip") — the baseline. See services/engine/src/telemetry.ts and GET /telemetry/summary.
   */
  const DEFAULT_ARM = { name: "base", nudgeMs: 3_500, nudge: true, reclickMs: 7_000, reclick: true, reloadMs: 14_000 };
  /** The arm of this company: the one the engine gave with it (autopilot), else the default. */
  function currentArm() {
    const ap = tab.autopilot || {};
    const a = ap.arm;
    if (a && ap.target && ap.target === rcsOfPage() && a.nudgeMs > 0 && a.reclickMs > 0 && a.reloadMs > 0) return a;
    return DEFAULT_ARM;
  }
  /**
   * Waits for the clicked document. LBR's certificate check sometimes only appears after page activity: while
   * neither the check nor the document request shows up, the arm's actions run (see above). While the check is on
   * screen or the document downloads, it just waits (the click's own DOC_WAIT_MS timeout still applies).
   * Every click sends one trace (its timeline) to the engine.
   * @returns true (arrived), false (timed out / stopped), "stalled".
   */
  async function waitDocument(got, reclick, filing) {
    const arm = currentArm();
    const t0 = Date.now();
    const ev = [];
    const mark = (kind) => ev.push([Date.now() - t0, kind]);
    const hiddenAtClick = document.hidden;
    let result = null;
    got.then((v) => (result = v));
    if (bulk) bulk.docStarted = 0;
    let quietSince = t0;
    let lastNudge = t0;
    let nudges = 0;
    let reclicked = false;
    let check = false;
    let started = false;
    let hidden = hiddenAtClick;
    let outcome = null;
    while (result === null) {
      await sleep(400);
      if (document.hidden !== hidden) (hidden = document.hidden), mark(hidden ? "hidden" : "visible");
      const onCheck = checkOnScreen();
      if (onCheck !== check) (check = onCheck), mark(check ? "check-on" : "check-off");
      if (bulk && bulk.docStarted && !started) (started = true), ev.push([Math.max(0, bulk.docStarted - t0), "doc-start"]);
      if (result !== null) break;
      if (!bulk || bulk.stop) {
        outcome = "stopped";
        break;
      }
      if (onCheck || started) {
        quietSince = lastNudge = Date.now();
        continue;
      }
      if (Date.now() - quietSince >= arm.reloadMs) {
        logEv("stalled", `no certificate check and no document ${arm.reloadMs / 1000} s after the click (arm ${arm.name}, ${nudges} nudges${reclicked ? ", clicked again" : ""})`);
        outcome = "stalled";
        break;
      }
      if (!reclicked && reclick && Date.now() - quietSince >= arm.reclickMs) {
        reclicked = true;
        lastNudge = Date.now();
        if (arm.reclick) {
          mark("reclick");
          ui.note = "LBR did not respond — asking for the document again…";
          render();
          reclick();
        } else mark("reclick-skip");
        continue;
      }
      if (Date.now() - lastNudge >= arm.nudgeMs) {
        nudges++;
        if (arm.nudge) {
          mark("nudge");
          await nudgePage();
        } else mark("nudge-skip");
        lastNudge = Date.now();
      }
    }
    if (!outcome) {
      if (result === null) result = await got;
      if (result === true) mark("arrived");
      outcome = result === true ? "arrived" : bulk && !bulk.stop ? "timeout" : "stopped";
    }
    if (reclicked && arm.reclick && outcome === "arrived") logEv("reclick", `the document arrived after clicking it again (${nudges} nudges)`);
    send({
      type: "doc-trace",
      payload: { id: owner(), rcs: rcsOfPage(), filing, arm: arm.name, hidden: hiddenAtClick, instances: ui.instances || 1, ms: Date.now() - t0, outcome, ev },
    });
    return outcome === "stalled" ? "stalled" : outcome === "arrived";
  }

  async function saveAllDocuments() {
    const rcs = rcsOfPage();
    if (!rcs || bulk) return "busy";
    if (ui.company && ui.company.docs_wanted === false) return "nothing"; // not in the document scope
    let known = await send({ type: "filings", rcs });
    if (!known.filings || !known.filings.length) {
      // The company page is not saved yet: save it first, so documents are linked to their filings.
      await maybeCapture(true);
      known = await send({ type: "filings", rcs });
    }
    if (!known.filings || !known.filings.length) {
      ui.note = 'Save the company first: open its "List of filings" tab and wait for "✓ saved".';
      render();
      return "error";
    }
    // Only the filing types whose document the engine keeps (annual accounts, articles, registration, some modifications).
    const todo = new Set(known.filings.filter((f) => f.has_documents && !f.saved && f.wanted !== false).map((f) => f.filing_number));
    for (const f of savedFilings) todo.delete(f);
    // Still in bg.js's upload queue (from before a reload): already in hand, not requested again.
    const inQueue = await send({ type: "queued-filings", rcs });
    for (const f of (inQueue.ok && inQueue.filings) || []) todo.delete(f);
    if (!todo.size) {
      ui.note = "All key documents of this company are already saved.";
      render();
      return "nothing";
    }
    bulk = { total: todo.size, done: 0, stop: false, userStop: false, waitingFor: null, resolve: () => {} };
    // Remember the run: if the page is refreshed (or you come back later), it resumes by itself and skips what
    // is already saved. Only "Stop" or finishing forgets it.
    await tabSet({ bulkResume: { rcs, at: Date.now() } });
    let misses = 0;
    let outcome = "done";
    render();
    // A page save already walking the filings pages? Let it finish first (it moves the table).
    while (capturing && !bulk.stop) await sleep(300);
    // The rows live on several pages of 200: start on page 1, then move page by page.
    if (filingPageCount() > 1) await gotoFirstFilingsPage();
    pages: for (;;) {
      for (;;) {
        if (bulk.stop) break pages;
        // Re-read the table before every click: LBR redraws rows, so a row element kept from before could show
        // another filing by now (that is how older documents got opened).
        const next = filingRows().find((x) => todo.has(x.filing));
        if (!next) break;
        const { filing, row } = next;
        todo.delete(filing);
        // Saved meanwhile (opened by hand, or a late arrival)? Never request it twice.
        if (savedFilings.has(filing)) {
          bulk.done++;
          continue;
        }
        if (!(await passCheck())) {
          ui.note = limitOnScreen() ? "LBR shows its access limit — stopped. Continue later with the same button." : "LBR's check stayed stuck, even after reloading — stopped. Continue later with the same button.";
          outcome = "blocked";
          break pages;
        }
        const ctl = consultControl(row);
        if (!ctl) {
          bulk.done++;
          continue;
        }
        // Back-pressure: wait while the shared upload queue is full.
        await Promise.allSettled([...handoffs]);
        await waitUploadRoom();
        if (ui.note.startsWith("Upload queue full")) ui.note = "";
        if (!row.isConnected || (row.querySelector("td")?.textContent || "").trim() !== filing) {
          todo.add(filing); // the table changed while waiting: pick the row again
          continue;
        }
        const got = new Promise((resolve) => {
          bulk.waitingFor = filing;
          bulk.resolve = resolve;
          setTimeout(() => resolve(false), DOC_WAIT_MS);
        });
        lastClick = { filing, at: Date.now() };
        clickElement(ctl);
        // The PDF reached the page (its upload continues in the background). Re-click: the row as LBR shows it now.
        const ok = await waitDocument(got, () => {
          const again = filingRows().find((x) => x.filing === filing);
          const c2 = again && consultControl(again.row);
          if (c2) {
            lastClick = { filing, at: Date.now() };
            clickElement(c2);
          }
        }, filing);
        if (!bulk) break pages;
        if (ok === "stalled") {
          // Neither LBR's check nor the document showed up, even after scrolling / key presses: reload the page;
          // the run resumes after it (bulkResume), skipping what is saved.
          await Promise.allSettled([...handoffs]);
          if (await recoverByReload(`no certificate check and no document within ${currentArm().reloadMs / 1000} s of the click`)) return "reloading";
          ui.note = "No document arrived, even after reloading the page — open one document by hand so the flow can be checked. Stopped.";
          outcome = "error";
          break pages;
        }
        if (ok) {
          bulk.done++;
          misses = 0;
        } else {
          // Nothing came: LBR's check may have shown up late (or hung), or the page is stuck.
          misses++;
          if (checkOnScreen() && !(await passCheck())) {
            ui.note = limitOnScreen() ? "LBR shows its access limit — stopped. Continue later with the same button." : "LBR's check stayed stuck, even after reloading — stopped. Continue later with the same button.";
            outcome = "blocked";
            break pages;
          }
          if (misses === 1) {
            // The check sometimes only appears after some page activity: scroll, then try this document once more.
            await nudgePage();
            if (!(await passCheck())) {
              ui.note = limitOnScreen() ? "LBR shows its access limit — stopped. Continue later with the same button." : "LBR's check stayed stuck, even after reloading — stopped. Continue later with the same button.";
              outcome = "blocked";
              break pages;
            }
            todo.add(filing);
            continue;
          }
          // Still nothing: reload the page; the run resumes after it (bulkResume), skipping what is saved.
          await Promise.allSettled([...handoffs]);
          if (await recoverByReload("no document arrived")) return "reloading";
          ui.note = "No document arrived, even after reloading the page — open one document by hand so the flow can be checked. Stopped.";
          outcome = "error";
          break pages;
        }
        render();
        await sleep(DOC_PAUSE_MS[0] + Math.random() * (DOC_PAUSE_MS[1] - DOC_PAUSE_MS[0]));
      }
      if (bulk.stop || !todo.size || !(await nextFilingsPage())) break;
    }
    // The last PDFs handed to the queue (a moment); their uploads go on in bg.js while the next company opens
    // (the engine keeps a finished company from other windows for 10 min).
    await Promise.allSettled([...handoffs]);
    // Back to page 1 and mark that state as seen: moving pages is not a change worth saving again.
    if (filingPageCount() > 1) await gotoFirstFilingsPage();
    lastKey = pageKey();
    if (outcome === "done" && todo.size && !bulk.stop) ui.note = `${todo.size} documents were not found on the filings pages (list changed?). Save the page again, then retry.`;
    const finished = bulk && !bulk.stop && bulk.done >= bulk.total;
    if (bulk && bulk.userStop) outcome = "stopped";
    if (finished || (bulk && bulk.userStop)) await tabSet({ bulkResume: null });
    bulk = null;
    await refresh();
    return outcome;
  }

  /** Resumes an interrupted "Save all documents" for this company (page refreshed / reopened within 12 h). */
  async function maybeResumeBulk() {
    const rcs = rcsOfPage();
    if (!rcs || bulk) return;
    await tabReady;
    const bulkResume = tab.bulkResume;
    if (!bulkResume || bulkResume.rcs !== rcs || Date.now() - bulkResume.at > 12 * 3600_000) return;
    ui.toast = '<span class="ok">↻ Resuming document saving where it stopped…</span>';
    return saveAllDocuments();
  }

  // ---------------------------------------------------------------- 3. autopilot (optional)
  // Start → on each company page: wait for the auto-save, "Save all documents" (kept types, if in scope),
  // pause, then open the next company of the work list. A hung certificate check, a document that never comes or a
  // page that never loads gets a page reload (RELOAD_MAX per company) and the run continues. It stops on LBR's
  // access limit, after AUTOPILOT_MAX companies, after 3 failures in a row, or when the list is empty.
  // State lives in this tab's state (tab.autopilot, see tabSet), so it survives the page loads it causes.
  // Several instances (tabs / windows / browsers) are coordinated by the engine: each checks in every 10 s
  // (beat), asks the engine for its next company (coord-next: one no other instance has), and the engine can
  // stop them all (Stop all, LBR's access limit). See services/engine/src/coordinator.ts.
  const AUTOPILOT_MAX = 300; // companies per run (per window)
  const DISCOVERY_MAX = 2000; // searches per discovery run (per window)
  const DISCOVERY_PAUSE_MS = [3_000, 6_000]; // between two searches (the engine also spaces page opens of all windows)
  const AUTOPILOT_PAUSE_MS = [5_000, 10_000]; // between two companies
  const AUTOPILOT_PAGE_TIMEOUT_MS = 60_000; // a company page that never becomes savable is reloaded, then counts as a failure
  let apTimer = null;
  let apTick = null;
  let apNextAt = 0;
  let apBusy = false;
  let apWatchdog = null;
  const autopilotOn = () => !!(tab.autopilot && tab.autopilot.on);
  /** What this window's autopilot does: "companies" (the round) or "discovery" (LBR searches). */
  const apMode = () => (tab.autopilot && tab.autopilot.mode) || "companies";
  const apSave = (patch) => tabSet({ autopilot: { ...(tab.autopilot || {}), ...patch } });
  const LIMIT_STOP = "LBR shows its access limit (quota). Wait a while, then press Start again.";

  function autopilotCard() {
    const ap = tab.autopilot || {};
    if (!autopilotOn())
      return `<div class="card"><div class="row"><b>Autopilot</b><span><button class="btn" id="apStart" title="Capture the companies of the round: page, filings, missing key documents">▶ Companies</button> <button class="btn ghost" id="apStartD" title="Run LBR searches by itself: every results page records its companies (RCS number, name, status)">▶ Discovery</button>${ui.instances > 0 ? ` <button class="btn ghost" id="apStopAll">⏸ Stop all (${esc(ui.instances)})</button>` : ""}</span></div>
        <div class="muted"><b>Companies</b>: saves each company of the round and its missing key documents, then opens the next one (max ${AUTOPILOT_MAX} per run). <b>Discovery</b>: runs the planned searches one after another (name searches, then the sweep's words); each results page adds its companies to FundHub, and they join the round. Both wait through LBR's certificate check and stop on LBR's access limit.</div>
        ${ap.reason ? `<div class="muted">Last run (${esc(ap.mode === "discovery" ? "discovery" : "companies")}): ${esc(ap.count || 0)} ${ap.mode === "discovery" ? "searches" : "companies"} — ${esc(ap.reason)}</div>` : ""}</div>`;
    const secs = apNextAt ? Math.max(0, Math.round((apNextAt - Date.now()) / 1000)) : 0;
    if (apMode() === "discovery") {
      const n2 = ui.instances || 0;
      const sr = ui.sweepResult;
      return `<div class="card"><div class="row"><b>Discovery ● running</b><span><button class="btn ghost" id="apStop">⏸ Stop</button>${n2 > 1 ? ` <button class="btn ghost" id="apStopAll">⏸ Stop all (${esc(n2)})</button>` : ""}</span></div>
        <div class="muted">${esc(ap.count || 0)}/${esc(ap.max || DISCOVERY_MAX)} searches · ${esc(ap.found || 0)} new companies · ${esc(apNextAt ? `next search in ${secs} s` : "saving these results…")}${ap.fails ? ` · ${esc(ap.fails)} failed in a row` : ""}</div>
        ${sr ? `<div class="muted">Last: "${esc(sr.term)}" — ${esc(sr.rows)} companies, ${esc(sr.newNumbers)} new</div>` : ""}</div>`;
    }
    const what = bulk ? "saving documents…" : apNextAt ? `next company in ${secs} s` : "saving this company…";
    const n = ui.instances || 0;
    return `<div class="card"><div class="row"><b>Autopilot ● running</b><span><button class="btn ghost" id="apStop">⏸ Stop</button>${n > 1 ? ` <button class="btn ghost" id="apStopAll">⏸ Stop all (${esc(n)})</button>` : ""}</span></div>
      <div class="muted">${esc(ap.count || 0)}/${esc(ap.max || AUTOPILOT_MAX)} companies · ${esc(what)}${n > 1 ? ` · ${esc(n)} instances running` : ""}${ui.uploadsPending ? ` · ${esc(ui.uploadsPending)} uploads queued` : ""}${ap.fails ? ` · ${esc(ap.fails)} failed in a row` : ""}</div></div>`;
  }

  async function autopilotStart(mode = "companies") {
    const discovery = mode === "discovery";
    await apSave({ on: true, mode, count: 0, found: 0, max: discovery ? DISCOVERY_MAX : AUTOPILOT_MAX, fails: 0, startedAt: Date.now(), reason: "", term: null });
    logEv("start", discovery ? "mode: discovery" : `filter: ${settings.filter || "all"}`);
    await send({ type: "coord-resume" }); // Start lifts an engine-wide stop (Stop all / access limit) for every instance
    beat();
    render();
    if (discovery) return autopilotNext();
    if (pageKind() === "company") {
      armWatchdog();
      const r = await maybeCapture(true); // runs autopilotStep when the page is savable
      if (!r && !capturing && !CHECK_RE.test(text())) render(); // not ready yet: the normal page watcher saves it
    } else await autopilotNext();
  }

  async function autopilotStop(reason, fromEngine = false) {
    clearTimeout(apTimer);
    clearInterval(apTick);
    clearTimeout(apWatchdog);
    apNextAt = 0;
    if (bulk) (bulk.stop = true), (bulk.userStop = true);
    await apSave({ on: false, reason });
    logEv("stop", reason);
    // The quota is per account: LBR's access limit in one instance stops them all (through the engine).
    if (reason === LIMIT_STOP && !fromEngine) send({ type: "coord-stop", reason: "another window met LBR's access limit (quota). Wait a while, then press Start again." });
    send({ type: "coord-leave", id: owner() }); // this instance's company is free again
    toast(`<span class="warn">Autopilot stopped — ${esc(reason)}</span>`);
  }

  /** A company page that never gets saved (layout, error page) must not hang the run. */
  function armWatchdog() {
    clearTimeout(apWatchdog);
    apWatchdog = setTimeout(async () => {
      if (!autopilotOn() || apBusy || bulk || apNextAt) return;
      if (limitOnScreen()) return autopilotStop(LIMIT_STOP);
      // Hung check, or a page that never finished loading: scroll first (often enough), else reload (the run
      // continues after it).
      await nudgePage();
      if (!checkOnScreen() && (pageKind() === "company" || pageKind() === "list")) {
        const r = await maybeCapture(true);
        if (r) return; // saved: autopilotStep took over
      } else if (checkOnScreen() && (await waitCheckClears(10_000))) {
        if (await maybeCapture(true)) return;
      }
      if (await recoverByReload(checkOnScreen() ? "LBR's certificate check is stuck" : "the page did not finish loading")) return;
      if (checkOnScreen()) return autopilotStop("LBR's certificate check stayed stuck, even after reloading the page. Press Start again later.");
      await autopilotFailed(rcsOfPage(), "page did not become savable");
    }, AUTOPILOT_PAGE_TIMEOUT_MS);
  }

  /**
   * A company could not be done: skip it and go on with another. Several failures in a row usually mean LBR or
   * the connection has a moment: pause (2 min after 3, 10 min after 6), then continue. Stops only after 12 in a
   * row (then something is really wrong: logged out of LBR, certificate missing…).
   */
  async function autopilotFailed(rcs, why) {
    const fails = ((tab.autopilot && tab.autopilot.fails) || 0) + 1;
    await apSave({ fails });
    logEv("failed", `${why} (${fails} in a row)`);
    const what = apMode() === "discovery" ? "searches" : "companies";
    if (fails >= 12) return autopilotStop(`12 ${what} in a row failed (last: ${rcs || "?"}, ${why}). Check LBR in this tab, then press Start.`);
    if (apMode() === "discovery") {
      // A search that never gave a savable page: skip the word (the popup's "Reset skipped" brings it back).
      const term = (tab.autopilot && tab.autopilot.term) || currentSearch();
      if (term) await send({ type: "sweep-skip", term });
    } else if (rcs) await send({ type: "skip", rcs }); // so the work list moves on
    if (fails % 3 === 0) {
      const mins = fails >= 6 ? 10 : 2;
      ui.note = `${fails} ${what} in a row failed (last: ${rcs || (tab.autopilot && tab.autopilot.term) || "?"}, ${why}) — pausing ${mins} min, then continuing with other ${what}.`;
      return autopilotWaitThenNext(mins * 60_000);
    }
    ui.note = `Skipped ${apMode() === "discovery" ? `"${(tab.autopilot && tab.autopilot.term) || currentSearch()}"` : rcs || "this company"} (${why}) — going on with another one.`;
    await autopilotWaitThenNext();
  }

  /** The engine did not answer (VM restarting, network): wait and try the same thing again — never counts as a failure. */
  const ENGINE_DOWN = ["offline", "down", "timeout"];
  let engineRetries = 0;
  function retryLater(what, fn) {
    engineRetries++;
    const secs = Math.min(300, 10 * 2 ** Math.min(engineRetries - 1, 5));
    ui.note = `FundHub engine not reachable — ${what} again in ${secs} s (the run continues by itself).`;
    render();
    clearTimeout(apTimer);
    apTimer = setTimeout(() => {
      if (autopilotOn()) fn();
    }, secs * 1000);
  }

  /** After the page was saved: documents, then the next company. */
  async function autopilotStep(r) {
    await tabReady;
    if (!autopilotOn() || apBusy) return;
    apBusy = true;
    clearTimeout(apWatchdog);
    try {
      if (!(await passCheck()))
        return autopilotStop(limitOnScreen() ? LIMIT_STOP : "LBR's certificate check stayed stuck, even after reloading the page.");
      if (r && !r.ok && ENGINE_DOWN.includes(r.code))
        return retryLater("saving this page", async () => {
          lastKey = "";
          if (!(await maybeCapture(true))) armWatchdog();
        });
      if (!r || !r.ok) return autopilotFailed(rcsOfPage(), (r && r.error) || "not saved");
      engineRetries = 0;
      // Another instance works on this company (two landed on it, or the engine restarted): leave it to that one.
      await beat();
      if (ui.heldByOther) {
        logEv("taken", "another instance has this company — moving on");
        ui.note = "Another window is working on this company — moving on to another one.";
        return autopilotWaitThenNext(1500);
      }
      let outcome = "nothing";
      if (ui.company && ui.company.docs_wanted !== false && ui.company.with_docs > ui.company.docs_saved) outcome = await saveAllDocuments();
      if (!autopilotOn() || outcome === "reloading") return; // stopped meanwhile / the page reloads and continues
      if (outcome === "blocked") return autopilotStop(limitOnScreen() ? LIMIT_STOP : "LBR's certificate check stayed stuck, even after reloading the page.");
      if (outcome === "error") return autopilotFailed(rcsOfPage(), "documents did not arrive");
      const co = ui.company || {};
      logEv("done", co.docs_wanted === false ? "documents: none — not in the document scope" : `documents: ${outcome}, ${co.docs_saved ?? "?"}/${co.with_docs ?? "?"} saved`);
      const count = ((tab.autopilot && tab.autopilot.count) || 0) + 1;
      await apSave({ count, fails: 0, redirects: 0 });
      if (count >= ((tab.autopilot && tab.autopilot.max) || AUTOPILOT_MAX)) return autopilotStop(`reached ${count} companies (one run). Press Start for more.`);
      await autopilotWaitThenNext();
    } finally {
      apBusy = false;
    }
  }

  /** Discovery: a search's results page was sent to the engine — count it, then the next search after a short pause. */
  async function discoveryStep(r, kind) {
    await tabReady;
    if (!autopilotOn() || apBusy) return;
    apBusy = true;
    clearTimeout(apWatchdog);
    try {
      if (r && !r.ok && ENGINE_DOWN.includes(r.code))
        return retryLater("saving these results", async () => {
          lastKey = "";
          if (!(await maybeCapture(true))) armWatchdog();
        });
      if (!r || !r.ok) return autopilotFailed(null, (r && r.error) || "results not saved");
      engineRetries = 0;
      const sw = r.sweep;
      const found = kind === "list" ? Number(r.newNumbers || 0) : r.status === "new" ? 1 : 0;
      const ap = tab.autopilot || {};
      const count = (ap.count || 0) + 1;
      await apSave({ count, found: (ap.found || 0) + found, fails: 0, redirects: 0 });
      logEv(
        "searched",
        kind === "list"
          ? `"${(sw && sw.term) || currentSearch()}": ${r.companies ?? "?"} companies, ${found} new${sw && sw.capped ? " (list full)" : ""}`
          : `"${ap.term || ""}": LBR opened ${rcsOfPage()} (exact match) — saved`,
      );
      if (count >= (ap.max || DISCOVERY_MAX)) return autopilotStop(`reached ${count} searches (one run). Press Discovery for more.`);
      const [a, b] = DISCOVERY_PAUSE_MS;
      await autopilotWaitThenNext(a + Math.random() * (b - a));
    } finally {
      apBusy = false;
    }
  }

  async function autopilotWaitThenNext(ms = 0) {
    const [a, b] = AUTOPILOT_PAUSE_MS;
    apNextAt = Date.now() + (ms || a + Math.random() * (b - a));
    clearInterval(apTick);
    apTick = setInterval(render, 1000);
    render();
    clearTimeout(apTimer);
    apTimer = setTimeout(() => {
      clearInterval(apTick);
      apNextAt = 0;
      autopilotNext();
    }, apNextAt - Date.now());
  }

  let emptyTries = 0;
  /** True while autopilotNext is choosing / about to open a company (bg.js then leaves this tab alone). */
  let apOpening = false;
  /** Asks the engine (the coordinator) for the next company: one that no other instance has. */
  async function autopilotNext() {
    apOpening = true;
    try {
      await autopilotNextInner();
    } finally {
      apOpening = false;
    }
  }
  async function autopilotNextInner() {
    if (!autopilotOn()) return;
    await tabReady;
    const discovery = apMode() === "discovery";
    const c = await send({ type: "coord-next", id: owner(), done: discovery ? null : rcsOfPage(), filter: settings.filter, ...(discovery ? { mode: "discovery" } : {}) });
    if (!autopilotOn()) return;
    // Engine not answering: wait and ask again (never guess a company locally).
    if (!c || !c.ok) return c && c.code === "token" ? autopilotStop(c.error) : retryLater("asking for the next company", autopilotNext);
    engineRetries = 0;
    if (c.stop) return autopilotStop(c.stop, true);
    if (typeof c.instances === "number") ui.instances = c.instances;
    if (discovery) {
      if (!c.term) return autopilotStop("no search left to run (name searches and sweep words all done).");
      if (c.waitMs > 0) await sleep(c.waitMs);
      if (!autopilotOn()) return;
      await apSave({ term: c.term, target: null });
      return void (await send({ type: "open-search-here", term: c.term }));
    }
    if (!c.rcs) {
      // Nothing free right now (the other instances have the rest): wait, the list frees up as they finish.
      if (++emptyTries <= 5) {
        ui.note = `No free company right now (other instances have them) — asking again in 60 s (${emptyTries}/5).`;
        return autopilotWaitThenNext(60_000);
      }
      return autopilotStop(ui.round ? "the round is complete." : "the work list is empty.");
    }
    emptyTries = 0;
    // The engine spaces the page opens of all instances (a few seconds apart): LBR sees a steady pace.
    if (c.waitMs > 0) {
      ui.note = `Next company in ${Math.round(c.waitMs / 1000)} s (other instances are opening pages)…`;
      render();
      await sleep(c.waitMs);
      ui.note = "";
      if (!autopilotOn()) return;
    }
    // Remembered for bg.js: if LBR redirects this tab to its home page instead, bg.js skips it and opens the next.
    await apSave({ target: c.rcs, filter: settings.filter || "", arm: c.arm || null });
    await send({ type: "open-here", rcs: c.rcs });
  }

  /**
   * Check-in with the engine every 10 s while the autopilot runs: "I am this instance, my page shows company X".
   * The engine answers whether X is ours (else another instance has it: leave it to that one), whether every
   * instance must stop (Stop all / LBR's access limit), and how many instances run.
   */
  async function beat() {
    await tabReady;
    if (!autopilotOn()) return;
    const rcs = rcsOfPage();
    const state = bulk ? "documents" : apNextAt ? "waiting" : "working";
    const b = await send({ type: "coord-beat", id: owner(), rcs, state, filter: settings.filter });
    if (!b || !b.ok) return; // engine unreachable: the run's own calls retry
    if (typeof b.instances === "number") ui.instances = b.instances;
    if (b.stop) return autopilotStop(b.stop, true);
    if (rcs && !b.mine && !ui.heldByOther) {
      ui.heldByOther = true;
      ui.note = "Another instance is working on this company — leaving it to that one.";
      if (bulk) bulk.stop = true; // autopilotStep then moves on
      else if (!apBusy && !apNextAt) autopilotWaitThenNext(1500);
      render();
    }
  }
  setInterval(beat, 10_000);
  beat();

  // LBR's certificate check often only completes in the visible tab. When this tab is in the background and the
  // check is on screen, ask bg.js to bring it to the front of its window (one tab per window at a time; the
  // next waiting tab gets its turn when this check clears or after 25 s). Never focuses the window itself.
  let focusAsked = false;
  // How long each certificate check lasts (run log "check", when over 5 s): shows whether runs are slow because
  // of the check, and whether hidden tabs wait longer (several tabs of one window take turns as the active tab).
  let checkSince = 0;
  let checkHidden = false;
  setInterval(() => {
    const onCheck = (autopilotOn() || !!bulk) && checkOnScreen() && !limitOnScreen();
    if (onCheck && !checkSince) (checkSince = Date.now()), (checkHidden = document.hidden);
    else if (onCheck && document.hidden) checkHidden = true;
    else if (!onCheck && checkSince) {
      const secs = Math.round((Date.now() - checkSince) / 1000);
      if (secs > 5) logEv("check", `certificate check took ~${secs} s (${checkHidden ? "tab was in the background" : "tab was visible"})`);
      checkSince = 0;
    }
  }, 1000);
  setInterval(() => {
    const stuck = (autopilotOn() || !!bulk) && checkOnScreen() && !limitOnScreen();
    if (stuck && document.hidden) {
      if (!focusAsked) logEv("focus", "certificate check in a background tab — asking for a turn as the active tab");
      send({ type: "need-focus" });
      focusAsked = true;
    } else if (focusAsked && !stuck) {
      send({ type: "focus-done" });
      focusAsked = false;
    }
  }, 3000);

  // A page opened by the autopilot: guard it, so a page that never becomes savable does not stop the run.
  if (pageKind() === "company" || pageKind() === "list")
    tabReady.then(() => {
      if (autopilotOn() && (pageKind() === "company" || apMode() === "discovery")) armWatchdog();
    });

  schedule();
})();
