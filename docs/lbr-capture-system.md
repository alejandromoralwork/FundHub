# LBR capture system: how it works, where it stands, what to improve

How FundHub gets company pages and filing PDFs from the Luxembourg Business Registers (LBR / RCS). It covers what runs where, what the server does with each page and document, how several browser windows are coordinated, what is kept, how to monitor it, and an analysis of the system as of **3 December 2026**.

Related documents:
- Install and daily use of the Chrome extension: [services/engine/browser-extension/README.md](../services/engine/browser-extension/README.md)
- Precedence, existence rule, document scope and filing rule in detail: [data-pipeline.md](data-pipeline.md)
- Why the engine itself never browses LBR: [lbr-findings.md](../services/engine/docs/lbr-findings.md)

## 1. The parts

```
  Your PC (Chrome, logged in to LBR with your LuxTrust certificate)
  (PDF uploads: port 443 over HTTP/2 + port 8443 over HTTP/1.1, see §7)
  ┌─────────────────────────────────────────────────────────────┐
  │  LBR tab 1 … tab N   ── content.js  (reads the page, clicks the documents,
  │                          autopilot, nudges, telemetry)
  │                       ── hook.js     (inside the page: copies every PDF / API answer LBR sends)
  │  bg.js (service worker: talks to the engine, tab turns, home-page guard)
  └───────────────┬─────────────────────────────────────────────┘
                  │ HTTPS, Bearer CAPTURE_TOKEN
                  ▼
  FVM (Azure Spot VM)  Caddy /engine/* ──► capture-server (127.0.0.1:4477, systemd fundhub-capture)
                                             │
                     ┌───────────────────────┼──────────────────────────┬────────────────────┐
                     ▼                       ▼                          ▼                    ▼
             Engine Postgres          PDF store (data disk)      capture files (.json.gz)   logs (.jsonl)
       raw / staging / clean / core   /srv/fundhub-data/engine/  /srv/fundhub-data/engine/  …/engine/logs/
       / ops schemas                  blobs/docs/<2>/<sha>.pdf   captures/
```

- **A person's browser does all the browsing.** The engine never opens LBR itself: LBR's check rejects automated browsers (see [lbr-findings.md](../services/engine/docs/lbr-findings.md)). The extension reads what the browser shows and sends it to the engine.
- **The capture server** ([capture-server.ts](../services/engine/src/capture-server.ts)) is a small HTTP server on the VM. It does four things:
  - receives pages and PDFs;
  - decides which company each window opens next (the coordinator);
  - says which documents are wanted;
  - keeps the run log and the telemetry.
- **The engine database** holds everything structured: company pages become source records, filings and golden company records. PDFs go to the data disk, stored once each by their content hash.

## 2. The life of one company

What happens when the autopilot runs in one tab:

| Step | In the browser | On the server |
|---|---|---|
| 1. Ask | content.js sends `POST /coord/next` (its instance id, the company it just finished) | The coordinator takes the work list, removes the companies other live instances have and the ones finished in the last 10 min, and gives the first one. It also returns a pause (`waitMs`), spacing page opens 3 s apart across all instances, and a timing **arm** for the telemetry. |
| 2. Open | The tab opens `consult-company/<RCS>?tab=deposit` | — |
| 3. Check | LBR shows its certificate check (about 1 s). If the tab is in the background, bg.js makes it the active tab of its window, one tab per window at a time, in 25 s turns. | — |
| 4. Save the page | content.js walks the filings pages and sends the page text and HTML (`POST /capture`) | The server writes a gzip capture file first, so nothing is lost if the parser fails. It then parses the page, runs the normal ingest (source record, history, change events, matching, golden record), links PDFs that arrived before their filing, and marks the visit in the active round. |
| 5. Which documents? | `GET /company` and `GET /filings` | The answer: whether the company is in the document scope (`docs_wanted`), and per filing whether its PDF is wanted (filing rule plus the managers track) and already saved. |
| 6. Documents | For each wanted filing not yet saved: click it, wait for the PDF (hook.js copies it), hand it to bg.js's upload queue (shared by all tabs, kept in IndexedDB; the tab pauses only while the queue is full), pause 0.5–1.2 s, next. The queue uploads gzipped raw bytes (`POST /document`) over several **lanes**: 2 uploads on each of the two HTTP/2 connections to port 443, and 6 on port 8443 (HTTP/1.1, one connection each). See §7 | The server runs every check before writing anything: real PDF (`%PDF-`), the filing exists and belongs to that company, filing type wanted, company in scope, not already saved. Only then does it store the blob, add a `raw.documents` row and link the filing. It also times the upload. |
| 7. Stalls | No check and no download after a click: nudge (scroll, mouse, keys), click again once, then reload the page (at most 3 reloads per company). Each click sends a trace (`POST /telemetry/doc`). | Traces are appended to `logs/docs-*.jsonl`. |
| 8. Next | Back to step 1 | The finished company is in cooldown for 10 min, so no other instance opens it while its last uploads finish. |

Every instance checks in every 10 s (`POST /coord/beat`): "I am X, my page shows company Y". That's how the server knows who is alive (an instance silent for 150 s is dropped), and how it tells a window to move on when another one already has its company. One switch (`/coord/stop`, also tripped by LBR's access-limit page in any window) stops every instance until someone presses Start. The coordinator lives in memory. After a server restart, the instances register again on their next check-in.

Guards that keep a run going without a person:

| Problem | What happens |
|---|---|
| Engine unreachable (VM restart, network) | The extension waits and retries, from 10 s up to 5 min. It never guesses a company itself. |
| A company fails (page never loads, documents never come) | It is skipped. After 3 failures in a row the run pauses 2 min, after 6 it pauses 10 min, after 12 it stops. |
| Certificate check stuck | Nudge, then reload (at most 3 times per company). |
| LBR redirects to its home page | bg.js skips the company after 8 s and opens the next one. After 5 in a row the run stops (the LBR login was probably lost). |
| LBR's access limit | Every instance stops. |
| Two windows on one company | The second one is told on its next check-in and moves on. |

## 3. What is kept

- **Every captured company:** the full page (capture file), its facts and its whole filings list.
- **Filing PDFs:** only for companies in the **document scope** (`DOCUMENT_SCOPE`, default `invest`, in [document-scope.ts](../packages/engine-db/src/core/document-scope.ts)):
  - CSSF entities that are not funds, and every service provider;
  - every investment-related company: funds and fund legal forms (SICAV, SCSp, SCA, RAIF…), GPs, SPVs, HoldCos, and names that say holding, management, invest, capital, partners, fund…
- **Which filing types:** only those worth their PDF. That means annual and consolidated accounts, coordinated articles, registration, domiciliation, dissolution and liquidation filings, the latest FCP management regulations, and modifications of name, registered office, auditor, associates or capital.
- **Struck-off companies ("radiée"):** only their annual and consolidated accounts (every year), their domiciliation filings and registered-office changes (every one), and their latest coordinated articles. That's a fraction of the ~13–26 PDFs an active company keeps. In force since 3 Dec 2026, when 3,620 PDFs (1.6 GB) of other types were deleted. Older accounts deleted under that day's first, stricter version (2,572 PDFs across 219 companies) come back when those companies are reopened. Companies in liquidation keep the normal rule.
- **The managers track:** for funds, GPs, HoldCos and SPVs (never ManCos, AIFMs, service providers or banks), also the director, manager and daily-management changes and resignations. These show whether the staff of a fund administrator sit on fund or GP boards.
- **Storage:** each PDF is stored once, at `docs/<2 hex>/<sha256>.pdf` on the data disk. The database keeps only its metadata.

## 4. Finding the companies

- **The work list** contains companies with a known RCS number (from GLEIF, CSSF or earlier captures) that have not been captured yet. The order is:
  1. CSSF entities and service providers;
  2. the rest of the document scope;
  3. tier, service provider, asset manager;
  4. RCS number.
- **Work-list filters** (popup): service providers, asset managers, CSSF entities, saved companies still missing documents (`docs`), or a name or number.
- **The search sweep** runs LBR searches one at a time with Alt+Shift+S, or unattended with the **Discovery autopilot** (0.14: Autopilot card → ▶ Discovery; the engine hands each tab the next pending sweep word via `/coord/next` `mode=discovery`, claimed for 3 min; results list saved, pause 3–6 s, up to 2,000 searches per run; no company pages, no PDFs). It does two things:
  - finds RCS numbers the engine doesn't know yet;
  - runs **name searches** for service providers and managers in scope that have no RCS number. A results page with exactly one strict match gives that company its RCS number, or merges it into the company that already has that number.
- **Two lists, one flow.**
  - **Discovery** finds RCS numbers not in our list yet: the search sweep (word searches, by key press or the Discovery autopilot), name searches, and the LBR bulk data. On 3 Dec 2026: 48,135 B numbers known out of up to ~314,400 issued; 105 of 11,423 sweep words done.
  - **Rounds** capture the companies in our list.
  - A number found by discovery joins the active round within 10 minutes, whatever its kind (`addUncaptured`).
- **Not found ("null"):**
  - **By number:** an explicit LBR "not found" page marks the number `not_found` at once (`staging.source_records`). More often LBR redirects to its home page instead. That also happens to real companies (on 3 Dec: 10 numbers, 4 of them active), so once is no proof. Each time is an event `not-shown`; **at the second time, at least an hour apart**, the number is marked `not_found` and leaves the work lists and rounds for good (`recordNotShown` in `core/capture-runs.ts`; round item `not_found`; run-log event `not-found`). A company already captured is never marked this way. A redirect to the *login* page doesn't count (the session ended).
  - **By name:** a name search with no match is kept as `no_match` in `ops.lbr_name_searches`, with LBR's results for review.
- **Rounds** make a full pass over a scope and record each visit. **Since 0.14 the work is always in a round:** when a window asks for a company and no round is active (or the active one has nothing left), the server starts the next one by itself (`ensureRound` in `core/rounds.ts`):
  - an **initial** round ("Initial pass …") of the companies not captured yet, in the work-list order above. Companies found later are added to it every 10 minutes;
  - then **update** rounds ("Update YYYY-MM") of the companies not captured in the last 25 days.

  Every round fetches only the PDFs not saved yet, of the fixed list of kept filing types (§3). There is no option to save every PDF any more: the popup switch "Also save every PDF" and the engine settings `DOCUMENT_FILINGS=all` / `DOCUMENT_STRUCK_OFF=all` were removed in 0.14.

## 5. Monitoring: where to look

| What | Where |
|---|---|
| **Coverage at a glance**: RCS numbers known per prefix, search sweep and name searches (discovery); companies captured / to capture / not found, in the document scope too; key PDFs saved vs missing, companies complete; per day (searches, numbers, captured, PDFs); runs; numbers not found or not shown once | Admin console → Company intelligence → **LBR coverage** (`/admin/engine/lbr`; `core/capture-coverage.ts`, read straight from the database) |
| Server log (pages ✓, documents 📄, run events 🧭, name searches 🔎) | `journalctl -u fundhub-capture -f` |
| Run log: start, done, failed, taken, redirect, reload, focus, check, stalled, reclick, upload-failed, stop, round-start / round-close / round-add | Database `ops.lbr_capture_events` (0.14); also `GET /coord/log?n=200` and `/srv/fundhub-data/engine/logs/extension-YYYY-MM-DD.jsonl` |
| Runs: one row per window from Start to Stop, with its round, companies done / failed, new PDFs, how it ended (`running`, `ended`, or `lost` when the window went away) | Database `ops.lbr_capture_runs`; `GET /runs?n=50` |
| Rounds and what happened to each company (captured, changed, held, unchanged, failed, skipped, new filings, new PDFs) | Database `ops.lbr_capture_rounds` / `ops.lbr_capture_round_items`; `GET /round`, `/rounds`; Admin → round register |
| Instances running now | `GET /coord` |
| Speed experiment: one trace per document click, the comparison of timing arms, background vs visible tab, the effect of each action, throughput by number of instances, upload speed and how busy the uplink is | `GET /telemetry/summary?hours=24`; raw data in `logs/docs-*.jsonl` and `logs/uploads-*.jsonl` |
| Work list, sweep, name searches, round | `GET /stats`, `/sweep`, `/round` |

All endpoints are under `https://<vm>/engine/…` with the Bearer token, or on the VM at `http://127.0.0.1:4477/…`. Example:

```bash
curl -s -H "Authorization: Bearer $CAPTURE_TOKEN" "http://127.0.0.1:4477/telemetry/summary?hours=6" | jq '.byArm, .byTab, .overall.actions, .throughput, .uploads'
```

**The speed experiment.** The server gives each company one of four timing arms at random. The arms that leave an action out still record the moment it would have happened. Comparing `nudge` with `nudge-skip`, and `reclick` with `reclick-skip`, shows whether the action makes LBR respond or LBR would have responded anyway. When a winner is clear, set `TELEMETRY_ARMS=<name>` in `services/engine/.env` and restart the capture server.

| Arm | Nudge | Click again | Reload |
|---|---|---|---|
| `base` | 3.5 s | 7 s | 14 s |
| `fast` | 2 s | 4.5 s | 10 s |
| `no-nudge` | never (only noted) | 7 s | 14 s |
| `no-reclick` | 3.5 s | never (only noted) | 14 s |

## 6. Where it stands (3 Dec 2026, about 14:00 UTC — before the upload changes of §7)

| | |
|---|---|
| Company pages captured by browser (since 24 Nov) | 1,435 (1,434 in the last 7 days) |
| Filings known from those pages | 69,024 |
| Filing PDFs stored | 29,251 — 17.5 GB (average 0.6 MB) |
| PDFs per day | 30 Nov 7,340 · 1 Dec 6,567 · 2 Dec 11,347 · 3 Dec 2,653 (by 14:00) |
| Best hour so far | 2 Dec, 18–19 h: about 1,850 PDFs (≈ 31 per minute) |
| Today's pace | ≈ 650 PDFs per hour (≈ 11–13 per minute) |
| Waiting in scope, with an RCS number | 25,261 companies (CSSF/service providers 72, funds/GPs/HoldCos 24,979, other investment-named 210). 3,433 of the whole list are struck off. |
| In scope without an RCS number | 15,372. The 565 CSSF entities and service providers among them are covered by name searches (494 still to run, 61 already merged); the rest are mostly funds known only from GLEIF. |
| Captured companies missing PDFs | 249 companies, 6,051 PDFs (work-list filter `docs`) |
| Data disk | 107 GB free of 125 GB. The OS disk is 65% used. |

First telemetry: 68 clicks between 13:43 and 13:48, with 1–7 instances.

| Measure | Value |
|---|---|
| Clicks that got their document | 100%: no stalls, no second clicks, no reloads needed |
| Click → document in the page | median 1.2 s, slowest 10% 2.2 s |
| Certificate check | appears on every click, lasts median 1.2 s, slowest 10% 2.1 s |
| Background vs visible tab | same time to the document (1.27 s vs 1.22 s) |
| Time between two clicks of one instance | median 7.4 s (middle half 4.1–16.4 s) |
| Total documents per minute | about 13, **the same with 2, 5 or 7 instances** |

## 7. Analysis

### What works well

- **The server decides and the browsers just do the work.** A single coordinator in memory, a check-in every 10 s and one stop switch replaced the earlier scheme where each window guessed for itself. Collisions between windows are now handled, and a VM restart costs seconds.
- **Nothing is written before it is checked.** The capture file is kept before parsing, every PDF check happens before the blob is stored, and the content-addressed storage never keeps a document twice. A bad run can't corrupt the data.
- **Runs recover on their own.** Engine-down retries, skip and pause on failures, page reloads, the home-page guard and the access-limit stop mean a run can go on for hours without anyone watching.
- **Decisions are now measurable.** The run log tells what each window did. The telemetry tells, with a fair baseline, whether a timing or an action helps.

### The bottleneck is between documents, not LBR's response

Once a document is clicked, LBR answers in about 1.2 s, including its certificate check. But each instance clicks only every ~7 s, and the total stays at about 13 documents per minute whether 2 or 7 instances run. A flat total that doesn't grow with more instances means something **shared** sets the pace. There are three candidates:

1. **The uplink from the PC running Chrome to the VM.** Every PDF goes up once, and each tab waits when 2 of its uploads are still going. About 13 × 0.6 MB per minute is ≈ 1 Mbit/s. That is plausible for a slow or VPN connection. **Now measured:** `uploads.uplinkBusyPctMedian` near 100% in the summary (available after the next restart of the capture server) confirms it. `uploads.uploadKbitPerSecMedian` gives the speed.
2. **LBR pacing the account.** A server-side limit per login would also give a flat total. The telemetry would then show a longer time to the document, or more checks, as instances are added.
3. **Certificate-check turns in one window.** Background tabs of one window take turns as the active tab. The first traces show background tabs are not slower once clicked, so this is probably minor now. The `check` and `focus` lines in the run log will confirm it.

Yesterday's best hour (≈ 31 per minute) is more than twice today's pace. Comparing what ran then (instances, windows, the network the PC was on) is the quickest clue.

**Found (3 Dec, 14:05): it is the upload connection.**

- **Time per document.** Within one company, two clicks of an instance were a median **14.4 s** apart. LBR itself takes 1.2 s and the pause about 0.85 s, so about 12 s went to waiting until one of the tab's 2 uploads finished. Each company also ended with a median **49 s** wait for its last uploads.
- **One connection carries everything.** All uploads from Chrome travel over **one HTTP/2 TCP connection** to the VM in Central India, at **~145 ms RTT** with many out-of-order (lost) packets. `ss -ti` on that connection: 253 MB in 2,042 busy seconds, about **1 Mbit/s**.
- **Why more instances don't help.** On a long, lossy path one TCP flow is capped by the PC's congestion control, not by the line itself (the best hour reached 2.5 Mbit/s). Every instance shares that one flow, so the total stays flat.
- **No timing arm is better.** In 252 clicks there were no stalls, nudges or second clicks. The four arms are equal, so tuning timings gains nothing.

**Extension 0.13.0 changes:**
- **Shared upload queue in bg.js.** Tabs no longer wait for uploads. A tab pauses only when the queue holds 30 MB or 60 PDFs, and no longer waits at the end of a company. The queue is kept in IndexedDB, so it survives a worker restart (this was improvement 3). A PDF the engine refuses is logged as `upload-failed`.
- **Gzip:** −11% bytes, measured on 200 stored PDFs.
- **Two lanes by default.** Chrome puts credentialed and uncredentialed requests on separate connections, so the queue has 2 TCP flows. More lanes can be added in the popup (Settings → Extra upload addresses).
- **Telemetry.** `/telemetry/summary` `.uploads` now has `byLane` (speed per lane), `gzipSavedPct` and `queuedMsMedian` (backlog in the browser).

**Reading the next run:**
1. If `byLane.a` and `byLane.b` each keep roughly their solo speed while running together, a single connection was the limit, and more lanes give more documents per minute. Then open an **HTTP/1.1 port** (below).
2. If the two lanes split ~1 Mbit/s between them, the PC's line itself is the limit. Then only a faster or closer path helps.
3. `queuedMsMedian` rising toward minutes with `uplinkBusyPctMedian` near 100 means the browsers click faster than the uplink carries. Fewer instances are then enough (each one is load on LBR).

**More connections: an HTTP/1.1 port.** Chrome opens up to 6 connections per host:port over HTTP/1.1, but only one over HTTP/2. A second Caddy site on another port that offers only HTTP/1.1, for `/engine/*` only, gives the queue up to 6 more flows:

```
alejandro-code.centralindia.cloudapp.azure.com:8443 {
	tls {
		alpn http/1.1
	}
	handle_path /engine/* {
		request_body {
			max_size 25MB
		}
		reverse_proxy 127.0.0.1:4477
	}
	respond 404
}
```

**Live since 3 Dec, 14:32** (`infra/vm/caddy/Caddyfile`; network security group rule `upload_files`, priority 350, TCP 8443). The first 0.13.0 run had already shown the per-connection limit: 2 lanes gave 2× (26 docs/min with 8 instances vs 13.5; each lane ~1.2 Mbit/s, uplink busy 100%, PDFs queued 1.5–3 min). Extension 0.13.1 runs 6 uploads at once on an extra address (6 HTTP/1.1 connections), next to the 2 + 2 on 443.

**Result (3 Dec, 8–9 instances, the same PC and network all afternoon):**

| | 0.12 — 1 connection | 0.13.0 — 2 connections (443) | 0.13.1 — 2 + port 8443 (8 connections) |
|---|---|---|---|
| Time | 13:43–14:01 | 14:16–14:37 | from 14:38 |
| Documents per minute | ~13 | 26 on average, 34–54 in good minutes | **53–73** |
| Uplink used | ~1 Mbit/s | ~2.1 Mbit/s | 3.1–3.7 Mbit/s |
| PDF waiting in the browser queue (median) | — (tabs waited instead) | 70–180 s (queue full) | **0.6 s** |
| LBR: click → document (median / p90) | 1.2 s / 2.2 s | 1.6 s | 2.8 s / 6.6 s |

The 8443 lane carries about 70% of the documents; each 443 connection carries the rest at its ~1.2 Mbit/s. That means about **4× the morning's pace**. At ~60 per minute, 500,000 PDFs is about 140 hours of running instead of 640.

**The next limit is LBR, not the uplink.** With the queue nearly empty, the tabs now wait on LBR, and LBR slows down as the pace rises (1.2 s → 2.8 s per document, slowest 10% 6.6 s). The number of instances is now the lever again, and so is the risk:
- **Access limit.** More documents per hour means LBR's access limit (quota per account) arrives sooner if it is volume-based. The run stops all instances when it shows; note the time and the count of documents that day if it happens, so the quota can be estimated.
- **Instances.** More windows now add documents only while LBR's time per click stays flat. If `msToDocMedian` keeps rising with no gain in documents per minute, use fewer windows.
- **Watch:** `/telemetry/summary` → `.overall.msToDocMedian` (LBR's pace), `.uploads.queuedMsMedian` (back near minutes = the uplink is the limit again), `.uploads.byLane`.
- **Disk.** At ~60 PDFs per minute (≈ 2 GB per hour) the 107 GB free fill in about 2 days of running. The disk-space guard (improvement 2) and growing the disk are now urgent. Then put `https://alejandro-code.centralindia.cloudapp.azure.com:8443/engine` in the popup's Extra upload addresses. The token still protects it, as on 443.

**Further out: a receiver closer to the PC.** At ~145 ms every TCP flow is slow to recover from loss. A small relay in Western Europe (~20 ms from the PC, BBR on its own uploads to India) would raise speed per connection several times over. It would also cost a second machine.

### Volume: the new scope is large

- **Size.** About 25,000 companies are waiting. At ~20 kept documents each (to be confirmed: no fund has been captured yet) that is roughly 500,000 PDFs.
- **Time.** At 13 per minute that is about 640 hours of running; at 31 per minute, about 270 hours.
- **Disk.** At 0.6 MB per PDF it needs about 300 GB. Only 107 GB are free.

Both the disk and the time point the same way:

- **Order the work list by value.** Active companies first and struck-off ones last (3,433 of them). GPs and funds with recent filings before old HoldCos.
- **Grow the data disk before it fills.** Or move the PDFs to object storage (`STORAGE_DRIVER=s3`). The capture server has no free-space check, so once the disk is full every upload fails. It has to be watched.
- **Consider the latest documents only for funds.** For example, the last 3 annual accounts and the latest articles, while still keeping every row of the filings list. That would cut volume several times over for the fund part.



### Smaller improvements worth doing

| # | Improvement | Why |
|---|---|---|
| 1 | Put struck-off and `unknown`-status companies at the end of the work list | 3,433 struck off; their PDFs are lower value. Since 3 Dec they keep only accounts, domiciliation and the latest articles, so this matters less |
| 2 | Disk-space guard: refuse PDFs and warn below 10 GB free — **urgent now** | Today a full disk would fail every upload; at ~2 GB/hour the free 107 GB last ~2 days of running |
| 3 | ~~Keep the uploads queue in the browser across a service-worker restart~~ | Done in 0.13.0 (IndexedDB queue, `upload-failed` in the run log) |
| 4 | Run the name searches (494 pending) | They are the only route to the service providers without an RCS number |
| 5 | A console page showing `/telemetry/summary` and `/coord` | So the numbers can be seen without curl |
| 7 | Restrict the `upload_files` security-group rule (TCP 8443) to the PC's address | Today it accepts any source; the token and the `/engine`-only site are the protection |
| 6 | Persist the coordinator's cooldown list | Not needed now; restarts are rare and costs are seconds |

Already done today: the shared upload queue, gzip and the extra connections (extension 0.13.0–0.13.1, port 8443; §7). Also fixed: pressing Start on LBR's start page could make the home-page guard open a second company in the same tab while the page script waited for its turn (extension 0.12.1).
