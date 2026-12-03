/**
 * FILE: services/engine/src/capture-server.ts
 * PART: scraping engine (services/engine) — person-browsed RCS capture
 * WHAT IT DOES: `engine capture-server` — a small HTTP server on YOUR machine (127.0.0.1:4477) that receives the
 *   LBR company page you are looking at, sent by the Chrome snippet (snippets/lbr-save-to-fundhub.js), and stores
 *   it through the normal ingest pipeline (source "rcs": history, change events, matching, golden record).
 *   You browse LBR normally in your own Chrome — search, LBR's check, company page — and run the snippet; the
 *   engine never browses LBR itself. It also tells the snippet which RCS number to open next (work list:
 *   known from GLEIF / CSSF, not captured yet, service providers first), so a session resumes where it stopped.
 *   Every capture is also kept as a gzip JSON file (CAPTURES_DIR, default .engine-data/captures/), so pages the parser does not recognise yet
 *   are not lost: fix the parser, then `engine rcs:import-captures`.
 *   Security: listens on 127.0.0.1 only and accepts requests only from https://www.lbr.lu (CORS + Origin check).
 *   Remote use (engine on a VM, Chrome on your PC): a reverse proxy (Caddy, HTTPS) forwards /engine/* to it, and
 *   every request must carry `Authorization: Bearer <CAPTURE_TOKEN>`. A proxied request (X-Forwarded-For) is
 *   refused when no CAPTURE_TOKEN is set, so the database is never writable from the internet without the token.
 * WHERE IT RUNS: on the computer where you browse LBR, or on the VM behind the proxy.
 * TYPESCRIPT YOU WILL SEE HERE: node:http server, JSON bodies, CORS / Private Network Access headers.
 */

import { Coordinator } from "./coordinator";
import { cleanTrace, pickArm, summarize, summarizeUploads, type DocTrace, type UploadRow } from "./telemetry";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { appendFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { gunzipSync, gzipSync } from "node:zlib";
import { dirname, join, resolve } from "node:path";
import { and, eq, isNull, sql } from "drizzle-orm";
import { db } from "@fundhub/engine-db/client";
import { documents, filings, type RoundScope } from "@fundhub/engine-db/schema";
import { withActor } from "@fundhub/engine-db/core/entity";
import { documentFilingsLabel, documentScopeLabel, documentScopeSql, filingDocumentSql, isLatestOnlyType, peopleFilingsOn } from "@fundhub/engine-db/core/document-scope";
import { cssfLinkedSql } from "@fundhub/engine-db/core/registry";
import { isDocumentSha, verifyDocumentLink } from "@fundhub/engine-db/core/document-link";
import { foldTerm, nextSweepItems as nextWordItems, planSweep, recordSearch, resetSkippedSweep, skipSweepTerm, sweepStats, type SweepItem } from "@fundhub/engine-db/core/sweep";
import { nameSearchStats, nextNameSearches, planNameSearches, recordNameSearch } from "@fundhub/engine-db/core/name-search";

import { activeRound, addUncaptured, closeRound, ensureRound, listRounds, nextItems, recordDocument, recordVisit, resetSkipped, roundStats, skipItem, startRound } from "@fundhub/engine-db/core/rounds";
import { countRunDocument, listRuns, recordEvent, recordNotShown, touchRun } from "@fundhub/engine-db/core/capture-runs";
import { config } from "./config";
import { ingest } from "./pipeline/ingest";
import { normalizeRcs } from "./core/normalize";
import type { ParsedRecord, RawCapture, SourceAdapter } from "./core/types";
import { blobKey, makeBlobStore, sha256 } from "./storage";
import { parseLbrBulk, LBR_BULK_PARSER_VERSION } from "./sources/lbr-bulk/parse";
import { parseRcs, parseRcsSearchList, parseRcsText, rcsFromUrl, RCS_PARSER_VERSION, RcsPageError, type RcsListItem } from "./sources/rcs/parse";

/**
 * Kind: async function. The next searches of the sweep: first the NAME searches (companies of the document scope
 * with no RCS number, see core/name-search.ts), then the sweep's words.
 */
async function nextSweepItems(n = 6): Promise<(SweepItem & { name?: string })[]> {
  const names = (await nextNameSearches(n)).map((r) => ({ term: r.term, seen: 0, origin: "name", phase: 0, name: r.name }));
  return names.length >= n ? names : [...names, ...(await nextWordItems(n - names.length))];
}


/** Kind: constant. The only website allowed to send captures. */
const ALLOWED_ORIGIN = "https://www.lbr.lu";
/** Kind: function. Origins allowed to send: LBR pages (snippet) and the FundHub browser extension. */
const allowedOrigin = (o: string | undefined) => !o || o === ALLOWED_ORIGIN || o.startsWith("chrome-extension://");
/** Kind: constant. Default port (the snippet uses the same). */
export const CAPTURE_PORT = Number(process.env.CAPTURE_PORT ?? 4477);
/** Kind: constant. Interface to listen on. Keep 127.0.0.1 behind a reverse proxy. */
const CAPTURE_HOST = process.env.CAPTURE_HOST ?? "127.0.0.1";
/** Kind: constant. Shared secret the extension sends as a Bearer token (required for remote use). */
const CAPTURE_TOKEN = process.env.CAPTURE_TOKEN?.trim() || "";

/**
 * Kind: function. Whether the request may proceed. With CAPTURE_TOKEN set, every request needs the token.
 * Without it, only direct local requests pass (a request that came through a proxy is refused).
 */
function authorized(req: IncomingMessage): boolean {
  if (!CAPTURE_TOKEN) return !req.headers["x-forwarded-for"] && CAPTURE_HOST === "127.0.0.1";
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? "");
  if (!m) return false;
  const a = Buffer.from(m[1].trim());
  const b = Buffer.from(CAPTURE_TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Kind: constant. The RCS adapter for pages sent by a person (nothing to fetch: the page comes in). */
const personRcs: SourceAdapter = { source: "rcs", parserVersion: RCS_PARSER_VERSION, fetch: async () => null, parse: parseRcs };

/** Kind: constant. Adapter for search-list rows (stored as "lbr_bulk": partial register data). */
const listAdapter: SourceAdapter = { source: "lbr_bulk", parserVersion: LBR_BULK_PARSER_VERSION, fetch: async () => null, parse: parseLbrBulk };

/**
 * Kind: type alias. What the snippet / extension sends to /capture.
 * - url, text: the page (text is what the parser reads); html: the full page, stored with the capture.
 * - rcs: optional RCS number (the snippet may pass it; the URL wins).
 * - api: LBR's own JSON answers seen by the page (extension, last 5). Kept in the capture file, not parsed yet.
 * - ext: extension version (from the X-FundHub-Ext header), recorded in the capture file.
 */
type CaptureBody = { url: string; text: string; html?: string; rcs?: string; api?: { url: string; json: unknown }[]; ext?: string };

/** Kind: constant. Largest JSON body accepted (a PDF travels as base64: about 15 MB of PDF). Caddy allows 25 MB. */
const MAX_BODY = 20_000_000;

/** Kind: class. A request body over MAX_BODY: answered with HTTP 413 (the extension says "too large"). */
class BodyTooLargeError extends Error {}

/** Kind: function. Reads a raw request body (max 20 MB), e.g. a PDF sent as bytes. */
async function readRaw(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw new BodyTooLargeError(`Body too large (over ${MAX_BODY / 1_000_000} MB)`);
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

/** Kind: function. Reads a JSON request body (max 20 MB). */
async function readJson<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw new BodyTooLargeError(`Body too large (over ${MAX_BODY / 1_000_000} MB)`);
    chunks.push(c as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as T;
}

/** Kind: constant. Secret the Console signs document links with (see core/document-link.ts). Unset = no links. */
const DOCUMENT_LINK_SECRET = process.env.DOCUMENT_LINK_SECRET?.trim() || "";

/**
 * Kind: async function. GET /doc/<sha256>?exp=…&sig=… — a stored PDF, opened from the Console with a signed
 * short-lived link (no capture token: the browser follows a redirect). Read-only; 404 when unknown or the link is
 * invalid / expired (nothing tells a stranger whether a document exists).
 */
async function serveDocument(res: ServerResponse, url: URL, blobs: ReturnType<typeof makeBlobStore>) {
  const sha = url.pathname.slice("/doc/".length);
  const notFound = () => {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(DOCUMENT_LINK_SECRET ? "Document not found or link expired — open it again from the Console." : "Document links are not enabled (DOCUMENT_LINK_SECRET).");
  };
  if (!isDocumentSha(sha) || !verifyDocumentLink(sha, url.searchParams.get("exp"), url.searchParams.get("sig"), DOCUMENT_LINK_SECRET)) return notFound();
  const [doc] = await db.select({ blobKey: documents.blobKey, mime: documents.mime, filingNumber: documents.filingNumber }).from(documents).where(eq(documents.sha256, sha)).limit(1);
  const body = doc ? await blobs.get(doc.blobKey) : null;
  if (!doc || !body) return notFound();
  const name = `${(doc.filingNumber ?? sha.slice(0, 12)).replace(/[^A-Za-z0-9_-]/g, "")}.pdf`;
  res.writeHead(200, {
    "Content-Type": doc.mime || "application/pdf",
    "Content-Length": body.length,
    "Content-Disposition": `${url.searchParams.get("download") ? "attachment" : "inline"}; filename="${name}"`,
    "Cache-Control": "private, max-age=600",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

/** Kind: function. Sends JSON with the CORS headers for LBR. */
function send(res: ServerResponse, status: number, body: unknown, origin?: string) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": origin && allowedOrigin(origin) ? origin : ALLOWED_ORIGIN,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-FundHub-Ext",
    // Chrome's Private Network Access: a public site (lbr.lu) may call localhost only if localhost agrees.
    "Access-Control-Allow-Private-Network": "true",
  });
  res.end(JSON.stringify(body));
}

/** Kind: function. The RCS number of a capture: given, else from the page text, else from the URL. */
function rcsOf(body: CaptureBody): string | null {
  // The company page URL is the reliable source: …/consult-company/B100554?tab=deposit.
  const fromUrl = rcsFromUrl(body.url);
  if (fromUrl) return fromUrl;
  const given = normalizeRcs(body.rcs);
  if (given) return given;
  try {
    const p = parseRcsText(body.text, "?");
    if (p.state === "found" && p.facts.rcsNumber) return p.facts.rcsNumber as string;
  } catch {
    /* not a recognised company page */
  }
  return null;
}

/**
 * Kind: async function. Stores the rows of an LBR search-results page: one "lbr_bulk" record per company
 * (RCS number, name, struck-off flag). Sole traders (A…) are already dropped by the parser (personal data).
 */
async function storeSearchList(list: { total: number | null; items: RcsListItem[] }, url: string, blobs: ReturnType<typeof makeBlobStore>) {
  const stats: Record<string, number> = {};
  // A few at a time: each ingest is its own transaction with advisory locks on the record and its identifiers,
  // so parallel ingests are safe (the worker does the same). One by one, a page of 199 new companies took ~60 s.
  const queue = [...list.items];
  const one = async (it: RcsListItem) => {
    const rec: ParsedRecord = {
      source: "lbr_bulk",
      externalId: it.rcs,
      state: "found",
      scope: it.rcs[0],
      facts: { name: it.name, rcsNumber: it.rcs, status: it.status ?? "unknown" },
      identifiers: [{ scheme: "rcs", value: it.rcs }],
      names: [{ name: it.name, kind: "legal", validFrom: null }],
    };
    const raw: RawCapture = { source: "lbr_bulk", externalId: it.rcs, url, httpStatus: 200, contentType: "application/json", body: Buffer.from(JSON.stringify(rec)), ext: "json" };
    const res = await ingest(listAdapter, raw, { blobs });
    stats[res.status] = (stats[res.status] ?? 0) + 1;
  };
  await Promise.all(
    Array.from({ length: Math.min(LIST_INGEST_CONCURRENCY, queue.length) }, async () => {
      for (let it = queue.shift(); it; it = queue.shift()) await one(it);
    }),
  );
  return stats;
}

/** Kind: constant. How many companies of a results page are stored at the same time. */
const LIST_INGEST_CONCURRENCY = 6;
/** Kind: constant. RCS numbers handed to the background store but not stored yet (they count as known). */
const pendingNumbers = new Set<string>();
/** Kind: variable. The background store: results pages are stored one after another, in arrival order. */
let backgroundStore: Promise<unknown> = Promise.resolve();

/**
 * Kind: async function. Books a search-results page against the LBR search sweep — which numbers are new to the
 * engine, the searched word done, the words of the new names added — and stores its companies.
 * @param background  true (receiver): answer at once and store the companies in the background, so the panel's
 *                    "Next search" is up to date immediately; the page file is already on disk, so nothing is
 *                    lost if the receiver stops (`engine rcs:import-captures`). false (re-import): wait.
 */
async function storeListAndSweep(list: { total: number | null; items: RcsListItem[] }, url: string, blobs: ReturnType<typeof makeBlobStore>, background = false) {
  const numbers = [...new Set(list.items.map((i) => i.rcs))];
  const known = numbers.length
    ? new Set((await db.execute<{ value: string }>(sql`select value from core.company_identifiers where scheme = 'rcs' and value in ${numbers}`)).rows.map((r) => r.value))
    : new Set<string>();
  const newRcs = new Set(numbers.filter((n) => !known.has(n) && !pendingNumbers.has(n)));
  const newNumbers = newRcs.size;
  let term: string | null = null;
  try {
    term = new URL(url).searchParams.get("search");
  } catch {
    /* not a URL */
  }
  // A name search (company without RCS number)? Match the page first, so the stored rows link to that company.
  const named = term ? await recordNameSearch(term, list.items) : null;
  if (named) console.log(`🔎 name search "${named.term}": ${named.matched} matched, ${named.merged} merged, ${named.ambiguous} ambiguous, ${named.noMatch} not found`);
  const sweep = term ? await recordSearch(term, list.total, list.items, newRcs) : null;
  if (!background) return { stats: await storeSearchList(list, url, blobs), newNumbers, sweep };
  for (const n of numbers) pendingNumbers.add(n);
  backgroundStore = backgroundStore
    .then(async () => {
      const t = Date.now();
      const stats = await storeSearchList(list, url, blobs);
      console.log(`   ↳ stored ${list.items.length} companies of "${term}" in ${((Date.now() - t) / 1000).toFixed(1)} s ${JSON.stringify(stats)}`);
    })
    .catch((err) => console.error(`   ✘ storing the companies of "${term}" failed (re-run engine rcs:import-captures):`, err))
    .finally(() => {
      for (const n of numbers) pendingNumbers.delete(n);
    });
  return { stats: { queued: list.items.length }, newNumbers, sweep };
}

/** Kind: async function. The next RCS numbers to open (not captured yet, most important first). */
export async function nextNumbers(skip: Set<string>, n = 5): Promise<string[]> {
  const rows = (
    await db.execute<{ rcs: string }>(sql`
      select i.value as rcs
      from core.company_identifiers i
      join core.companies e on e.id = i.company_id
      where i.scheme = 'rcs'
        and not exists (select 1 from staging.source_records s where s.source = 'rcs' and s.external_id = i.value and s.state in ('found', 'not_found'))
      order by ${documentScopeSql("e", "cssf")} desc, ${documentScopeSql("e")} desc, e.tier desc, e.is_service_provider desc, (e.company_kind = 'asset_manager') desc, i.value
      limit ${n + skip.size}`)
  ).rows;
  return rows.map((r) => r.rcs).filter((r) => !skip.has(r)).slice(0, n);
}

/** Kind: type alias. One company of the work list, as the extension shows it. */
export type QueueItem = { rcs: string; name: string; kind: string; serviceProvider: boolean; category: string | null; status: string };

/**
 * Kind: async function. The next companies to open, with what we already know about them (from GLEIF / CSSF).
 * @param skip    RCS numbers skipped in this receiver session.
 * @param n       how many.
 * @param filter  optional: "sp" (service providers), "am" (asset managers), "cssf" (CSSF entities), "docs" (saved companies
 *                still missing kept documents), or text to match in the name / number.
 */
export async function nextCompanies(skip: Set<string>, n = 10, filter = ""): Promise<QueueItem[]> {
  const f = filter.trim();
  // "docs": companies already saved whose kept documents are not all saved yet (a run stopped, uploads failed…).
  // Opening them again saves the page (unchanged) and then only the missing documents. Most missing first.
  if (f === "docs") {
    const rows = (
      await db.execute<{ rcs: string; name: string; kind: string; sp: boolean; category: string | null; status: string }>(sql`
        select s.external_id as rcs, e.canonical_name as name, e.company_kind as kind, e.is_service_provider as sp, e.status,
               (select label from core.activity_categories c where c.id = e.activity_category_id) as category
        from staging.source_records s join core.companies e on e.id = s.company_id
        join clean.filings f on f.source_record_id = s.id
        where s.source = 'rcs' and s.state = 'found' and ${documentScopeSql("e")}
          and f.has_documents and f.document_sha256 is null and ${filingDocumentSql("f")}
        group by s.external_id, e.id
        order by count(*) desc, s.external_id
        limit ${n + skip.size}`)
    ).rows;
    return rows.filter((r) => !skip.has(r.rcs)).slice(0, n).map((r) => ({ rcs: r.rcs, name: r.name, kind: r.kind, serviceProvider: r.sp, category: r.category, status: r.status }));
  }
  const where =
    f === "sp" ? sql`and e.is_service_provider` : f === "am" ? sql`and e.company_kind = 'asset_manager'` : f === "cssf" ? sql`and ${cssfLinkedSql("e")}` : f ? sql`and (e.canonical_name ilike ${"%" + f + "%"} or i.value ilike ${f + "%"})` : sql``;
  const rows = (
    await db.execute<{ rcs: string; name: string; kind: string; sp: boolean; category: string | null; status: string }>(sql`
      select i.value as rcs, e.canonical_name as name, e.company_kind as kind, e.is_service_provider as sp, e.status,
             (select label from core.activity_categories c where c.id = e.activity_category_id) as category
      from core.company_identifiers i
      join core.companies e on e.id = i.company_id
      where i.scheme = 'rcs'
        and not exists (select 1 from staging.source_records s where s.source = 'rcs' and s.external_id = i.value and s.state in ('found', 'not_found'))
        ${where}
      order by ${documentScopeSql("e", "cssf")} desc, ${documentScopeSql("e")} desc, e.tier desc, e.is_service_provider desc, (e.company_kind = 'asset_manager') desc, i.value
      limit ${n + skip.size}`)
  ).rows;
  return rows
    .filter((r) => !skip.has(r.rcs))
    .slice(0, n)
    .map((r) => ({ rcs: r.rcs, name: r.name, kind: r.kind, serviceProvider: r.sp, category: r.category, status: r.status }));
}

/** Kind: async function. Progress numbers for the extension: captured, today, documents, remaining. */
export async function captureStats() {
  const [s] = (
    await db.execute<{ captured: number; today: number; filings: number; docs_saved: number; docs_today: number; remaining: number; remaining_sp: number; known: number }>(sql`
      select
        (select count(*) from staging.source_records where source = 'rcs' and state = 'found')::int as captured,
        (select count(*) from staging.source_records where source = 'rcs' and state = 'found' and last_changed_at >= current_date)::int as today,
        (select count(*) from clean.filings)::int as filings,
        (select count(*) from clean.filings where document_sha256 is not null)::int as docs_saved,
        (select count(*) from raw.documents where downloaded_at >= current_date)::int as docs_today,
        (select count(distinct i.value) from core.company_identifiers i where i.scheme = 'rcs'
           and not exists (select 1 from staging.source_records s where s.source = 'rcs' and s.external_id = i.value and s.state in ('found', 'not_found')))::int as remaining,
        (select count(distinct i.value) from core.company_identifiers i join core.companies e on e.id = i.company_id where i.scheme = 'rcs' and e.is_service_provider
           and not exists (select 1 from staging.source_records s where s.source = 'rcs' and s.external_id = i.value and s.state in ('found', 'not_found')))::int as remaining_sp,
        (select count(distinct value) from core.company_identifiers where scheme = 'rcs')::int as known`)
  ).rows;
  return s;
}

/** Kind: async function. What the engine holds for one company (for the panel on its page). */
export async function companyStatus(rcs: string) {
  const [row] = (
    await db.execute<{ name: string | null; captured_at: string | null; filings: number; with_docs: number; docs_saved: number; sp: boolean | null; kind: string | null; category: string | null; sources: string[] | null; docs_wanted: boolean; docs_scope: string; docs_filings: string }>(sql`
      select e.canonical_name as name,
             ${documentScopeSql("e")} as docs_wanted, ${documentScopeLabel()}::text as docs_scope, ${documentFilingsLabel()}::text as docs_filings,
             s.last_changed_at as captured_at,
             (select count(*) from clean.filings f where f.source_record_id = s.id)::int as filings,
             -- Only the filing types whose document is kept (core/document-scope.ts filingDocumentSql).
             (select count(*) from clean.filings f where f.source_record_id = s.id and f.has_documents and ${filingDocumentSql("f")})::int as with_docs,
             (select count(*) from clean.filings f where f.source_record_id = s.id and f.document_sha256 is not null and ${filingDocumentSql("f")})::int as docs_saved,
             e.is_service_provider as sp, e.company_kind as kind,
             (select label from core.activity_categories c where c.id = e.activity_category_id) as category,
             (select array_agg(distinct x.source) from staging.source_records x where x.company_id = e.id and x.state = 'found') as sources
      from core.company_identifiers i
      join core.companies e on e.id = i.company_id
      left join staging.source_records s on s.source = 'rcs' and s.external_id = ${rcs}
      where i.scheme = 'rcs' and i.value = ${rcs}
      limit 1`)
  ).rows;
  return row ?? null;
}

/**
 * Kind: async function. Stores one capture (file + ingest).
 * @returns what the snippet shows: status, name, filings count, or why it was not recognised.
 */
export async function storeCapture(body: CaptureBody, dir: string, blobs = makeBlobStore(config().storage), opts: { background?: boolean } = {}) {
  // A page translated by the browser (Google Translate marks <html class="translated-ltr">) is not LBR's text:
  // saving it would record fake changes ("Limited liability company" instead of "Société à responsabilité limitée").
  if (/<html[^>]*class="[^"]*translated-(ltr|rtl)/i.test(body.html ?? "")) {
    return { ok: false, rcs: rcsOf(body), error: 'Page translated by the browser — not saved. Choose "Show original" on LBR.' };
  }
  const list = /consult-search-list/i.test(body.url) ? parseRcsSearchList(body.text) : null;
  const rcs = list ? null : rcsOf(body);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  await mkdir(dir, { recursive: true });
  // gzip: a page with its HTML is ~10x smaller (importCaptures reads .json and .json.gz).
  const file = join(dir, `${list ? "search" : (rcs ?? "unknown")}-${stamp}.json.gz`);
  await writeFile(file, gzipSync(JSON.stringify({ ...body, rcs, capturedAt: new Date().toISOString() })));
  if (list) {
    const { stats, newNumbers, sweep } = await storeListAndSweep(list, body.url, blobs, opts.background ?? false);
    return { ok: true, kind: "list", companies: list.items.length, total: list.total, stats, newNumbers, sweep, file };
  }
  if (!rcs) return { ok: false, error: "No RCS number found on this page — open the company page (or pass it in the snippet).", file };
  const raw: RawCapture = { source: "rcs", externalId: rcs, url: body.url, httpStatus: 200, contentType: "application/json", body: Buffer.from(JSON.stringify({ url: body.url, text: body.text, html: body.html ?? "" })), ext: "json" };
  try {
    const before = new Date();
    const res = await ingest(personRcs, raw, { blobs });
    const parsed = parseRcs(raw);
    const filings = parsed.filings?.length ?? 0;
    // Filings first seen in this capture (for an update round: the new filings since the last pass).
    const [{ n: newFilings }] = (
      await db.execute<{ n: number }>(sql`
        select count(*)::int as n from clean.filings f join staging.source_records s on s.id = f.source_record_id
        where s.source = 'rcs' and s.external_id = ${rcs} and f.first_seen_at >= ${before}`)
    ).rows;
    // PDFs opened before the page was saved can be linked now that their filings exist.
    const linkedNow = await linkPendingDocuments(rcs);
    const round = await recordVisit(rcs, { status: res.status, filingsAfter: filings, newFilings });
    return { ok: true, rcs, status: res.status, name: parsed.facts.name ?? null, filings, newFilings, linkedDocuments: linkedNow, changes: res.changes, inRound: !!round, file };
  } catch (err) {
    if (err instanceof RcsPageError) {
      await recordVisit(rcs, { status: "failed", error: "page not recognised" });
      return { ok: false, rcs, error: "Page saved, but the parser does not recognise this layout yet (it will be re-imported once the parser is updated).", file };
    }
    throw err;
  }
}

/**
 * Kind: async function. Links saved documents to their filings when the documents arrived first (the PDF was
 * opened before the company page was saved). Only fills filings that have no document yet, and only when the
 * company the document was sent for (raw.documents.rcs_number, when known) is the filing's company.
 * @returns `Promise<number>` — how many filings got their document.
 */
export async function linkPendingDocuments(rcs?: string) {
  const res = await db.execute(sql`
    update clean.filings f set document_sha256 = d.sha256
    from raw.documents d, staging.source_records s
    where d.filing_number = f.filing_number and f.document_sha256 is null
      and s.id = f.source_record_id and (d.rcs_number is null or d.rcs_number = s.external_id)
      ${rcs ? sql`and s.source = 'rcs' and s.external_id = ${rcs}` : sql``}`);
  return res.rowCount ?? 0;
}

/** Kind: type alias. A filing document sent by the extension: base64 bytes + where it came from. */
type DocumentBody = { url: string; contentType?: string; data?: string; bytes?: Buffer; filingNumber?: string | null; rcs?: string | null };

/** Kind: function. Do these bytes look like a PDF? (The file starts with "%PDF-", possibly after a few bytes.) */
export const isPdf = (bytes: Buffer) => bytes.subarray(0, 1024).includes("%PDF-");

/**
 * Kind: async function. Stores a filing PDF you opened on LBR: object storage (docs/<2>/<sha256>.pdf, stored
 * once), a `raw.documents` row, and the link from its filing (clean.filings.document_sha256) when the filing
 * number is known (from the document URL, or from the filing row you clicked — sent by the extension).
 * Every check runs BEFORE anything is written: not a PDF, filing not captured yet, filing type not kept,
 * filing of another company, filing already has its document, company outside the document scope
 * (core/document-scope.ts).
 */
export async function storeDocument(body: DocumentBody, blobs = makeBlobStore(config().storage)) {
  const bytes = body.bytes ?? Buffer.from(body.data ?? "", "base64");
  const mime = (body.contentType ?? "application/pdf").split(";")[0].trim();
  const scopeLabel = documentScopeLabel();
  if (!bytes.length) return { ok: false, error: "empty document" };
  if (mime === "text/html") return { ok: false, error: "got a web page, not a document (logged out?)" };
  if (!isPdf(bytes)) return { ok: false, error: "not a PDF (the file does not start with %PDF-)" };
  const sentRcs = normalizeRcs(body.rcs);
  const filingNumber = body.filingNumber ?? body.url.match(/L\d{9}/)?.[0] ?? null;
  // The filing, when its company page was captured: its company, and whether it already has its document.
  const [filing] = filingNumber
    ? (
        await db.execute<{ doc: string | null; rcs: string; company_id: string | null; type: string; details: string[]; wanted: boolean; struck: boolean; kept: boolean }>(sql`
          select f.document_sha256 as doc, s.external_id as rcs, s.company_id, f.type, f.details, ${filingDocumentSql("f")} as wanted,
                 coalesce((select e.status = 'struck_off' from core.companies e where e.id = s.company_id), false) as struck,
                 ${filingDocumentSql("f", peopleFilingsOn(), false)} as kept
          from clean.filings f join staging.source_records s on s.id = f.source_record_id where f.filing_number = ${filingNumber}`)
      ).rows
    : [];
  // Only some filing types keep their document; the type is known only once the company page is saved.
  if (!filing) return { ok: false, error: `Not saved: filing ${filingNumber ?? "?"} is not known yet — save the company page first (its "List of filings" tab).` };
  if (!filing.wanted)
    return filing.struck && filing.kept
      ? { ok: false, skipped: true, error: `Not saved: the company is struck off — only its annual accounts, domiciliation filings / registered-office changes and latest coordinated articles are kept.` }
      : isLatestOnlyType(filing.type)
      ? { ok: false, skipped: true, error: `Not saved: a newer "${filing.type}" filing exists — only the most recent management regulations are kept.` }
      : { ok: false, skipped: true, error: `Not saved: "${filing.type}" is not a kept filing type (${documentFilingsLabel()}).` };
  if (filing && sentRcs && filing.rcs !== sentRcs) return { ok: false, error: `Not saved: filing ${filingNumber} belongs to ${filing.rcs}, not ${sentRcs}.` };
  // A second copy (page refreshed during "Save all documents", or opened twice): nothing is stored or counted again.
  if (filing?.doc) return { ok: true, sha256: filing.doc, bytes: bytes.length, filingNumber, linked: true, alreadySaved: true };
  const rcs = sentRcs ?? filing?.rcs ?? null;
  const [scope] = (
    await db.execute<{ name: string; wanted: boolean }>(sql`
      select e.canonical_name as name, ${documentScopeSql("e")} as wanted from core.companies e
      where e.id = coalesce(
        (select i.company_id from core.company_identifiers i where i.scheme = 'rcs' and i.value = ${rcs ?? ""} limit 1),
        ${filing?.company_id ?? null}::uuid)`)
  ).rows;
  if (!scope) return { ok: false, error: `Not saved: capture the company page first (documents are kept only for ${scopeLabel}).` };
  if (!scope.wanted) return { ok: false, skipped: true, error: `Not saved: ${scope.name} is not in the document scope (${scopeLabel}).` };

  const hash = sha256(bytes);
  const key = blobKey("docs", hash, "pdf");
  await blobs.put(key, bytes, "application/pdf");
  // Remember the filing / company even if the filing is not captured yet: linkPendingDocuments() connects them later.
  await db
    .insert(documents)
    .values({ sha256: hash, blobKey: key, mime: "application/pdf", bytes: bytes.length, filingNumber, rcsNumber: rcs })
    .onConflictDoUpdate({ target: documents.sha256, set: { filingNumber: sql`coalesce(${documents.filingNumber}, ${filingNumber})`, rcsNumber: sql`coalesce(${documents.rcsNumber}, ${rcs})` } });
  let linked = false;
  if (filing) {
    const res = await db.update(filings).set({ documentSha256: hash }).where(and(eq(filings.filingNumber, filingNumber!), isNull(filings.documentSha256)));
    linked = (res.rowCount ?? 0) > 0;
  }
  // Count it in the active round.
  if (rcs && linked) await recordDocument(rcs);
  return { ok: true, sha256: hash, bytes: bytes.length, filingNumber, linked };
}

/** Kind: async function. Runs the server until Ctrl+C. */
export async function startCaptureServer() {
  const cfg = config();
  const dir = resolve(cfg.rcs.capturesDir);
  const blobs = makeBlobStore(cfg.storage);
  const skip = new Set<string>();
  // The server coordinates the extension instances (see coordinator.ts): each checks in every ~10 s, asks
  // /coord/next for its company, and is told when another instance has the company on its page.
  const coord = new Coordinator();
  // Page opens of all instances are spaced CLAIM_GAP_MS apart (LBR sees a steady pace, not bursts).
  const CLAIM_GAP_MS = Math.max(0, Number(process.env.CLAIM_GAP_MS ?? 3000));
  let nextSlot = 0;
  const STOP_MS = 30 * 60_000;
  const idOf = (v: unknown) => String(v ?? "").slice(0, 64);
  // Run log of the instances: what each decided per company (docs saved / skipped and why, failures, reloads,
  // collisions, stops). In the journal (🧭 lines), in <data>/logs/extension-YYYY-MM-DD.jsonl, and the last 1000
  // events at GET /coord/log — so a run can be checked afterwards.
  const logDir = join(dirname(dir), "logs");
  const events: Record<string, unknown>[] = [];
  /** Database record of the run log (core/capture-runs.ts); a failure is logged, never breaks the run. */
  const dbEvent = (e: Parameters<typeof recordEvent>[0]) => recordEvent(e).catch((err) => console.error("run record:", err instanceof Error ? err.message : err));
  // The work is always done in a round (core/rounds.ts ensureRound): checked when an instance asks for its next
  // company, at most once a minute; companies found since (not captured yet) are added to the active round every
  // 10 minutes, whatever its kind.
  /** Discovery: search word → the window that holds it (until it is booked, or the claim expires). */
  const searchClaims = new Map<string, { id: string; until: number }>();
  const SEARCH_CLAIM_MS = 3 * 60_000;
  let roundCheckAt = 0;
  let roundAddAt = 0;
  const roundForWork = async () => {
    const now = Date.now();
    if (now < roundCheckAt) return;
    roundCheckAt = now + 60_000;
    const out = await ensureRound();
    if (out.closed) {
      console.log(`⏹  round finished: ${out.closed}`);
      dbEvent({ instanceId: "", rcs: null, event: "round-close", detail: `${out.closed}: no company left` });
    }
    if (out.started && out.round) {
      const items = (await roundStats(out.round.id)).total;
      console.log(`🔁 round started by itself: ${out.round.name} — ${items} companies`);
      dbEvent({ instanceId: "", rcs: null, event: "round-start", detail: `${out.round.name} (${out.round.kind}, ${items} companies)` });
      roundAddAt = now + 600_000;
    } else if (out.round && now >= roundAddAt) {
      roundAddAt = now + 600_000;
      const added = await addUncaptured(out.round.id, out.round.scope);
      if (added) {
        console.log(`➕ ${added} companies found since added to ${out.round.name}`);
        dbEvent({ instanceId: "", rcs: null, event: "round-add", detail: `${added} companies found since added to ${out.round.name}` });
      }
    }
  };
  const server = createServer(async (req, res) => {
    try {
      const origin = req.headers.origin;
      if (!allowedOrigin(origin)) return send(res, 403, { ok: false, error: "origin not allowed" });
      const reply = (status: number, body: unknown) => send(res, status, body, origin);
      if (req.method === "OPTIONS") return reply(204, {});
      if (req.method === "GET" && req.url?.startsWith("/doc/")) return await serveDocument(res, new URL(req.url, "http://localhost"), blobs);
      if (!authorized(req)) return reply(401, { ok: false, error: "unauthorized: set the engine token in the extension popup (Connection)" });
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${CAPTURE_PORT}`);
      // The work list: the active round's pending companies, or (no round) the not-yet-captured companies.
      // `id`: the asking instance — the other instances' companies are left out of its list.
      const queue = async (n: number, filter = "", id = "") => {
        const busy = coord.taken(id);
        const items = (await activeRound()) ? await nextItems(n + busy.size) : await nextCompanies(new Set([...skip, ...busy]), n, filter);
        return items.filter((q) => !busy.has(q.rcs)).slice(0, n);
      };
      const roundInfo = async () => {
        const r = await activeRound();
        return r ? { id: r.id, name: r.name, kind: r.kind, scope: r.scope, startedAt: r.startedAt, stats: await roundStats(r.id) } : null;
      };
      if (req.method === "GET" && url.pathname === "/next") return reply(200, { ok: true, next: (await queue(5)).map((q) => q.rcs) });
      // Richer data for the extension popup / panel.
      if (req.method === "GET" && url.pathname === "/queue") {
        const n = Math.min(50, Number(url.searchParams.get("n")) || 10);
        return reply(200, { ok: true, round: await roundInfo(), items: await queue(n, url.searchParams.get("filter") ?? "", idOf(url.searchParams.get("id"))), instances: coord.live().length });
      }
      // ---- coordination of the extension instances (extension 0.11+)
      // Check-in, every ~10 s: who I am, which company my page shows. Answer: is it mine, stop?, how many run.
      if (req.method === "POST" && url.pathname === "/coord/beat") {
        const b = await readJson<{ id?: string; rcs?: string | null; state?: string; filter?: string }>(req);
        const id = idOf(b.id);
        if (!id) return reply(400, { ok: false, error: "id required" });
        const { mine } = coord.beat(id, normalizeRcs(b.rcs ?? null), { state: String(b.state ?? "").slice(0, 20), filter: String(b.filter ?? "").slice(0, 40) });
        touchRun(id).catch(() => {});
        return reply(200, { ok: true, mine, stop: coord.stopped(), instances: coord.live().length });
      }
      // "I am done with `done` (or gave up on it): what next?" The server picks a company no instance has.
      if (req.method === "POST" && url.pathname === "/coord/next") {
        const b = await readJson<{ id?: string; done?: string | null; filter?: string; mode?: string }>(req);
        const id = idOf(b.id);
        if (!id) return reply(400, { ok: false, error: "id required" });
        const stop = coord.stopped();
        if (stop) return reply(200, { ok: true, rcs: null, stop });
        // Discovery autopilot (extension 0.14+): the next search — pending name searches first, then the sweep's
        // words — that no other discovery window holds. Page opens share the same spacing as company opens.
        if (b.mode === "discovery") {
          const now = Date.now();
          for (const [t, c] of searchClaims) if (c.until < now || c.id === id) searchClaims.delete(t);
          const item = (await nextSweepItems(20)).find((x) => !searchClaims.has(x.term)) ?? null;
          let waitMs = 0;
          if (item) {
            searchClaims.set(item.term, { id, until: now + SEARCH_CLAIM_MS });
            const slot = Math.max(now, nextSlot);
            nextSlot = slot + CLAIM_GAP_MS;
            waitMs = slot - now;
          }
          return reply(200, { ok: true, term: item?.term ?? null, origin: item?.origin ?? null, name: item?.name ?? null, waitMs, instances: coord.live().length });
        }
        await roundForWork();
        const items = await queue(30, String(b.filter ?? ""), id);
        const rcs = coord.next(id, items.map((q) => q.rcs), normalizeRcs(b.done ?? null)); // synchronous pick
        let waitMs = 0;
        if (rcs) {
          const now = Date.now();
          const slot = Math.max(now, nextSlot);
          nextSlot = slot + CLAIM_GAP_MS;
          waitMs = slot - now;
        }
        // The timing variant for this company's documents (telemetry.ts: arms are compared on the same mix).
        return reply(200, { ok: true, rcs, waitMs, instances: coord.live().length, arm: rcs ? pickArm() : null });
      }
      // The instance stopped its autopilot: its company is free.
      if (req.method === "POST" && url.pathname === "/coord/leave") {
        const b = await readJson<{ id?: string }>(req);
        coord.leave(idOf(b.id));
        return reply(200, { ok: true });
      }
      // Stop every instance (Stop all, or LBR's access limit met in one of them: the quota is per account).
      if (req.method === "POST" && url.pathname === "/coord/stop") {
        const b = await readJson<{ reason?: string }>(req);
        const reason = String(b.reason ?? "").slice(0, 200) || "stopped from another window.";
        coord.stopAll(reason, STOP_MS);
        console.log(`⛔ all instances stop: ${reason}`);
        return reply(200, { ok: true });
      }
      // Start pressed in any instance: lifts the stop for all.
      if (req.method === "POST" && url.pathname === "/coord/resume") {
        await readJson(req);
        coord.resume();
        return reply(200, { ok: true });
      }
      if (req.method === "POST" && url.pathname === "/coord/log") {
        const b = await readJson<{ id?: string; rcs?: string; event?: string; detail?: string; ext?: string }>(req);
        const e = { t: new Date().toISOString(), id: idOf(b.id).slice(0, 8), rcs: normalizeRcs(b.rcs ?? null), event: String(b.event ?? "").slice(0, 40), detail: String(b.detail ?? "").slice(0, 300), ext: String(req.headers["x-fundhub-ext"] ?? "").slice(0, 12) };
        events.push(e);
        if (events.length > 1000) events.splice(0, events.length - 1000);
        dbEvent({ instanceId: idOf(b.id), rcs: e.rcs, event: e.event, detail: e.detail, ext: e.ext });
        console.log(`🧭 [${e.id}] ${e.rcs ?? "-"} ${e.event}${e.detail ? ` — ${e.detail}` : ""}`);
        mkdir(logDir, { recursive: true })
          .then(() => appendFile(join(logDir, `extension-${e.t.slice(0, 10)}.jsonl`), JSON.stringify(e) + "\n"))
          .catch(() => {});
        return reply(200, { ok: true });
      }
      // Document-click traces (telemetry.ts): one per click, appended to logs/docs-YYYY-MM-DD.jsonl.
      if (req.method === "POST" && url.pathname === "/telemetry/doc") {
        const t = cleanTrace(await readJson<unknown>(req), { t: new Date().toISOString(), ext: String(req.headers["x-fundhub-ext"] ?? "").slice(0, 12) });
        if (!t) return reply(400, { ok: false, error: "bad trace" });
        mkdir(logDir, { recursive: true })
          .then(() => appendFile(join(logDir, `docs-${t.t.slice(0, 10)}.jsonl`), JSON.stringify(t) + "\n"))
          .catch(() => {});
        return reply(200, { ok: true });
      }
      // What works: arms, background vs visible tabs, actions, throughput. ?hours=24 (default), max 30 days.
      if (req.method === "GET" && url.pathname === "/telemetry/summary") {
        const hours = Math.min(720, Math.max(1, Number(url.searchParams.get("hours")) || 24));
        const since = new Date(Date.now() - hours * 3600_000).toISOString();
        const files = (await readdir(logDir).catch(() => [] as string[])).filter((f) => /^docs-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f) && f.slice(5, 15) >= since.slice(0, 10)).sort();
        const traces: DocTrace[] = [];
        for (const f of files)
          for (const line of (await readFile(join(logDir, f), "utf8")).split("\n")) {
            if (!line) continue;
            try {
              const t = JSON.parse(line) as DocTrace;
              if (t.t >= since) traces.push(t);
            } catch {}
          }
        const uploads: UploadRow[] = [];
        for (const f of (await readdir(logDir).catch(() => [] as string[])).filter((f) => /^uploads-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f) && f.slice(8, 18) >= since.slice(0, 10)).sort())
          for (const line of (await readFile(join(logDir, f), "utf8")).split("\n")) {
            if (!line) continue;
            try {
              const u = JSON.parse(line) as UploadRow;
              if (u.t >= since) uploads.push(u);
            } catch {}
          }
        return reply(200, { ok: true, hours, ...summarize(traces), uploads: summarizeUploads(uploads) });
      }
      if (req.method === "GET" && url.pathname === "/coord/log") {
        const n = Math.min(1000, Number(url.searchParams.get("n")) || 200);
        return reply(200, { ok: true, events: events.slice(-n) });
      }
      // The instances running now (popup / console).
      // The runs of the autopilot windows, recorded in the database (ops.lbr_capture_runs), most recent first.
      if (req.method === "GET" && url.pathname === "/runs") return reply(200, { ok: true, runs: await listRuns(Math.min(500, Number(url.searchParams.get("n")) || 50)) });
      if (req.method === "GET" && url.pathname === "/coord") {
        const t = Date.now();
        return reply(200, { ok: true, stop: coord.stopped(), instances: coord.live().map((i) => ({ ...i, seenAgoS: Math.round((t - i.lastSeen) / 1000) })) });
      }
      // Capture rounds ("loops"): status, register, control.
      if (req.method === "GET" && url.pathname === "/round") return reply(200, { ok: true, round: await roundInfo() });
      if (req.method === "GET" && url.pathname === "/rounds") return reply(200, { ok: true, rounds: await listRounds() });
      if (req.method === "POST" && url.pathname === "/round/start") {
        const b = await readJson<{ kind: "initial" | "update"; filter?: RoundScope["filter"]; text?: string; skipDays?: number; name?: string }>(req);
        if (b.kind !== "initial" && b.kind !== "update") return reply(400, { ok: false, error: "kind must be initial or update" });
        const scope: RoundScope = { filter: b.filter ?? "all", ...(b.text ? { text: b.text } : {}), ...(b.skipDays ? { skipCapturedWithinDays: Number(b.skipDays) } : {}) };
        const out = await db.transaction(async (tx) => {
          await withActor(tx, "extension");
          return startRound({ kind: b.kind, scope, name: b.name, actor: "extension" }, tx);
        });
        console.log(`🔁 round started: ${out.round.name} — ${out.items} companies`);
        return reply(200, { ok: true, round: await roundInfo() });
      }
      if (req.method === "POST" && url.pathname === "/round/close") {
        const r = await db.transaction(async (tx) => {
          await withActor(tx, "extension");
          return closeRound(tx);
        });
        if (r) console.log(`⏹  round closed: ${r.name}`);
        return reply(200, { ok: true, closed: r?.name ?? null });
      }
      if (req.method === "POST" && url.pathname === "/round/reset-skipped") return reply(200, { ok: true, reset: await resetSkipped(), round: await roundInfo() });
      // LBR search sweep: the plan of searches YOU run, one click each (see packages/engine-db/src/core/sweep.ts).
      if (req.method === "GET" && url.pathname === "/sweep") {
        const n = Math.min(50, Number(url.searchParams.get("n")) || 6);
        return reply(200, { ok: true, sweep: { ...(await sweepStats()), names: await nameSearchStats() }, next: await nextSweepItems(n) });
      }
      if (req.method === "POST" && url.pathname === "/sweep/plan") {
        const planned = { ...(await planSweep()), names: await planNameSearches() };
        console.log(`🔎 search sweep planned: ${JSON.stringify(planned)}`);
        return reply(200, { ok: true, planned, sweep: await sweepStats(), next: await nextSweepItems(6) });
      }
      if (req.method === "POST" && url.pathname === "/sweep/skip") {
        const { term } = await readJson<{ term: string }>(req);
        await skipSweepTerm(term);
        await db.execute(sql`update ops.lbr_name_searches set status = 'skipped' where term = ${foldTerm(term)} and status = 'pending'`);
        return reply(200, { ok: true, sweep: await sweepStats(), next: await nextSweepItems(6) });
      }
      if (req.method === "POST" && url.pathname === "/sweep/reset-skipped") {
        await db.execute(sql`update ops.lbr_name_searches set status = 'pending' where status = 'skipped'`);
        return reply(200, { ok: true, reset: await resetSkippedSweep(), next: await nextSweepItems(6) });
      }
      if (req.method === "GET" && url.pathname === "/stats") return reply(200, { ok: true, stats: await captureStats() });
      if (req.method === "GET" && url.pathname === "/company") {
        const rcs = normalizeRcs(url.searchParams.get("rcs"));
        return reply(200, { ok: !!rcs, company: rcs ? await companyStatus(rcs) : null });
      }
      if (req.method === "POST" && url.pathname === "/capture") {
        const body = await readJson<CaptureBody>(req);
        const ext = req.headers["x-fundhub-ext"];
        if (body && typeof ext === "string" && ext) body.ext = ext.slice(0, 20);
        if (!body?.text || !body.url?.startsWith(ALLOWED_ORIGIN)) return reply(400, { ok: false, error: "Not an LBR page" });
        // Results pages: booked at once, companies stored in the background (the panel's next search is ready).
        const out = await storeCapture(body, dir, blobs, { background: true });
        console.log("kind" in out && out.kind === "list" ? `✓ search list — ${out.companies} companies, ${out.newNumbers} new${out.sweep ? ` · sweep "${out.sweep.term}"${out.sweep.capped ? " (list full)" : ""}, +${out.sweep.addedWords} words` : ""}` : out.ok ? `✓ ${out.rcs} ${out.status} — ${out.name} (${out.filings} filings)` : `✘ ${out.rcs ?? "?"} ${out.error}`);
        return reply(200, { ...out, round: await roundInfo(), nextItems: await queue(3), next: (await queue(5)).map((q) => q.rcs), sweepNext: await nextSweepItems(6) });
      }
      if (req.method === "GET" && url.pathname === "/filings") {
        // Which filings of a company are known and which already have their document (for "save all documents").
        const rcs = normalizeRcs(url.searchParams.get("rcs"));
        if (!rcs) return reply(400, { ok: false, error: "rcs required" });
        const rows = (
          await db.execute<{ filing_number: string; has_documents: boolean; saved: boolean; wanted: boolean }>(sql`
            select f.filing_number, f.has_documents, f.document_sha256 is not null as saved, ${filingDocumentSql("f")} as wanted
            from clean.filings f join staging.source_records s on s.id = f.source_record_id
            where s.source = 'rcs' and s.external_id = ${rcs}`)
        ).rows;
        return reply(200, { ok: true, rcs, filings: rows });
      }
      if (req.method === "POST" && url.pathname === "/document") {
        // Extension 0.8.4+: the PDF as raw bytes (25% less to upload than base64 JSON), details in the query.
        // Older versions: JSON with base64 `data`.
        const raw = /^application\/pdf/i.test(req.headers["content-type"] ?? "");
        const tRead = Date.now();
        // Extension 0.13+: the PDF gzipped (Content-Encoding: gzip, ~11% fewer bytes on the uplink).
        const gz = raw && /gzip/i.test(String(req.headers["content-encoding"] ?? ""));
        const wire = raw ? await readRaw(req) : null;
        const bytes = wire && gz ? gunzipSync(wire, { maxOutputLength: MAX_BODY }) : wire;
        const body: DocumentBody = raw
          ? { url: url.searchParams.get("url") ?? "", contentType: "application/pdf", bytes: bytes!, filingNumber: url.searchParams.get("filing") || null, rcs: url.searchParams.get("rcs") || null }
          : await readJson<DocumentBody>(req);
        if (!(body?.data || body?.bytes?.length) || !body.url?.startsWith(ALLOWED_ORIGIN)) return reply(400, { ok: false, error: "Not an LBR document" });
        const tStore = Date.now();
        const out = await storeDocument(body, blobs);
        // Upload timing (telemetry.ts summarizeUploads): body arrival = the PC's uplink; store = the engine.
        const up: UploadRow = { t: new Date().toISOString(), bytes: body.bytes?.length ?? Math.round(((body.data ?? "").length * 3) / 4), readMs: tStore - tRead, storeMs: Date.now() - tStore, ok: !!out.ok };
        // Extension 0.13+: bytes on the wire (gzipped), which upload lane (connection) carried it, time queued in the browser.
        if (wire) up.wireBytes = wire.length;
        const lane = (url.searchParams.get("lane") ?? "").slice(0, 20);
        if (lane) up.lane = lane;
        const queuedMs = Number(url.searchParams.get("qms"));
        if (Number.isFinite(queuedMs) && queuedMs >= 0) up.queuedMs = Math.round(queuedMs);
        // The run it came from (extension 0.14+): counted in ops.lbr_capture_runs.
        const inst = idOf(url.searchParams.get("inst"));
        if (inst && out.ok && !out.alreadySaved) countRunDocument(inst).catch(() => {});
        mkdir(logDir, { recursive: true })
          .then(() => appendFile(join(logDir, `uploads-${up.t.slice(0, 10)}.jsonl`), JSON.stringify(up) + "\n"))
          .catch(() => {});
        let path = "";
        try {
          path = new URL(body.url).pathname; // logged to learn LBR's document URLs (direct downloads would be faster)
        } catch {
          /* not a URL */
        }
        console.log(`${out.ok ? (out.alreadySaved ? `📄 ${out.filingNumber} already saved — skipped` : `📄 ${out.filingNumber ?? "?"} saved (${out.bytes} bytes${out.linked ? ", linked to filing" : ""})`) : `✘ document: ${out.error}`} ${path}`);
        return reply(200, out);
      }
      if (req.method === "POST" && url.pathname === "/skip") {
        const { rcs, reason, id } = await readJson<{ rcs: string; reason?: string; id?: string }>(req);
        const n = normalizeRcs(rcs);
        // LBR sent the tab to its home page instead of this company (extension 0.14+): twice, an hour apart or more,
        // and the number is marked not found (core/capture-runs.ts recordNotShown) — it leaves the lists for good.
        if (n && reason === "home") {
          const ns = await recordNotShown(n, idOf(id)).catch((err) => (console.error("not-shown:", err instanceof Error ? err.message : err), null));
          if (ns?.marked) {
            console.log(`∅ ${n} marked not found on LBR (not shown ${ns.times} times)`);
            return reply(200, { ok: true, notFound: true, round: await roundInfo(), next: (await queue(5)).map((q) => q.rcs) });
          }
        }
        // In a round the skip is recorded (and "Reset skipped" brings it back); otherwise only for this session.
        if (n && !(await skipItem(n))) skip.add(n);
        return reply(200, { ok: true, round: await roundInfo(), next: (await queue(5)).map((q) => q.rcs) });
      }
      return reply(404, { ok: false, error: "not found" });
    } catch (err) {
      // The browser gave up on an upload (closed tab, network drop): one line, not a stack trace.
      if ((err as NodeJS.ErrnoException)?.code === "ECONNRESET" || (err as Error)?.message === "aborted") {
        console.log(`✘ upload aborted by the browser (${req.method} ${req.url?.split("?")[0]})`);
        return;
      }
      if (err instanceof BodyTooLargeError) return send(res, 413, { ok: false, code: "toolarge", error: err.message }, req.headers.origin);
      console.error("capture error:", err);
      return send(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) }, req.headers.origin);
    }
  });
  // Large PDFs over a slow uplink can take minutes: Node's default (5 min for a whole request, checked every
  // 30 s, answered with 408) cut uploads off. Allow 15 min; headers must still arrive within 1 min.
  server.requestTimeout = 15 * 60_000;
  server.headersTimeout = 60_000;
  server.listen(CAPTURE_PORT, CAPTURE_HOST, () => {
    console.log(`📥 FundHub capture server on http://${CAPTURE_HOST}:${CAPTURE_PORT} — accepting LBR pages and documents (snippet / FundHub extension) only.`);
    console.log(CAPTURE_TOKEN ? "   Token required (CAPTURE_TOKEN set): remote access through the proxy is enabled." : "   No CAPTURE_TOKEN: local requests only (proxied requests are refused).");
    console.log(`   Captures are also saved in ${dir}`);
    console.log("   Browse LBR in your Chrome, open a company page, run the snippet. Ctrl+C to stop.");
  });
}

/**
 * Kind: async function. Re-ingests saved capture files (after a parser fix). Already-stored identical pages
 * come back "unchanged", so it is safe to run on the whole folder.
 */
export async function importCaptures(dir?: string) {
  const folder = dir ?? resolve(config().rcs.capturesDir);
  const blobs = makeBlobStore(config().storage);
  const stats: Record<string, number> = {};
  // Sorted by name without the .gz: old .json and new .json.gz files of one company stay in time order.
  const files = (await readdir(folder)).filter((x) => x.endsWith(".json") || x.endsWith(".json.gz")).sort((a, b) => a.replace(/\.gz$/, "").localeCompare(b.replace(/\.gz$/, "")));
  for (const f of files) {
    const buf = await readFile(join(folder, f));
    const body = JSON.parse((f.endsWith(".gz") ? gunzipSync(buf) : buf).toString("utf8")) as CaptureBody;
    // Pages translated by the browser are not LBR's text: never import them.
    if (/<html[^>]*class="[^"]*translated-(ltr|rtl)/i.test(body.html ?? "")) {
      stats.translated_skipped = (stats.translated_skipped ?? 0) + 1;
      continue;
    }
    const list = /consult-search-list/i.test(body.url) ? parseRcsSearchList(body.text) : null;
    if (list) {
      const { stats: st } = await storeListAndSweep(list, body.url, blobs);
      stats.list_rows = (stats.list_rows ?? 0) + list.items.length;
      for (const [k, v] of Object.entries(st)) stats[`list_${k}`] = (stats[`list_${k}`] ?? 0) + v;
      continue;
    }
    const rcs = rcsOf(body);
    if (!rcs) {
      stats.no_rcs = (stats.no_rcs ?? 0) + 1;
      continue;
    }
    const raw: RawCapture = { source: "rcs", externalId: rcs, url: body.url, httpStatus: 200, contentType: "application/json", body: Buffer.from(JSON.stringify({ url: body.url, text: body.text, html: body.html ?? "" })), ext: "json" };
    try {
      const res = await ingest(personRcs, raw, { blobs });
      stats[res.status] = (stats[res.status] ?? 0) + 1;
    } catch (err) {
      const k = err instanceof RcsPageError ? "unrecognised" : "failed";
      stats[k] = (stats[k] ?? 0) + 1;
    }
  }
  return stats;
}
