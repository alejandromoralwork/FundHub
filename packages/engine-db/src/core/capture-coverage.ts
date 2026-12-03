/**
 * FILE: packages/engine-db/src/core/capture-coverage.ts
 * PART: shared package (packages/engine-db) — how far the LBR capture has got
 * WHAT IT DOES: One read of the coverage of the LBR capture, for the admin console's "LBR coverage" page:
 *   - discovery: RCS numbers known per prefix vs the highest number seen, the search sweep's words, name searches,
 *     numbers found per day;
 *   - companies: known, captured, marked not found, still to capture (all and in the document scope), per day;
 *   - documents: for captured companies in the document scope, the kept PDFs (filingDocumentSql) saved vs missing,
 *     companies complete vs missing some, PDFs saved per day;
 *   - not found: numbers marked not found, and numbers LBR did not show once (one more time → not found);
 *   - runs: the extension's recent runs (core/capture-runs.ts).
 *   Reads only; the same rules as the capture server (documentScopeSql, filingDocumentSql), so the figures match
 *   the extension's "Missing documents" filter.
 * WHERE IT RUNS: admin console (server side), engine CLI.
 */

import { sql } from "drizzle-orm";
import { db, type EngineTx } from "../client";
import { listRuns, NOT_SHOWN_TIMES } from "./capture-runs";
import { documentScopeSql, filingDocumentSql } from "./document-scope";
import { sweepStats } from "./sweep";

/** Kind: constant. How many days the "per day" series go back. */
export const COVERAGE_DAYS = 14;

/** Kind: function. A query on a table that may not exist yet (pending migration): null instead of an error. */
async function orMissing<T>(p: Promise<T>): Promise<T | null> {
  try {
    return await p;
  } catch (err) {
    if (/does not exist/.test(String((err as { message?: string })?.message ?? err))) return null;
    throw err;
  }
}

/** Kind: async function. Everything the LBR coverage page shows. */
export async function captureCoverage(tx: EngineTx = db) {
  const [sweep, companies, docs, names, daily, notFound, notShown, runs] = await Promise.all([
    sweepStats(tx),
    tx.execute<{ known: number; captured: number; not_found: number; remaining: number; scope_known: number; scope_captured: number; scope_remaining: number; captured_today: number }>(sql`
      with nums as (
        select distinct on (i.value) i.value as rcs, ${documentScopeSql("e")} as in_scope
        from core.company_identifiers i join core.companies e on e.id = i.company_id
        where i.scheme = 'rcs' order by i.value, ${documentScopeSql("e")} desc
      ),
      st as (select external_id as rcs, state, first_seen_at from staging.source_records where source = 'rcs' and state in ('found', 'not_found'))
      select count(*)::int as known,
             count(*) filter (where st.state = 'found')::int as captured,
             count(*) filter (where st.state = 'not_found')::int as not_found,
             count(*) filter (where st.state is null)::int as remaining,
             count(*) filter (where n.in_scope)::int as scope_known,
             count(*) filter (where n.in_scope and st.state = 'found')::int as scope_captured,
             count(*) filter (where n.in_scope and st.state is null)::int as scope_remaining,
             count(*) filter (where st.state = 'found' and st.first_seen_at >= current_date)::int as captured_today
      from nums n left join st on st.rcs = n.rcs`),
    tx.execute<{ companies: number; complete: number; missing_companies: number; wanted: number; saved: number; missing: number; struck_companies: number; filings: number; all_saved: number }>(sql`
      with f as (
        select s.company_id, f.document_sha256 is not null as saved
        from clean.filings f join staging.source_records s on s.id = f.source_record_id join core.companies e on e.id = s.company_id
        where s.source = 'rcs' and s.state = 'found' and ${documentScopeSql("e")} and f.has_documents and ${filingDocumentSql("f")}
      ),
      per as (select company_id, count(*) filter (where not saved) as missing from f group by company_id)
      select (select count(*) from per)::int as companies,
             (select count(*) from per where missing = 0)::int as complete,
             (select count(*) from per where missing > 0)::int as missing_companies,
             (select count(*) from f)::int as wanted,
             (select count(*) from f where saved)::int as saved,
             (select count(*) from f where not saved)::int as missing,
             (select count(*) from core.companies e where e.status = 'struck_off' and exists (select 1 from per where per.company_id = e.id))::int as struck_companies,
             (select count(*) from clean.filings)::int as filings,
             (select count(*) from clean.filings where document_sha256 is not null)::int as all_saved`),
    tx.execute<{ status: string; n: number }>(sql`select status, count(*)::int as n from ops.lbr_name_searches group by status order by 2 desc`),
    tx.execute<{ day: string; numbers: number; searches: number; captured: number; documents: number }>(sql`
      with days as (select d::date as day from generate_series(current_date - ${COVERAGE_DAYS - 1}::int, current_date, interval '1 day') d)
      select to_char(days.day, 'YYYY-MM-DD') as day,
             (select count(*) from staging.source_records s where s.source = 'lbr_bulk' and s.first_seen_at::date = days.day)::int as numbers,
             (select count(*) from ops.lbr_search_words w where w.searched_at::date = days.day)::int as searches,
             (select count(*) from staging.source_records s where s.source = 'rcs' and s.state = 'found' and s.first_seen_at::date = days.day)::int as captured,
             (select count(*) from raw.documents d where d.downloaded_at::date = days.day)::int as documents
      from days order by days.day`),
    tx.execute<{ rcs: string; name: string | null; at: string }>(sql`
      select s.external_id as rcs, e.canonical_name as name, s.first_seen_at as at
      from staging.source_records s left join core.company_identifiers i on i.scheme = 'rcs' and i.value = s.external_id
      left join core.companies e on e.id = i.company_id
      where s.source = 'rcs' and s.state = 'not_found' order by s.first_seen_at desc limit 50`),
    // ops.lbr_capture_events / _runs come with migration 0011: until it runs, these parts are empty (missing: true).
    orMissing(tx.execute<{ rcs: string; times: number; last: string }>(sql`
      select ev.rcs, count(distinct date_trunc('hour', ev.at))::int as times, max(ev.at) as last
      from ops.lbr_capture_events ev
      where ev.event = 'not-shown' and ev.rcs is not null
        and not exists (select 1 from staging.source_records s where s.source = 'rcs' and s.external_id = ev.rcs)
      group by ev.rcs order by max(ev.at) desc limit 50`).then((r) => r.rows)),
    orMissing(listRuns(20)),
  ]);
  return {
    sweep,
    companies: companies.rows[0],
    documents: docs.rows[0],
    nameSearches: names.rows,
    daily: daily.rows,
    notFound: notFound.rows,
    notShown: notShown ?? [],
    notShownTimes: NOT_SHOWN_TIMES,
    runs: runs ?? [],
    runsTablesMissing: notShown === null || runs === null,
  };
}
