/**
 * FILE: apps/admin/src/lib/website-sync.ts
 * PART: console (apps/admin)
 * WHAT IT DOES: The bridge from the Intelligence DB (engine, on the VM) to the website DB (Neon): it turns the
 *   engine's service providers into website listings (`providers` rows with data_source = "engine").
 *   - Scope: service providers that are not asset managers and not struck off (fund administrators,
 *     domiciliation, legal / audit / support firms, banks, financial institutions).
 *   - New companies become STAGED listings (hidden): staff publish them in the console (/engine/website-sync).
 *   - A refresh rewrites the engine fields of engine listings (name, category, licences, mandates…). It never
 *     touches a listing the provider took over (provider_updated_at set) or FundHub verified, nor status, fees,
 *     ratings or verification. Corrections belong in the engine (company page), so they survive every refresh.
 *   - A manual listing with the same RCS number is LINKED (not overwritten): the field-by-field Publish review
 *     (publish_proposals) handles it.
 *   - Engine listings whose company left the scope are archived (hidden); they come back as staged if it returns.
 *   - Writes core.companies.website_provider_id back, so both sides know the link.
 *   Connections: engine through ENGINE_DATABASE_URL (fundhub_console), website through the Console's own role.
 * WHERE IT RUNS: server only (server actions in website-sync-actions.ts, page /engine/website-sync).
 */

import "server-only";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { db as web } from "@fundhub/db/client";
import { providers } from "@fundhub/db/schema";
import { db as engineDb } from "@fundhub/engine-db/client";
import { settings } from "@fundhub/engine-db/schema";
import { CATEGORY_SLUGS, type CategorySlug } from "@fundhub/core/taxonomy";
import { slugify } from "@fundhub/core/format";

/** Kind: constant. ops.settings key holding the last run (when, who, counts). */
export const WEBSITE_SYNC_KEY = "website_sync_last";

/** Kind: constant. Engine categories the website taxonomy does not have, and where they go. */
const CATEGORY_MAP: Record<string, CategorySlug> = { "financial-institutions": "depositary-banking" };
const toCategory = (slug: string | null | undefined): CategorySlug | null => {
  if (!slug) return null;
  const s = CATEGORY_MAP[slug] ?? slug;
  return (CATEGORY_SLUGS as readonly string[]).includes(s) ? (s as CategorySlug) : null;
};

/** Kind: type alias. One engine service provider, as the bridge reads it. */
type Candidate = {
  id: string;
  name: string;
  kind: string;
  rcs_number: string | null;
  registry_status: string;
  website: string | null;
  description: string | null;
  headcount: number | null;
  founded_year: number | null;
  city: string | null;
  operating_countries: unknown;
  services: unknown;
  category: string | null;
  secondary: string[];
  service_labels: string[];
  mandates: number;
  licences: string[];
  cssf: boolean;
};

/** Kind: async function. The engine's service providers in scope (one query). */
async function candidates(): Promise<Candidate[]> {
  return (
    await engineDb.execute<Candidate>(sql`
      select c.id, c.canonical_name as name, c.company_kind as kind, c.rcs_number, c.registry_status, c.website, c.description,
             c.headcount, c.founded_year, c.registered_address->>'city' as city, c.operating_countries, c.services,
             cat.slug as category,
             coalesce((select array_agg(distinct coalesce(p.slug, a.slug)) from core.company_services s
                        join core.activity_categories a on a.id = s.category_id left join core.activity_categories p on p.id = a.parent_id
                        where s.company_id = c.id and s.valid_to is null), '{}') as secondary,
             coalesce((select array_agg(distinct coalesce(a.label, s.label)) from core.company_services s
                        left join core.activity_categories a on a.id = s.category_id
                        where s.company_id = c.id and s.valid_to is null and coalesce(a.level, 2) > 1), '{}') as service_labels,
             (select count(*) from core.mandates m where m.provider_company_id = c.id and m.status = 'current' and m.valid_to is null)::int as mandates,
             coalesce((select array_agg(distinct x) from (
                        select r.entity_type_label as x from mart.cssf_register r where r.company_id = c.id and r.listed and r.entity_type_label is not null
                        union select unnest(r.licences) from mart.cssf_register r where r.company_id = c.id and r.listed) q), '{}') as licences,
             exists (select 1 from mart.cssf_register r where r.company_id = c.id and r.listed) as cssf
      from core.companies c
      left join core.activity_categories cat on cat.id = c.activity_category_id
      where c.is_service_provider and c.company_kind <> 'asset_manager' and c.status <> 'struck_off'
      order by c.canonical_name`)
  ).rows;
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.trim()) : []);
const uniq = <T extends string>(xs: T[]): T[] => [...new Set(xs)];

/**
 * Kind: function. Size band from headcount, else from the number of current client mandates (headcount is often
 * unknown); banks are institutional.
 */
function providerType(c: Candidate): "Boutique" | "Mid-Market" | "Institutional" {
  const h = c.headcount ?? 0;
  if (c.kind === "bank" || h >= 250 || (!h && c.mandates >= 500)) return "Institutional";
  if (h >= 50 || (!h && c.mandates >= 100)) return "Mid-Market";
  return "Boutique";
}

/** Kind: function. The listing fields the engine owns (never status, fees, ratings, verification). */
function engineFields(c: Candidate) {
  const category = toCategory(c.category) ?? "professional-support";
  const secondary = uniq(c.secondary.map(toCategory).filter((s): s is CategorySlug => !!s && s !== category));
  const countries = strings(c.operating_countries);
  return {
    name: c.name,
    category,
    secondaryCategories: secondary,
    providerType: providerType(c),
    headcount: c.headcount ?? 0,
    mandates: c.mandates,
    services: uniq([...strings(c.services), ...c.service_labels]).slice(0, 40),
    licences: uniq(c.licences).slice(0, 30),
    regulatoryScope: c.cssf ? ["CSSF"] : [],
    footprint: countries.length ? countries : ["Luxembourg"],
    rcsNumber: c.rcs_number,
    foundedYear: c.founded_year,
    headquarters: c.city || "Luxembourg",
    website: c.website,
    description: c.description ?? "",
    tags: c.registry_status === "verified" ? ["RCS verified"] : [],
  };
}

/** Kind: type alias. What a run did (or would do, in a preview). */
export type SyncStats = {
  inScope: number;
  created: number;
  updated: number;
  linkedToManual: number;
  keptByProvider: number;
  archived: number;
  restored: number;
  dryRun: boolean;
};

/**
 * Kind: async function. Runs the bridge. `dryRun` = count only, write nothing.
 * @param actor  who ran it ("staff:<email>" or "schedule"), recorded with the last-run stats.
 */
export async function runWebsiteSync(opts: { dryRun?: boolean; actor: string }): Promise<SyncStats> {
  const dryRun = !!opts.dryRun;
  const rows = await candidates();
  const existing = await web
    .select({ id: providers.id, slug: providers.slug, engineCompanyId: providers.engineCompanyId, status: providers.status, dataSource: providers.dataSource, rcsNumber: providers.rcsNumber, providerUpdatedAt: providers.providerUpdatedAt, verified: providers.verified })
    .from(providers);
  const byEngineId = new Map(existing.filter((p) => p.engineCompanyId).map((p) => [p.engineCompanyId!, p]));
  const manualByRcs = new Map(existing.filter((p) => p.dataSource === "manual" && p.rcsNumber).map((p) => [p.rcsNumber!, p]));
  const slugs = new Set(existing.map((p) => p.slug));
  const uniqueSlug = (name: string, rcs: string | null) => {
    const base = slugify(name) || "provider";
    for (const s of [base, rcs ? `${base}-${rcs.toLowerCase()}` : null, ...Array.from({ length: 50 }, (_, i) => `${base}-${i + 2}`)]) if (s && !slugs.has(s)) return slugs.add(s), s;
    throw new Error(`no free slug for ${name}`);
  };

  const stats: SyncStats = { inScope: rows.length, created: 0, updated: 0, linkedToManual: 0, keptByProvider: 0, archived: 0, restored: 0, dryRun };
  const now = new Date();
  const inserts: (typeof providers.$inferInsert)[] = [];
  const updates: { id: number; fields: ReturnType<typeof engineFields>; restore: boolean }[] = [];
  const links: { companyId: string; providerId: number }[] = [];

  for (const c of rows) {
    const mine = byEngineId.get(c.id);
    if (mine) {
      links.push({ companyId: c.id, providerId: mine.id });
      if (mine.dataSource !== "engine" || mine.providerUpdatedAt || mine.verified) {
        stats.keptByProvider++;
        continue;
      }
      const restore = mine.status === "archived";
      if (restore) stats.restored++;
      stats.updated++;
      updates.push({ id: mine.id, fields: engineFields(c), restore });
      continue;
    }
    const manual = c.rcs_number ? manualByRcs.get(c.rcs_number) : undefined;
    if (manual) {
      stats.linkedToManual++;
      links.push({ companyId: c.id, providerId: manual.id });
      continue;
    }
    stats.created++;
    inserts.push({
      ...engineFields(c),
      slug: uniqueSlug(c.name, c.rcs_number),
      status: "staged",
      dataSource: "engine",
      engineCompanyId: c.id,
      engineSyncedAt: now,
      priceMin: 0,
      priceMax: 0,
      verified: false,
    });
  }
  const inScope = new Set(rows.map((c) => c.id));
  const toArchive = existing.filter((p) => p.dataSource === "engine" && p.engineCompanyId && !inScope.has(p.engineCompanyId) && p.status !== "archived" && !p.providerUpdatedAt && !p.verified);
  stats.archived = toArchive.length;
  if (dryRun) return stats;

  await web.transaction(async (tx) => {
    for (let i = 0; i < inserts.length; i += 200) {
      const created = await tx.insert(providers).values(inserts.slice(i, i + 200)).returning({ id: providers.id, engineCompanyId: providers.engineCompanyId });
      for (const p of created) links.push({ companyId: p.engineCompanyId!, providerId: p.id });
    }
    for (const u of updates) {
      await tx
        .update(providers)
        .set({ ...u.fields, engineSyncedAt: now, updatedAt: now, ...(u.restore ? { status: "staged" as const } : {}) })
        .where(eq(providers.id, u.id));
    }
    if (toArchive.length) await tx.update(providers).set({ status: "archived", updatedAt: now }).where(inArray(providers.id, toArchive.map((p) => p.id)));
  });

  // The link back on the engine side (only where it changed), and the run record.
  if (links.length) {
    await engineDb.execute(sql`
      update core.companies c set website_provider_id = l.provider_id
      from (select * from jsonb_to_recordset(${JSON.stringify(links.map((l) => ({ company_id: l.companyId, provider_id: l.providerId })))}::jsonb) as x(company_id uuid, provider_id int)) l
      where c.id = l.company_id and c.website_provider_id is distinct from l.provider_id`);
  }
  await engineDb
    .insert(settings)
    .values({ key: WEBSITE_SYNC_KEY, value: { at: now.toISOString(), by: opts.actor, stats }, updatedBy: opts.actor })
    .onConflictDoUpdate({ target: settings.key, set: { value: { at: now.toISOString(), by: opts.actor, stats }, updatedBy: opts.actor, updatedAt: now } });
  return stats;
}

/** Kind: type alias. Filters of the website-sync page. */
export type SyncFilters = { status?: string; q?: string; page?: string };

/** Kind: async function. Everything the /engine/website-sync page shows. */
export async function websiteSyncPage(f: SyncFilters) {
  const pageSize = 50;
  const page = Math.max(1, Number(f.page) || 1);
  const status = f.status === "published" || f.status === "archived" ? f.status : f.status === "all" ? null : "staged";
  const conds = [eq(providers.dataSource, "engine"), isNotNull(providers.engineCompanyId)];
  if (status) conds.push(eq(providers.status, status));
  if (f.q?.trim()) conds.push(sql`(${providers.name} ilike ${`%${f.q.trim()}%`} or ${providers.rcsNumber} ilike ${`%${f.q.trim()}%`})`);
  const where = and(...conds);
  const [counts, list, [{ n }], last] = await Promise.all([
    web
      .select({ status: providers.status, n: sql<number>`count(*)::int` })
      .from(providers)
      .where(eq(providers.dataSource, "engine"))
      .groupBy(providers.status),
    web
      .select({ id: providers.id, slug: providers.slug, name: providers.name, category: providers.category, providerType: providers.providerType, rcsNumber: providers.rcsNumber, licences: providers.licences, mandates: providers.mandates, tags: providers.tags, status: providers.status, engineCompanyId: providers.engineCompanyId, engineSyncedAt: providers.engineSyncedAt })
      .from(providers)
      .where(where)
      .orderBy(providers.name)
      .limit(pageSize)
      .offset((page - 1) * pageSize),
    web.select({ n: sql<number>`count(*)::int` }).from(providers).where(where),
    engineDb.select({ value: settings.value }).from(settings).where(eq(settings.key, WEBSITE_SYNC_KEY)).limit(1),
  ]);
  return JSON.parse(
    JSON.stringify({
      counts: Object.fromEntries(counts.map((c) => [c.status, c.n])) as Record<string, number>,
      rows: list,
      total: n,
      page,
      pageSize,
      status: status ?? "all",
      last: (last[0]?.value ?? null) as { at: string; by: string; stats: SyncStats } | null,
    }),
  ) as {
    counts: Record<string, number>;
    rows: (Omit<(typeof list)[number], "engineSyncedAt"> & { engineSyncedAt: string | null })[];
    total: number;
    page: number;
    pageSize: number;
    status: string;
    last: { at: string; by: string; stats: SyncStats } | null;
  };
}

/** Kind: async function. Sets the status of engine listings (publish / unpublish). Ids, or every staged one. */
export async function setListingStatus(target: number[] | "all-staged", status: "published" | "staged" | "archived") {
  const where = target === "all-staged" ? and(eq(providers.dataSource, "engine"), eq(providers.status, "staged")) : and(eq(providers.dataSource, "engine"), inArray(providers.id, target));
  const res = await web.update(providers).set({ status, updatedAt: new Date() }).where(where).returning({ id: providers.id });
  return res.length;
}
