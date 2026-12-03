# FundHub LBR Capture (Chrome extension)

The extension saves the LBR (RCS) pages and filing documents **you open** into the FundHub engine on the Azure VM (or a local one). It never searches, never moves from one company to the next by itself, and never touches LBR's anti-robot check. You browse LBR normally, and the extension does the copying.

The work has two phases, and the popup has one tab for each:

| Tab | Phase | What you do | What the engine gets |
|---|---|---|---|
| **1 · Find companies** | Build the list of companies registered in Luxembourg | Click **Search on LBR →** (or press Space on the LBR page) word after word | Every company on each results page: RCS number, name, status |
| **2 · Capture filings** | Fill in each company | Work through a **round**: **Open on LBR →** company after company | Profile, every filing, and (optionally) every PDF |

The tab you pick also decides what the panel on LBR pages offers next: a search (tab 1) or a company (tab 2).

## Set up in 5 minutes

1. **Get the files on your PC**: clone or pull the repo, or download the folder `services/engine/browser-extension` from code-server (right-click → Download).
2. **Load it in Chrome**: `chrome://extensions` → switch on **Developer mode** (top right) → **Load unpacked** → choose the folder.
3. **Pin it**: puzzle-piece icon in the toolbar → pin **FundHub LBR Capture**.
4. **Get the token**: in code-server on the VM, open a terminal and run `npm run capture:token`. Copy the value.
5. **Connect**: click the extension icon. The setup screen asks for the engine address (keep the default) and the token. Paste it and click **Connect**. The header turns green: **Connected**.
6. **Log in on https://www.lbr.lu**, then use tab 1 or tab 2.

If **Connect** fails, the popup says why and what to do:

| Popup says | Fix |
|---|---|
| The access token is missing or wrong | Copy it again with `npm run capture:token` |
| The VM answers, but the capture server is not running | code-server: **Terminal → Run Task → Capture server: start** (or `npm run capture:start`) |
| Cannot reach the VM | The VM is off (Azure portal → Start) or you are offline |

After any change to the extension files, click **↻ Reload** on its card in `chrome://extensions`. Settings (⚙ in the popup header) hold the connection, the admin console address (for the Registry / Round register links), **Save the LBR pages I open** (switch off to browse without sending anything) and **Keep a copy of each PDF in Downloads**.

## How it is wired (VM)

The engine (database + receiver) runs on the **Azure VM** (`alejandro-code.centralindia.cloudapp.azure.com`). Chrome runs on your own PC and talks to it over HTTPS:

```
Chrome extension ──HTTPS :443──▶ Caddy  /engine/*  ──▶ capture-server 127.0.0.1:4477 ──▶ engine Postgres 127.0.0.1:5432
                  (Bearer token)        (on the VM)
```

No extra port is opened: only 443 (already used by code-server). Ports 4477 and 5432 stay private to the VM.

**On the VM** (already set up, both start on boot):

| Service | What | Commands |
|---|---|---|
| `postgresql@18-main` | Engine database (PostgreSQL 18, `fundhub_engine`), backed up nightly | see [infra/vm/README.md](../../../infra/vm/README.md) |
| `fundhub-capture` | The receiver (`engine capture-server`) | `sudo systemctl restart fundhub-capture` · logs: `journalctl -u fundhub-capture -f` |
| Caddy | HTTPS; `handle_path /engine/*` → `127.0.0.1:4477` | `/etc/caddy/Caddyfile`, `sudo systemctl reload caddy` |

The token lives in `services/engine/.env` (git-ignored) as `CAPTURE_TOKEN=…`. Show it with `grep CAPTURE_TOKEN services/engine/.env`. To change it, edit the file, `sudo systemctl restart fundhub-capture`, and paste the new one in the extension. Without a token the receiver refuses every request that came through the proxy.

After pulling new engine code: `sudo systemctl restart fundhub-capture`.

Start / restart / stop the receiver from code-server: **Terminal → Run Task → Capture server: …**, or `npm run capture:start | capture:restart | capture:stop | capture:status`.

**Local receiver instead** (engine on your own computer): run `npm run engine:db:local` and `npm run engine -- capture-server`, then on the setup screen open **Engine on this computer instead?** → **Use local receiver** (`http://127.0.0.1:4477`, no token needed).

If you used the DevTools snippet before, you can delete it: the extension replaces it.

## Capture rounds (first full pass, then monthly updates)

Work in **rounds**. Each round is a list of companies to visit and a record of what was found. One round is active at a time.

| Round | Covers | What a visit saves |
|---|---|---|
| **Initial** | Companies known (GLEIF / CSSF) but never captured | Profile and all filings; documents if you save them |
| **Update** (e.g. monthly) | Companies already captured and **not struck off**. Those most likely to have changed come first: another source changed, then recent filers, then service providers. "Skip if captured in the last N days" leaves out recent ones. | **Only changes.** An unchanged page writes nothing. Only documents **not saved yet** are fetched (new filings, or ones that failed last time); a document is never saved twice (the extension asks the engine which filings already have their PDF, and the engine refuses a second copy). |

**In the popup (tab 2 · Capture filings):**
* The **round** card shows its name, progress and what was found (new / changed / held / unchanged / skipped / new filings / new PDFs). **Held** = the page changed a legal fact (name, address, status, legal form) and waits in Admin → Review; its new filings and their documents are saved on the same visit.
* The dark **Next company** box has the **Open on LBR →** button.
* Round buttons: **New round…** (kind, which companies: all / service providers / asset managers / CSSF entities / name, skip-days), **Close round** (archives it), **Reset skipped** (puts skipped and failed companies back in the queue).
* **The work is always in a round (0.14).** When the autopilot asks for a company and no round is active, or the active one has nothing left, the engine starts the next one by itself:
  - an **initial** round ("Initial pass …") while known companies are not captured yet. Companies found later (search sweep, name searches, new GLEIF / CSSF records) are added to it every 10 minutes;
  - then **update** rounds ("Update YYYY-MM") of the companies not captured in the last 25 days.

  Companies found later (search sweep, name searches) join the active round within 10 minutes, whatever its kind.
  A number LBR answers with its home page twice (at least an hour apart) is marked **not found** and leaves the lists for good; once can be a glitch.

  In every round only the PDFs **not saved yet** are fetched, of the kept filing types: a fixed list, decided by the engine (`core/document-scope.ts`), never "all PDFs". Rounds, runs and the run log are kept in the database (see `docs/lbr-capture-system.md` §5).
* **Up next** (fold-out): the following companies, each with Open or ✕ (skip).

**In the panel on LBR pages:**
* the round's progress;
* the result for the current page ("No change since the last pass", or "Changed · 2 new filings");
* a large **Next in round → Open** button.

**Alt+Shift+N** opens the next company of the round.

**Register:** the admin console page **Scraping engine → Capture rounds** (`/admin/engine/rounds`) lists every round and its counts, plus each company's result. You can also use the CLI: `npm run engine -- round:list | round:status | round:start --kind update --scope sp --skip-days 20 | round:close | round:reset-skipped`.

Without an active round, the extension falls back to the list of never-captured companies.

**Monthly routine:**
1. Popup → **New round…** → kind **Update**, companies **CSSF entities** (or all), skip **20** days → Start. (Or `npm run engine -- round:start --kind update --scope cssf --skip-days 20`.)
2. Open any LBR company page → **Autopilot ▶ Companies** (or click **Next** yourself). It saves each page, the documents still missing, then the next company; 100 per run.
3. When the round is done: Admin → Review for the **held** companies (approve the legal changes), then **Close round**. The register keeps the month's counts.

## Search sweep (find the companies FundHub doesn't know yet)

GLEIF and the CSSF only list part of the RCS. The **search sweep** finds the rest by searching LBR for **words that appear in company names**, one click at a time. Each click does what typing the word in LBR's search box does, and the results page is saved automatically.

**How LBR's search behaves** (checked on real pages, Nov 2026), and why the sweep uses real words:
* an RCS number finds **only that exact company** ("B3168" → nothing, or one company), so numbers cannot be swept;
* text matches **whole words**, accents ignored: `ar` finds "AR CAPITAL" and every "S.**àr**.l.", but not "ARENDT". Prefixes such as `aa`, `ab`, `aaa` find nothing useful;
* a list shows **at most 199** companies.

**How the plan works** (three phases, in this order)
1. **Common words** (~1,700): words in at least 20 known names ("global", "equity", "lux", "holding"…), most common first. Each one fills a page with 199 companies.
2. **Letters** (~17,900): every two-letter word `aa`…`zz`, then every three-letter word `aaa`…`zzz`. These find the many short acronym names ("AA+ IMMO", "ABC S.A.") that no known name would suggest. Their lists are usually complete (under 199).
3. **Related names** (~25,000): the rarer words of known names, to find related companies ("arendt" → Arendt Digital Services next to Arendt Investor Services).

* **Snowball:** each results page adds the words of the names that were **new** to FundHub. A word moves to phase 1 once it is in 20 known names.
* A word whose list is full is marked **list full**: LBR has more companies with it than it shows. Those companies are reached through their other words.
* A search without results ("Your search was not successful") counts as done. Words that look like an RCS number (`b2`, `e123`) are never searched.
* **Speed:** the word is booked as soon as the page arrives, and the panel offers the next search straight away. The companies are stored in the background, 6 at a time. The receiver's terminal shows "↳ stored 199 companies of "fund" in 9.8 s". If the receiver stops before that, `npm run engine -- rcs:import-captures` stores the saved pages.
* About 45,000 searches in all. Early ones find the most new companies. A complete list only comes from the official LBR extract ([../docs/lbr-data-reuse-request.md](../docs/lbr-data-reuse-request.md)).

**Use**
1. Popup → tab **1 · Find companies** → **Prepare search list** (once). Or run `npm run engine -- sweep:plan` (repeat it now and then to add words from newly known names).
2. Being on tab 1 makes the panel on LBR pages offer **Next search →** instead of the next company.
3. Click **Search on LBR →** (or press **Alt+Shift+S**). When the list has loaded, the panel shows the result, for example "fund ✓ done · 199 companies · 23 new to FundHub · +41 words". Then the next one: on the LBR page just press **Space** (or **N**); **X** skips the word. One key per search, no mouse needed. Or let the **Discovery autopilot** do it (below).
4. LBR's check appears as it does for any visitor. Wait for it, then carry on. **Skip** sets a word aside; **Bring back skipped words** (popup → Coverage by RCS prefix) brings them back. Any search you type yourself also counts.

**Merging into the registry.** Each row is stored as source `lbr_bulk` and resolved like any other record:
* a number the registry already has (from GLEIF / CSSF) is added to **that** entity, so there are no duplicates;
* a new number becomes a new entity;
* a name that matches an entity without an RCS number gives a **pending match** for review, never an automatic merge.

The list's status ("radiée", "en faillite"…) is recorded. An "unknown" status never overwrites a real one.

**Discovery autopilot (0.14).** The panel's Autopilot card has two buttons: **▶ Companies** (rounds, as before) and **▶ Discovery**. Discovery does no scraping of company pages and saves no PDFs: it only runs the sweep's searches and records each results list (RCS number, name, status).
1. The tab asks the engine for the next term (`/coord/next` with `mode=discovery`): the pending sweep words, in the sweep's order (Prepare search list first). Each term is claimed by one tab for 3 minutes, so several tabs never search the same word. Searches share the engine's spacing with company opens.
2. The tab opens LBR's search for that term; the results page is saved and booked as usual (new numbers, words added, list full or not). If LBR jumps straight to one company (exact match), that page is saved instead.
3. Pause 3–6 s, next term. One run = up to 2,000 searches (`DISCOVERY_MAX`, `DISCOVERY_PAUSE_MS` in `content.js`).
4. A term whose page never becomes savable, or that LBR redirects to its home page, is skipped (as **X** would) and the run goes on. After 3 failures in a row it pauses 2 min, after 6 it pauses 10 min, at 12 it stops. It also stops on LBR's access limit, an empty word list, or **⏸ Stop**.
5. New numbers join the active round within 10 minutes, so a later **▶ Companies** run captures them.

Progress: popup (words searched, companies found, numbers known per RCS prefix), the card ("N searches, M new"), run log events `searched`, or `npm run engine -- sweep:status`.

## Long filings lists and speed

* LBR shows a company's filings in **pages of 200**. Before saving a company, the extension reads every page (the paginator's "next" arrow), adds those rows to the capture and goes back to page 1, so the engine always gets the full list. If a page does not load, it saves what it has and says so. The Data quality check **Filings lists possibly cut** counts companies saved with exactly 200, 400… filings (saved by an older version): open them again.
* **Save all documents** goes through the same pages. It clicks the next document as soon as the previous PDF reached the page and waits 0.5–1.2 s between documents (`DOC_PAUSE_MS` in `content.js`). Only filings whose type the engine keeps (and not saved yet) are clicked: the others are never opened.
* **Upload queue (0.13).** Result on 3 Dec: about 13 → 53–73 documents per minute with 8–9 windows, the PDFs waiting under a second in the queue (details in `docs/lbr-capture-system.md` §7). Set the extra upload address below on every PC that runs the extension. Before 0.13, the upload from your PC to the VM, not LBR, set the pace: LBR answers a click in about 1.2 s, while one PDF takes several seconds over the long-distance connection. So a tab hands each PDF to one **queue shared by all tabs** (`bg.js`) and goes on clicking; it only pauses while the queue is full (30 MB or 60 PDFs). At the end of a company it no longer waits for its last uploads: the next company opens while they finish. The queue:
  - is kept in the browser (IndexedDB), so a restart of the extension's worker loses nothing;
  - sends PDFs gzipped (about 11% fewer bytes) as raw bytes;
  - uploads 2 at a time on each **lane** (connection). By default there are 2 lanes to the engine address. Add more under Settings → **Extra upload addresses**: `https://alejandro-code.centralindia.cloudapp.azure.com:8443/engine` is the VM's HTTP/1.1 port, where the queue runs 6 uploads at once, each on its own connection (0.13.1);
  - retries a failed upload (3 s, 10 s, 30 s, then every 60 s while the engine is down). A PDF the engine refuses is logged as `upload-failed` in the run log; the work-list filter "Missing documents" picks it up later.
* If you saw **"HTTP 408"**: that was an upload over the engine's time limit (many large PDFs uploading together on a slow connection). Fixed in 0.8.4 (upload limit + retries; the engine allows 15 min per upload). Documents that failed are simply not saved yet: the next "Save all documents" / round fetches them.

## Autopilot (optional)

The panel on an LBR page has an **Autopilot** card. **▶ Companies** runs the routine you would otherwise click:

1. the company page is saved (as always);
2. **the missing key documents**, when the company is in the document scope: only the kept filing types, only those not saved yet;
3. a pause of 5–10 s (`AUTOPILOT_PAUSE_MS` in `content.js`);
4. the next company of the round opens **in the same tab**.

It runs while you use other tabs or windows. Keep the LBR tab open and the computer awake (Chrome slows timers in background tabs, so pauses can stretch to about a minute).

It stops by itself and says why, on the card and as a toast, when:
* LBR shows its **access-limit** (quota) page: it never touches it. Wait, then press Start again. LBR's short **certificate check** ("Verifying…", about 1 s) does not stop anything: page saving, Save all documents and the autopilot wait for it and continue at once. When LBR gets stuck, the extension first **scrolls the page down and up** (with mouse moves; this often wakes the check or makes a slow one appear, 0.8.8), then **reloads the page** (at most 3 times per company within 15 min) and the run continues by itself, skipping what is already saved. That covers a check that hangs for 25 s, a document that does not arrive within 30 s twice, and a company page that does not load within 60 s;
* the page is never saved while "Save all documents" runs: saving walks the filings pages and LBR redraws the table, which made clicks land on older filings (0.8.7). Each click re-reads the row just before clicking;
* it reaches **100 companies** (one run); press Start for the next 100;
* 3 companies in a row fail (page never savable, not saved, or documents not arriving): a failed company is skipped in the work list first;
* the work list or round is empty;
* you press **⏸ Stop**. A document run in progress stops too; it resumes on that company next time.

The pace and the cap are constants at the top of section 3 in `content.js` (`AUTOPILOT_MAX`, `AUTOPILOT_PAUSE_MS`).

## Use

1. Log in on https://www.lbr.lu as usual.
2. **Pick a company.** There are three ways:
   * The **popup**, tab 2: **Open on LBR →**, or **Up next** for the following companies (without a round you can filter by service providers, asset managers, CSSF entities, or name / B-number).
   * The **panel** on LBR pages (bottom right) shows the next 5.
   * The shortcut **Alt+Shift+N** opens the next company of the work list, using the popup's filter.

   Companies open on `…/consult-company/B…?tab=deposit`, the list of filings.
3. When the page has loaded and LBR's check is gone, the page is **saved automatically**: profile and filings. If LBR shows its check, the panel says so; complete it, and saving follows.
4. **Documents.**
   * Any document you open is saved and linked to its filing.
   * The panel's **Save the N missing key documents** (shown only for companies in the document scope — CSSF entities, service providers and every investment-related company (funds, GPs, holdings…), `DOCUMENT_SCOPE` on the engine) opens the key documents not saved yet: annual and consolidated accounts, coordinated articles, registration, domiciliation / dissolution / liquidation filings, and modifications of trade name / registered office / auditor / associates / capital; for struck-off companies only accounts, domiciliation / registered-office filings and the latest articles. This list is fixed (`core/document-scope.ts`); there is no option to save every PDF. Other filings are listed but their PDFs are not saved. It stops on LBR's check, an access limit, or **Stop**. The autopilot does the same by itself.

You can stop at any time. The work list skips everything already captured, so the next session continues where you left off.

**Interrupted document runs resume without duplicates.**
* If you refresh or close the page while the missing documents are being saved, the run continues by itself when you reopen that company (within 12 h).
* It only requests documents not saved yet.
* A document that arrives twice is recognised ("already saved — skipped") and is not stored or counted again.
* **Stop** ends the run for good. Click the button to start it again later.

**Don't let Chrome translate LBR pages.** The extension keeps LBR pages untranslated, and never saves a page the browser has translated. Translation would change company data (for example "Société à responsabilité limitée" → "Limited liability company") and record fake changes. If you see the note "This page is translated", choose **Show original**.

| Where | What it shows |
|---|---|
| Popup | Connection status; companies known / captured, documents, saved today; tab 1 (search sweep) and tab 2 (rounds, next company, Up next list); ⚙ Settings |
| Panel (minimise with –) | This company in the engine: whether it was captured, its filings, its sources (CSSF / GLEIF / RCS), documents saved with a progress bar; messages; the next companies; totals |
| Toolbar badge | Documents saved in this browser session |

Saving a **search-results page** stores every company on it (RCS number, name, struck off). Sole traders (A-numbers) are skipped, because their names are personal data.

The logo is generated by `scripts/make-icons.mjs`. To change it, edit the colours or shapes there, run `node scripts/make-icons.mjs`, then reload the extension.

## Where the data goes

| What | Where |
|---|---|
| Company profile, filings, history | Engine database. In the admin console: **Scraping engine → Registry**, then the company page (RCS filings tab). Or run `npm run engine -- entity B100554`. |
| Raw page captures (for re-import after parser updates) | On the VM: `services/engine/.engine-data/captures/`. `rcs:import-captures` re-imports them. |
| PDFs | Object storage, `docs/<first 2 hex chars>/<sha256>.pdf`, each file stored once (on the VM: `/srv/fundhub-data/engine/blobs/docs/` once the data disk is set up). Listed in `raw.documents` (with the RCS number it was sent for) and linked from `clean.filings.document_sha256`. Kept only for the document scope (`DOCUMENT_SCOPE`, default: CSSF entities, service providers and investment-related companies). |

## Limits (on purpose)

* One company at a time, opened by you or by the autopilot (at most 100 per run, 5–10 s apart). Documents load at a steady pace. Everything waits through LBR's certificate check and stops on LBR's access limit.
* For **every** RCS company and all their documents, the route is the official LBR data extract: see `../docs/lbr-data-reuse-request.md`.
* Filing documents name directors and other people. Record the GDPR basis and a retention period for them.

### Several instances at once (0.11)

Run the autopilot in as many tabs, windows or browsers as you like. **The engine is the coordinator.**
- **Check-in every 10 s:** each instance (one per tab, with its own id kept across page loads) tells the engine "I am X, my page shows company Y".
- **Next company:** when an instance is done, it asks the engine. The engine gives it a company that no live instance has, and spaces page opens across all instances (`CLAIM_GAP_MS`, default 3 s).
- **Collisions:** if two instances show the same company (for example after an engine restart), the first keeps it. The other is told on its next check-in and moves on, stopping its document run if one is going.
- **Gone instances:** an instance not heard from for 2.5 min is dropped, and its company is free again.
- **Finished companies** stay out of everybody's list for 10 min, so their last uploads can finish.
- **Stop all** (in the panel) stops every instance in every browser on its next check-in. LBR's access limit in one instance does the same. **Start** in any instance lifts the stop.
- **No needless stops:**
  - Engine down: the instance waits and retries.
  - A company failing: it's skipped. After 3 failures in a row the instance pauses 2 min, after 6 it pauses 10 min, and it stops after 12.
  - Nothing free: it asks again every minute, up to 5 times.
- **Certificate check in background tabs (0.11.1):** the check often completes only in the visible tab. When a background tab is stuck on it, the extension makes that tab the active tab of its window, one tab per window at a time. The next waiting tab gets its turn when the check clears, or after 25 s. The window itself is never focused or raised. A minimized window stays minimized, so its tabs can't be shown.
- **Run log (0.11.2):** every instance reports what it decided for each company to the engine: start, done (documents saved, or "not in the document scope"), failed and why, taken by another instance, reload, certificate-check turn, how long each certificate check took (`check`, over 5 s, 0.11.4), stop. You can read it in three places:
  - the journal (`journalctl -u fundhub-capture | grep 🧭`);
  - `<data>/engine/logs/extension-YYYY-MM-DD.jsonl`;
  - `GET /coord/log?n=200`.
- **Redirected to LBR's home page (0.11.3):** LBR sometimes answers a company it can't show by sending the tab to its home page, where the extension's page script doesn't run. The background script watches every autopilot tab. If the tab stays for 8 s on an LBR page that isn't a company page, a search list, the certificate check or the access-limit page, it skips the company the tab was sent to and opens the next company from the engine. The run log records it as `redirect`. After 5 such redirects in a row the run stops, because that usually means the LBR login was lost.
- **Check that never appears (0.11.5–0.11.7):** after each document click, while neither LBR's certificate check nor the document download has shown up, the extension does this:
  - after 3.5 s, and again about every 3.5 s, it scrolls the page, moves the mouse and presses keys (arrows, page up/down, Shift);
  - after 7 s it clicks the same document again, once. This is safe because no request has left the page yet, so it can't cause a double download. The run log records `reclick` when that brings the document.
  - after 14 s it reloads the page, and the document run resumes by itself. The run log records `stalled`.

  A certificate check or download on screen restarts the clock. A page can be reloaded at most 3 times per company.
- **Speed experiment and document telemetry (0.12):** every document click sends one trace to the engine. A trace holds the click's timeline: certificate check shown and cleared, document request started, document arrived, nudges, second click, tab shown or hidden. It also records the outcome, whether the tab was in the background, how many instances were running, and the timing variant ("arm") used. Traces go to `<data>/engine/logs/docs-YYYY-MM-DD.jsonl`.
  - **Arms:** the engine gives each company one arm at random: `base` (nudge 3.5 s, click again 7 s, reload 14 s), `fast` (2 / 4.5 / 10 s), `no-nudge` and `no-reclick`.
  - **Baseline:** the last two arms leave one action out but still record the moment it would have happened. That shows whether the action itself makes LBR respond, or LBR would have responded anyway.
  - **Reading the results:** `GET /telemetry/summary?hours=24` compares the arms, background and visible tabs, the effect of each action (the share followed by a response within 3 s, against its skipped twin), and documents per instance-minute by number of instances.
  - **Ending the experiment:** set `TELEMETRY_ARMS=<winner>` in `services/engine/.env` and restart the capture server.
- **See the instances:** `GET /coord` on the engine lists the running instances, their company, their state and when each was last seen.

### Skipped companies and missing documents (0.8.9)

* **Without a round**, a company stays in the work list until its page is saved. One the autopilot skips (it failed) is hidden only until the capture server restarts, then it comes back.
* **In a round**, failed / skipped companies stay out until you press **Reset skipped** (Rounds page or popup).
* **Missing documents:** a company whose page is saved but whose kept PDFs are not all saved (a run stopped, uploads failed) no longer appears in the normal list. Choose the work-list filter **"Missing documents"** and start the autopilot: it reopens those companies (most missing first) and saves only the missing PDFs.
