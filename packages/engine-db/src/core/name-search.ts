/**
 * FILE: packages/engine-db/src/core/name-search.ts
 * PART: shared package (packages/engine-db) — engine core
 * WHAT IT DOES: Finds the RCS number of companies the engine knows only from the CSSF or GLEIF (no RCS number),
 *   by searching their NAME on LBR. Goal: every company of the document scope on LBR, with its PDFs.
 *   - planNameSearches(): one search per such company (service providers; optionally fund managers), with the
 *     distinctive words of its name as the search text.
 *   - The searches come first in the extension's search sweep (nextSweepItems). The person runs them; LBR
 *     answers with a results page that the extension sends as usual.
 *   - recordNameSearch(): matches that page to the company. A result is THE company when its core name is the same
 *     (legal forms, "(Luxembourg)", punctuation and the many "Luxembourg branch" wordings ignored) and both are,
 *     or both are not, a branch. Exactly one → the company gets that RCS number (or, if another company already
 *     has it, the two are merged: same company seen from two registers) and joins the work list, where it comes
 *     first (document scope). Several or none → "ambiguous" / "no_match", with the results kept for review.
 *   Name similarity alone is not trusted: "Accenture (Luxembourg) S.à r.l." and "Accenture SCA" are different
 *   companies, and branches of a bank are not its Luxembourg subsidiary.
 * WHERE IT RUNS: engine (capture server, CLI).
 */
import { sql } from "drizzle-orm";
import { db, type EngineTx } from "../client";
import { lbrNameSearches, type NameSearchCandidate } from "../schema";
import { documentScopeSql } from "./document-scope";
import { mergeCompanies, recomputeCompany, withActor } from "./entity";
import { foldTerm } from "./sweep";

/** Kind: constant. Phrases that make a name a Luxembourg branch of a foreign company (folded, regex). */
const BRANCH_PATTERNS = [
  /\bsuccursales?\s*(\(s\))?\s+luxembourgeoises?\s*(\(s\))?\s+(de|du|d)\b/g,
  /\bluxembourg\s+subsidiar(y|ies)\s*(\(ies\))?\s+of\b/g,
  /\b(luxembourg|luxemburg)\s+branch(es)?\b/g,
  /\bbranch\s+(in|of)\s+(luxembourg|luxemburg)\b/g,
  /\bsuccursale\s+(de|du|en|a|au)\s+(luxembourg|luxemburg)\b/g,
  /\bsuccursale\s+(luxembourg|luxembourgeoise)\b/g,
  /\b(zweig)?niederlassung\s+(luxemburg|luxembourg)\b/g,
  /\bbranch\b/g,
  /\bsuccursale\b/g,
];
/** Kind: constant. Legal-form and designation words (after dots are removed), ignored when comparing names. */
const LEGAL = new Set([
  "sa", "s", "a", "sarl", "rl", "sas", "se", "sca", "scs", "scsp", "sc", "sci", "snc", "secs", "srl", "scrl", "sl", "spa", "sprl",
  "asbl", "gmbh", "ag", "aktiengesellschaft", "kg", "kgaa", "plc", "ltd", "limited", "llp", "lp", "llc", "inc", "corp", "nv", "bv",
  "ab", "as", "oyj", "psf",
]); // fund / holding labels (sicav, raif, sif, sicar, spf…) stay in the core: a fund is not its manager

/** Kind: constant. Legal forms told apart when both names state one (folded words → family). */
const FORMS: [string[], string][] = [
  [["sa", "rl"], "sarl"], [["s", "a", "rl"], "sarl"], [["s", "a", "r", "l"], "sarl"], [["s", "ar", "l"], "sarl"], [["sarl"], "sarl"],
  [["sca"], "sca"], [["scs"], "scs"], [["scsp"], "scsp"], [["se"], "se"], [["sas"], "sas"], [["sa"], "sa"], [["s", "a"], "sa"],
  [["gmbh"], "gmbh"], [["ag"], "ag"], [["aktiengesellschaft"], "ag"], [["plc"], "plc"], [["ltd"], "ltd"], [["limited"], "ltd"],
  [["llp"], "llp"], [["lp"], "lp"], [["llc"], "llc"], [["inc"], "inc"], [["nv"], "nv"], [["bv"], "bv"], [["ab"], "ab"],
  [["spa"], "spa"], [["srl"], "srl"], [["sl"], "sl"], [["asbl"], "asbl"], [["scrl"], "scrl"], [["snc"], "snc"], [["secs"], "secs"],
];
/** Kind: constant. Legal forms only a Luxembourg company has: such a record is never a foreign company's branch. */
const LUX_ONLY_FORMS = new Set(["sarl", "scs", "scsp", "sca", "secs", "snc", "asbl"]);

/** Kind: function. The legal form a folded, dot-free word list states (the last one found), or null. */
function legalForm(words: string[]): string | null {
  let found: string | null = null;
  for (let i = 0; i < words.length; i++)
    for (const [seq, form] of FORMS)
      if (seq.every((w, k) => words[i + k] === w)) {
        found = form;
        i += seq.length - 1;
        break;
      }
  return found;
}

/** Kind: function. The comparable core of a name, whether it is a Luxembourg branch, and its legal form. */
export function coreName(name: string): { core: string; branch: boolean; form: string | null } {
  let s = foldTerm(name).replace(/&/g, " and ");
  let branch = false;
  for (const re of BRANCH_PATTERNS) {
    const t = s.replace(re, " ");
    if (t !== s) branch = true;
    s = t;
  }
  s = s
    .replace(/\(\s*(luxembourg|luxemburg|lux)\s*\)/g, " ") // "Ogier Global (Luxembourg)"
    .replace(/\./g, "") // "S.à r.l." → "sa rl", "S.A." → "sa"
    .replace(/[^\p{L}\p{N}]+/gu, " ");
  const words = s.split(" ").filter(Boolean);
  const kept = words.filter((w) => !LEGAL.has(w));
  return { core: (kept.length ? kept : words).join(" "), branch, form: legalForm(words) };
}

/** Kind: function. The LBR search text for a name: its core words (LBR matches whole words), at most 5. */
export function searchTermFor(name: string): string {
  const { core } = coreName(name);
  const words = core.split(" ").filter((w) => w.length > 1 || /\d/.test(w));
  return (words.length ? words : core.split(" ")).slice(0, 5).join(" ");
}

const jaccard = (a: string, b: string) => {
  const x = new Set(a.split(" ")),
    y = new Set(b.split(" "));
  const inter = [...x].filter((w) => y.has(w)).length;
  return inter / (new Set([...x, ...y]).size || 1);
};

/** Kind: type alias. What a results page says about one company. */
export type NameMatch = { status: "matched" | "ambiguous" | "no_match"; rcs: string | null; candidates: NameSearchCandidate[] };

/**
 * Kind: function. Matches a results page to one company name (pure).
 * @param items  the page's companies (struck-off ones carry status "struck_off").
 */
export function matchName(name: string, items: { rcs: string; name: string; status?: string | null; struckOff?: boolean }[]): NameMatch {
  const t = coreName(name);
  const scored = items.map((i) => {
    const c = coreName(i.name);
    // Same core name, both (or neither) a branch, and the same legal form when both names state one.
    const same = c.core === t.core && c.branch === t.branch && (!c.form || !t.form || c.form === t.form);
    // LBR often registers a foreign company's Luxembourg branch under the parent's bare name ("WAYSTONE MANAGEMENT
    // COMPANY (IE) LIMITED" = its Luxembourg branch). Accepted only as a fallback, for an identical core name,
    // when the record's legal form is not a Luxembourg-only one and agrees with the branch's when both state one.
    // A record whose name says "Luxembourg" is the Luxembourg subsidiary, not the branch.
    const parent =
      !same && t.branch && !c.branch && c.core === t.core && !/luxemb/i.test(i.name) && !LUX_ONLY_FORMS.has(c.form ?? "") && (!c.form || !t.form || c.form === t.form);
    return { rcs: i.rcs, name: i.name, score: Math.round(jaccard(c.core, t.core) * 100) / 100, same, parent, struck: i.status === "struck_off" || !!i.struckOff };
  });
  const candidates = scored
    .sort((a, b) => Number(b.same) - Number(a.same) || b.score - a.score)
    .slice(0, 10)
    .map(({ rcs, name, score, same }) => ({ rcs, name, score, same }));
  let same = scored.filter((s) => s.same);
  if (!same.length) same = scored.filter((s) => s.parent); // the branch under its parent's name
  if (same.length > 1 && same.filter((s) => !s.struck).length === 1) same = same.filter((s) => !s.struck); // the live one
  if (same.length === 1) return { status: "matched", rcs: same[0].rcs, candidates };
  return { status: same.length ? "ambiguous" : "no_match", rcs: null, candidates };
}

/**
 * Kind: async function. Plans one name search per company of the document scope without an RCS number
 * (service providers; with `managers`, fund managers too). Safe to repeat: existing searches are kept, and a
 * company that got its RCS number meanwhile is marked matched.
 */
export async function planNameSearches(opts: { managers?: boolean } = {}, tx: EngineTx = db) {
  const who = opts.managers ? sql`(coalesce(e.is_service_provider, false) or e.company_kind = 'asset_manager')` : sql`coalesce(e.is_service_provider, false)`;
  const rows = (
    await tx.execute<{ id: string; name: string }>(sql`
      select e.id, e.canonical_name as name from core.companies e
      where ${documentScopeSql("e", "cssf")} and ${who} and coalesce(e.status, '') <> 'struck_off' and e.canonical_name is not null
        and not exists (select 1 from core.company_identifiers i where i.company_id = e.id and i.scheme = 'rcs')`)
  ).rows;
  let added = 0;
  for (const r of rows) {
    const term = searchTermFor(r.name);
    if (!term) continue;
    const res = await tx.insert(lbrNameSearches).values({ companyId: r.id, term }).onConflictDoNothing();
    added += res.rowCount ?? 0;
  }
  const done = await tx.execute(sql`
    update ops.lbr_name_searches n set status = 'matched', decided_by = coalesce(n.decided_by, 'rcs known')
    where n.status in ('pending', 'ambiguous', 'no_match')
      and exists (select 1 from core.company_identifiers i where i.company_id = n.company_id and i.scheme = 'rcs')`);
  return { candidates: rows.length, added, alreadyKnown: done.rowCount ?? 0 };
}

/** Kind: async function. The next name searches to run (oldest first), as sweep items. */
export async function nextNameSearches(n = 5, tx: EngineTx = db) {
  return (
    await tx.execute<{ term: string; name: string }>(sql`
      select distinct on (n.term) n.term, e.canonical_name as name from ops.lbr_name_searches n
      join core.companies e on e.id = n.company_id
      where n.status = 'pending' order by n.term, n.created_at limit ${n}`)
  ).rows;
}

/**
 * Kind: async function. Gives company `companyId` the RCS number `rcs` found on LBR. If another company already
 * has that number, they are the same company seen from two registers: merged into the one with the number.
 * @returns "matched" (number added) or "merged".
 */
export async function attachRcs(tx: EngineTx, companyId: string, rcs: string): Promise<"matched" | "merged"> {
  const [owner] = (await tx.execute<{ company_id: string }>(sql`select company_id from core.company_identifiers where scheme = 'rcs' and value = ${rcs}`)).rows;
  if (owner && owner.company_id !== companyId) {
    await mergeCompanies(tx, owner.company_id, companyId, "lbr_bulk");
    await recomputeCompany(tx, owner.company_id);
    return "merged";
  }
  if (!owner) await tx.execute(sql`insert into core.company_identifiers (company_id, scheme, value, source) values (${companyId}, 'rcs', ${rcs}, 'lbr_bulk')`);
  await recomputeCompany(tx, companyId);
  return "matched";
}

/** Kind: type alias. What one results page did to the name searches (for the log / panel). */
export type NameSearchOutcome = { term: string; companies: number; matched: number; merged: number; ambiguous: number; noMatch: number };

/**
 * Kind: async function. Books a results page against the name searches with this search text: runs the match
 * for each company waiting on it and applies exact matches. Call BEFORE the page's companies are stored, so
 * the stored rows link to the company through its new RCS number.
 */
export async function recordNameSearch(term: string, items: { rcs: string; name: string; status?: string | null; struckOff?: boolean }[]): Promise<NameSearchOutcome | null> {
  const t = foldTerm(term);
  const waiting = (
    await db.execute<{ company_id: string; name: string }>(sql`
      select n.company_id, e.canonical_name as name from ops.lbr_name_searches n join core.companies e on e.id = n.company_id
      where n.term = ${t} and n.status in ('pending', 'ambiguous', 'no_match')`)
  ).rows;
  if (!waiting.length) return null;
  const out: NameSearchOutcome = { term: t, companies: waiting.length, matched: 0, merged: 0, ambiguous: 0, noMatch: 0 };
  for (const w of waiting) {
    const m = matchName(w.name, items);
    await db.transaction(async (tx) => {
      await withActor(tx, "lbr_name_search");
      let status: string = m.status;
      if (m.status === "matched" && m.rcs) status = await attachRcs(tx, w.company_id, m.rcs);
      await tx.execute(sql`
        update ops.lbr_name_searches set status = ${status}, rcs = ${m.rcs}, candidates = ${JSON.stringify(m.candidates)}::jsonb,
          searches = searches + 1, searched_at = now(), decided_by = ${m.rcs ? "engine" : null}
        where company_id = ${w.company_id}`);
      if (status === "matched") out.matched++;
      else if (status === "merged") out.merged++;
      else if (status === "ambiguous") out.ambiguous++;
      else out.noMatch++;
    });
  }
  return out;
}

/** Kind: async function. Counts per status (panel, CLI). */
export async function nameSearchStats(tx: EngineTx = db) {
  const rows = (await tx.execute<{ status: string; n: number }>(sql`select status, count(*)::int as n from ops.lbr_name_searches group by 1`)).rows;
  return Object.fromEntries(rows.map((r) => [r.status, r.n])) as Record<string, number>;
}
