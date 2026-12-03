/**
 * FILE: packages/engine-db/src/core/document-scope.ts
 * PART: shared package (packages/engine-db) — engine core
 * WHAT IT DOES: Which companies get their LBR filing PDFs downloaded and kept. Every other company keeps its
 *   filings list (metadata) but no documents. One rule, used by the capture server (refuses other PDFs), its
 *   status endpoint (the browser extension shows "Save all documents" only in scope) and reports.
 *   The rule is chosen with the env var DOCUMENT_SCOPE (read at call time):
 *   - "invest" (default): the "cssf" rule below PLUS every investment-related company: funds and fund vehicles
 *     (fund legal forms SICAV / SICAF / SICAR / SCSp / SCS / SCA / FCP, a fund law such as SIF / RAIF), general
 *     partners (fund role, or "GP" / "general partner" / "commandité" in the name), SPVs and holdings, and names
 *     that say investment (holding, management, invest, capital, partners, fund, equity, finance, credit, real
 *     estate, HoldCo / TopCo / BidCo…; INVEST_NAME_WORDS). Sub-funds are left out (they have no LBR page).
 *   - "cssf": CSSF entities that are not funds — supervised firms, ManCos / AIFMs, banks, financial
 *     institutions, service providers, GPs with a CSSF record — AND every service provider, CSSF-listed or not
 *     (domiciliation agents, accountants, auditors, corporate-services firms…). Funds (umbrellas, sub-funds,
 *     standalone, master / feeder) are left out.
 *   - "legacy": service providers and fund general partners (the rule before the CSSF run).
 *   Within a company in scope, only some FILING TYPES are worth their PDF — one fixed list, no switch to keep "all":
 *   annual accounts and consolidated accounts (all variants), coordinated articles of association, registration, and modifications whose
 *   details include trade name(s), registered office, the person(s) in charge of checking the accounts
 *   (auditor), associate(s) or social capital; end of domiciliation agreements; dissolution / liquidation filings;
 *   FCP management regulations: only the company's most recent one (LATEST_ONLY_KEYWORDS). Modifications that only change directors / signatories, signature lists, resignations, NACE
 *   updates… keep their filing row but not the document.
 *   Struck-off companies ("radiée", core.companies.status = 'struck_off'): only their annual and consolidated
 *   accounts, their domiciliation filings and registered-office changes (all of these every year), and their most
 *   recent coordinated articles of association; no other filing keeps its PDF.
 * WHERE IT RUNS: engine workers, capture server, admin console.
 */

import { sql, type SQL } from "drizzle-orm";
import { cssfLinkedSql } from "./registry";

/** Kind: type alias. The available rules. */
export type DocumentScopeMode = "invest" | "cssf" | "legacy";

/** Kind: constant. Fund roles that never get documents in "cssf" mode (the fund itself, not its managers / GP). */
export const FUND_ROLES_WITHOUT_DOCUMENTS = ["umbrella_fund", "standalone_fund", "sub_fund", "master_fund", "feeder_fund"] as const;

/** Kind: constant. Legal vehicles that are fund forms (core.companies.legal_vehicle). */
export const FUND_LEGAL_VEHICLES = ["fcp", "sicav", "sicaf", "scsp", "scs", "sca"] as const;
/** Kind: constant. Fund roles that are investment vehicles around a fund (the "invest" rule takes them in). */
export const INVEST_FUND_ROLES = ["general_partner", "spv", "holding"] as const;
/**
 * Kind: constant. Name words that make a company investment-related (lower case). Each must start a word
 * ("invest" matches "Investments", not "Reinvest"); those ending in "$" must also end it ("gp", "sif").
 */
export const INVEST_NAME_WORDS = [
  "gp$", "general partner", "commandit", "komplementär",
  "holding", "holdco", "topco", "bidco", "midco", "finco", "propco", "luxco",
  "management", "manager", "invest", "capital", "asset", "partner", "fund", "fonds$", "venture", "equity",
  "financ", "credit", "securiti", "participation", "beteiligung", "patrimo", "wealth", "family office",
  "real estate", "propert", "sicav", "sicaf", "sicar", "raif", "sif$", "scsp", "spv$",
] as const;
/** Kind: constant. INVEST_NAME_WORDS as one case-insensitive regex source, valid in JS and in Postgres (~*). */
export const INVEST_NAME_PATTERN =
  "(^|[^a-z0-9])(" + INVEST_NAME_WORDS.map((w) => (w.endsWith("$") ? `${w.slice(0, -1)}([^a-z0-9]|$)` : w)).join("|") + ")";
const INVEST_NAME_RE = new RegExp(INVEST_NAME_PATTERN, "i");
/** Kind: function. Does the name say investment (holding, GP, management, fund…)? */
export const investmentName = (name: string | null | undefined) => !!name && INVEST_NAME_RE.test(name);

/** Kind: function. The active rule (DOCUMENT_SCOPE, default "invest"; anything unknown falls back to "invest"). */
export function documentScopeMode(): DocumentScopeMode {
  const v = process.env.DOCUMENT_SCOPE?.trim().toLowerCase();
  return v === "legacy" || v === "cssf" ? v : "invest";
}

const LABELS: Record<DocumentScopeMode, string> = {
  invest:
    "CSSF entities, service providers and every investment-related company: funds and fund legal forms (SICAV, SCSp, SCA, RAIF…), GPs, SPVs, holdings, and names such as holding, management, invest, capital, partners",
  cssf: "CSSF entities that are not funds (supervised firms, ManCos / AIFMs, banks) and all service providers",
  legacy: "service providers and fund general partners (GPs)",
};

/** Kind: function. Human wording of the active rule (extension, console, errors). */
export const documentScopeLabel = (mode = documentScopeMode()) => LABELS[mode];

/** Kind: type alias. What wantsDocuments() needs to know about a company. */
export type DocumentScopeInput = {
  isServiceProvider: boolean | null;
  fundRole: string | null;
  companyKind: string | null;
  hasCssf: boolean;
  name?: string | null;
  legalVehicle?: string | null;
  fundLaw?: string | null;
};

/** Kind: function. The "invest" addition: funds, fund forms, GPs / SPVs / holdings, investment names; never sub-funds. */
export function investmentRelated(c: DocumentScopeInput): boolean {
  if (c.fundRole === "sub_fund" || c.legalVehicle === "sub_fund") return false;
  return (
    c.companyKind === "fund" ||
    c.companyKind === "fund_vehicle" ||
    (FUND_LEGAL_VEHICLES as readonly string[]).includes(c.legalVehicle ?? "") ||
    !!c.fundLaw ||
    (INVEST_FUND_ROLES as readonly string[]).includes(c.fundRole ?? "") ||
    investmentName(c.name)
  );
}

/** Kind: function. Does this company get its filing PDFs? (Same rule as documentScopeSql.) */
export function wantsDocuments(c: DocumentScopeInput, mode = documentScopeMode()): boolean {
  if (mode === "legacy") return !!c.isServiceProvider || c.fundRole === "general_partner";
  if (mode === "invest" && investmentRelated(c)) return true;
  return (c.hasCssf || !!c.isServiceProvider) && c.companyKind !== "fund" && !(FUND_ROLES_WITHOUT_DOCUMENTS as readonly string[]).includes(c.fundRole ?? "");
}

/** Kind: function. The same rule as SQL, for a companies alias (default `e`). Never null (the extension checks `=== false`). */
export function documentScopeSql(alias = "e", mode = documentScopeMode()): SQL {
  if (mode === "legacy") return sql.raw(`(coalesce(${alias}.is_service_provider, false) or coalesce(${alias}.fund_role = 'general_partner', false))`);
  const list = (xs: readonly string[]) => xs.map((r) => `'${r}'`).join(", ");
  const roles = list(FUND_ROLES_WITHOUT_DOCUMENTS);
  const cssf = sql`((${cssfLinkedSql(alias)} or ${sql.raw(`coalesce(${alias}.is_service_provider, false)`)}) and ${sql.raw(`${alias}.company_kind <> 'fund' and coalesce(${alias}.fund_role, '') not in (${roles})`)})`;
  if (mode === "cssf") return cssf;
  return sql`(${investmentRelatedSql(alias)} or ${cssf})`;
}

/**
 * Kind: constant. Names of managers / administrators (not funds): left out of the people track unless the company
 * is a fund, fund vehicle or GP by classification.
 */
export const MANAGER_NAME_PATTERN =
  "(asset|fund|investment|wealth|portfolio|capital|real estate|property|alternative) manag|fund services|administration services|(^|[^a-z0-9])(manco|aifm)([^a-z0-9]|$)";
const MANAGER_NAME_RE = new RegExp(MANAGER_NAME_PATTERN, "i");
/** Kind: constant. Company kinds never in the people track (ManCos / AIFMs, service providers, banks). */
export const PEOPLE_TRACK_EXCLUDED_KINDS = ["asset_manager", "service_provider", "bank", "financial_institution"] as const;

/**
 * Kind: function. The "people track": investment funds, GPs, HoldCos / SPVs and related vehicles whose director /
 * manager filings are kept. ManCos, AIFMs (any CSSF manager licence), service providers, banks and financial
 * institutions stay out, and so do manager-like names (MANAGER_NAME_PATTERN) unless classified as fund / GP / SPV.
 */
export function peopleTrack(c: DocumentScopeInput & { managerType?: string | null }): boolean {
  if (!investmentRelated(c) || c.isServiceProvider || c.managerType) return false;
  if ((PEOPLE_TRACK_EXCLUDED_KINDS as readonly string[]).includes(c.companyKind ?? "")) return false;
  const fundish =
    c.companyKind === "fund" ||
    c.companyKind === "fund_vehicle" ||
    (INVEST_FUND_ROLES as readonly string[]).includes(c.fundRole ?? "") ||
    (FUND_LEGAL_VEHICLES as readonly string[]).includes(c.legalVehicle ?? "") ||
    !!c.fundLaw;
  return fundish || !MANAGER_NAME_RE.test(c.name ?? "");
}

/** Kind: function. peopleTrack() as SQL, for a companies alias. Never null. */
export function peopleTrackSql(a = "e"): SQL {
  const list = (xs: readonly string[]) => xs.map((r) => `'${r}'`).join(", ");
  return sql`(${investmentRelatedSql(a)} and ${sql.raw(
    `not coalesce(${a}.is_service_provider, false) and ${a}.manager_type is null and ${a}.company_kind not in (${list(PEOPLE_TRACK_EXCLUDED_KINDS)})` +
      ` and (${a}.company_kind in ('fund', 'fund_vehicle') or coalesce(${a}.fund_role, '') in (${list(INVEST_FUND_ROLES)})` +
      ` or coalesce(${a}.legal_vehicle, '') in (${list(FUND_LEGAL_VEHICLES)}) or ${a}.fund_law is not null` +
      ` or coalesce(${a}.canonical_name, '') !~* '${MANAGER_NAME_PATTERN.replace(/'/g, "''")}')`,
  )})`;
}

/** Kind: function. investmentRelated() as SQL, for a companies alias. Never null. */
export function investmentRelatedSql(a = "e"): SQL {
  const list = (xs: readonly string[]) => xs.map((r) => `'${r}'`).join(", ");
  return sql.raw(
    `(coalesce(${a}.fund_role, '') <> 'sub_fund' and coalesce(${a}.legal_vehicle, '') <> 'sub_fund' and (` +
      `${a}.company_kind in ('fund', 'fund_vehicle') or coalesce(${a}.legal_vehicle, '') in (${list(FUND_LEGAL_VEHICLES)})` +
      ` or ${a}.fund_law is not null or coalesce(${a}.fund_role, '') in (${list(INVEST_FUND_ROLES)})` +
      ` or coalesce(${a}.canonical_name, '') ~* '${INVEST_NAME_PATTERN.replace(/'/g, "''")}'))`,
  );
}

// ------------------------------------------------------------------ which filings get their document

/**
 * Kind: constant. Filing types (lower case, as LBR writes them, English or French) whose document is kept.
 * Prefixes cover the variants ("Annual accounts (eCDF)", "Annual accounts (eCDF) - Article 71 …").
 */
const FILING_TYPE_PREFIXES = ["annual accounts", "comptes annuels", "consolidated accounts", "comptes consolidés"];
const FILING_TYPES_EXACT = ["coordinated articles of association", "statuts coordonnés", "registration", "immatriculation"];
/**
 * Kind: constant. Words that keep a filing when they appear in its type or in a detail: end of a domiciliation
 * agreement (names the domiciliation agent), dissolution / liquidation decisions (name the liquidator).
 * Matched as words because LBR's exact wording varies (and is French on the French site).
 */
const FILING_KEYWORDS = ["domiciliation", "dissolution", "liquidation"];
/**
 * Kind: constant. Filing types kept ONLY for the company's most recent filing of that family: "Investment funds -
 * (Amended) management regulations" (FCP regulations a ManCo files for every fund it manages; DWS has 1 600+ of
 * them at ~1.5 MB each). The latest one is a sample of the current documentation; which funds a ManCo manages
 * comes from GLEIF, and the filing rows (dates, counts) are kept for every filing anyway.
 */
export const LATEST_ONLY_KEYWORDS = ["management regulations", "règlement de gestion"];
/** Kind: function. Is this filing type kept only as the company's latest of its family? */
export const isLatestOnlyType = (type: string) => LATEST_ONLY_KEYWORDS.some((k) => type.trim().toLowerCase().includes(k));
/** Kind: constant. A "Modification…" filing is kept when one of its details is one of these. */
const MODIFICATION_DETAILS = [
  "trade name(s)",
  "registered office",
  "person(s) in charge of checking the accounts",
  "associate(s)",
  "social capital/social funds",
  "dénomination(s)",
  "siège social",
  "personne(s) chargée(s) du contrôle des comptes",
  "associé(s)",
  "capital social/fonds social",
];

/** Kind: function. Human wording of the filing rule (extension, errors). */
export const documentFilingsLabel = () =>
  "annual and consolidated accounts, coordinated articles, registration, domiciliation / dissolution / liquidation filings, the latest FCP management regulations of each company, and modifications of trade name / registered office / auditor / associates / capital" +
  (peopleFilingsOn() ? "; for investment funds, GPs, HoldCos / SPVs and related vehicles (not ManCos / AIFMs / service providers) also changes of directors / managers / daily management, and resignations" : "");

/**
 * Kind: constant. For the people track (peopleTrack: funds, GPs, HoldCos / SPVs…; "invest" scope only), the filings about
 * the people who run them are kept too: the directors / managers / daily-management delegates show whether a fund
 * administrator's or domiciliation agent's staff sit on the fund's or GP's board. Matched as parts of a filing
 * detail, English and French LBR wording…
 */
export const PEOPLE_DETAIL_KEYWORDS = [
  "administrator(s)/manager(s)", "manager(s)", "daily management", "managing director", "steering committee",
  "management board", "supervisory board", "chairman", "director(s)", "power to commit", "permanent representative",
  "administrateur", "gérant", "gestion journalière", "directoire", "conseil de surveillance", "pouvoir d'engager",
  "représentant(s) permanent", "autorisée(s) à gérer",
] as const;
/** Kind: constant. …and these filing types (prefixes): a director's / manager's resignation. */
export const PEOPLE_FILING_TYPES = ["resignation", "démission"] as const;

/** Kind: function. Is this a filing about the company's directors / managers? */
export function isPeopleFiling(type: string, details: string[] = []): boolean {
  const t = type.trim().toLowerCase();
  if (PEOPLE_FILING_TYPES.some((p) => t.startsWith(p))) return true;
  return details.some((d) => PEOPLE_DETAIL_KEYWORDS.some((k) => d.toLowerCase().includes(k)));
}

/** Kind: function. Annual or consolidated accounts, any variant ("Annual accounts (eCDF)"…). */
export const isAccountsType = (type: string) => FILING_TYPE_PREFIXES.some((p) => type.trim().toLowerCase().startsWith(p));
/** Kind: constant. Coordinated articles of association (English / French). */
const ARTICLES_TYPES = ["coordinated articles of association", "statuts coordonnés"];
/** Kind: function. Coordinated articles of association? */
export const isArticlesType = (type: string) => ARTICLES_TYPES.includes(type.trim().toLowerCase());
/** Kind: constant. Modification details that are a change of registered office (domiciliation address). */
const OFFICE_DETAILS = ["registered office", "siège social"];
/**
 * Kind: function. A domiciliation filing (start / end of a domiciliation agreement: "domiciliation" in the type or
 * a detail) or a modification of the registered office.
 */
export const isDomiciliationFiling = (type: string, details: string[] = []) => {
  const t = type.trim().toLowerCase();
  const ds = details.map((d) => d.trim().toLowerCase());
  return t.includes("domiciliation") || ds.some((d) => d.includes("domiciliation")) || (t.startsWith("modification") && ds.some((d) => OFFICE_DETAILS.includes(d)));
};

/** Kind: function. Are the people filings of investment companies kept? Only with the "invest" company scope. */
export const peopleFilingsOn = () => documentScopeMode() === "invest";

/**
 * Kind: function. Is this filing's document worth keeping? `isLatestOfFamily`: for latest-only types (management
 * regulations), whether no newer filing of that family exists for the company (the SQL rule checks it itself).
 * `investmentCompany`: the company is in the people track (peopleTrack) and people filings are on.
 */
export function filingWantsDocument(
  type: string,
  details: string[] = [],
  isLatestOfFamily = true,
  investmentCompany = false,
  /** The company is struck off (for articles, `isLatestOfFamily` then says whether no newer articles exist). */
  struckOff = false,
): boolean {
  if (struckOff) return isAccountsType(type) || isDomiciliationFiling(type, details) || (isArticlesType(type) && isLatestOfFamily);
  if (investmentCompany && isPeopleFiling(type, details)) return true;
  if (isLatestOnlyType(type)) return isLatestOfFamily;
  const t = type.trim().toLowerCase();
  if (FILING_TYPE_PREFIXES.some((p) => t.startsWith(p)) || FILING_TYPES_EXACT.includes(t)) return true;
  const ds = details.map((d) => d.trim().toLowerCase());
  if (FILING_KEYWORDS.some((k) => t.includes(k) || ds.some((d) => d.includes(k)))) return true;
  return t.startsWith("modification") && ds.some((d) => MODIFICATION_DETAILS.includes(d));
}

const lit = (v: string) => `'${v.replace(/'/g, "''")}'`;

/**
 * Kind: function. The same rule as SQL, for a clean.filings alias (default `f`). Never null. `people`: also keep the
 * director / manager filings of investment-related companies (default: on with the "invest" scope). `struckOffRule`:
 * false only to ask "would this be kept for an active company?" (the capture server's refusal message).
 */
export function filingDocumentSql(alias = "f", people = peopleFilingsOn(), struckOffRule = true): SQL {
  const kept = keptSql(alias, people);
  if (!struckOffRule) return kept;
  // Struck-off company: every annual / consolidated accounts filing, every domiciliation filing and registered-office
  // change, and its latest coordinated articles (by date, then number); nothing else.
  const t = (a: string) => `lower(trim(${a}.type))`;
  const b = `${alias}_so`;
  const accounts = `(${FILING_TYPE_PREFIXES.map((p) => `${t(alias)} like ${lit(p + "%")}`).join(" or ")})`;
  const domiciliation =
    `(${t(alias)} like '%domiciliation%' or exists (select 1 from jsonb_array_elements_text(${alias}.details) sod where lower(sod) like '%domiciliation%')` +
    ` or (${t(alias)} like 'modification%' and exists (select 1 from jsonb_array_elements_text(${alias}.details) sod where lower(trim(sod)) in (${OFFICE_DETAILS.map(lit).join(", ")}))))`;
  const articles = (a: string) => `${t(a)} in (${ARTICLES_TYPES.map(lit).join(", ")})`;
  const latestArticles =
    `(${articles(alias)} and not exists (select 1 from clean.filings ${b} where ${b}.source_record_id = ${alias}.source_record_id and ${b}.has_documents and ${articles(b)}` +
    ` and (coalesce(${b}.filing_date, '0001-01-01'::date), ${b}.filing_number) > (coalesce(${alias}.filing_date, '0001-01-01'::date), ${alias}.filing_number)))`;
  const struck = `exists (select 1 from staging.source_records sos join core.companies soe on soe.id = sos.company_id where sos.id = ${alias}.source_record_id and soe.status = 'struck_off')`;
  return sql`(case when ${sql.raw(struck)} then ${sql.raw(`(${accounts} or ${domiciliation} or ${latestArticles})`)} else ${kept} end)`;
}

/** Kind: function. The filing rule without the struck-off reduction. */
function keptSql(alias: string, people: boolean): SQL {
  const base = filingBaseSql(alias);
  if (!people) return base;
  const t = `lower(trim(${alias}.type))`;
  const isPeople =
    `(${PEOPLE_FILING_TYPES.map((p) => `${t} like ${lit(p + "%")}`).join(" or ")}` +
    ` or exists (select 1 from jsonb_array_elements_text(${alias}.details) pd where ${PEOPLE_DETAIL_KEYWORDS.map((k) => `lower(pd) like ${lit(`%${k}%`)}`).join(" or ")}))`;
  // The company check runs only for people filings (most filings never reach it).
  return sql`(${base} or (${sql.raw(isPeople)} and exists (select 1 from staging.source_records ps join core.companies pe on pe.id = ps.company_id where ps.id = ${sql.raw(alias)}.source_record_id and ${peopleTrackSql("pe")})))`;
}

function filingBaseSql(alias: string): SQL {
  const t = `lower(trim(${alias}.type))`;
  const latestOnly = (a: string) => `(${LATEST_ONLY_KEYWORDS.map((k) => `lower(${a}.type) like ${lit(`%${k}%`)}`).join(" or ")})`;
  // Latest-only family: kept when no newer filing of the family exists for the same company (date, then number).
  const latest =
    `(${latestOnly(alias)} and not exists (select 1 from clean.filings lf where lf.source_record_id = ${alias}.source_record_id and ${latestOnly("lf")}` +
    ` and (coalesce(lf.filing_date, '0001-01-01'::date), lf.filing_number) > (coalesce(${alias}.filing_date, '0001-01-01'::date), ${alias}.filing_number)))`;
  return sql.raw(
    `(${latest} or (not ${latestOnly(alias)} and (${FILING_TYPE_PREFIXES.map((p) => `${t} like ${lit(p + "%")}`).join(" or ")}` +
      ` or ${t} in (${FILING_TYPES_EXACT.map(lit).join(", ")})` +
      FILING_KEYWORDS.map((k) => ` or ${t} like ${lit(`%${k}%`)}`).join("") +
      ` or exists (select 1 from jsonb_array_elements_text(${alias}.details) kd where ${FILING_KEYWORDS.map((k) => `lower(kd) like ${lit(`%${k}%`)}`).join(" or ")})` +
      ` or (${t} like 'modification%' and exists (select 1 from jsonb_array_elements_text(${alias}.details) fd` +
      ` where lower(trim(fd)) in (${MODIFICATION_DETAILS.map(lit).join(", ")}))))))`,
  );
}
