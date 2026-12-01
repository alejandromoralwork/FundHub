/**
 * FILE: services/engine/src/pipeline/split.ts
 * PART: scraping engine (services/engine) — repair of wrong merges
 * WHAT IT DOES: Finds companies that hold source records of DIFFERENT legal entities and splits them apart.
 *   Before the resolver guard (core/resolve.ts EXCLUSIVE_SCHEMES), a record was linked to a company with the same
 *   name + postcode even when both had their own LEI: sub-funds called "EURO BOND" / "Global Equity" at the same
 *   administrator's address became one company, and that company then sat in several fund structures.
 *   Rule: a company's records are clustered by the exclusive identifiers they state (LEI, RCS number, CSSF
 *   compartment): records sharing one are the same entity (two LEIs with the same RCS number = one company with a
 *   duplicate LEI, kept together). More than one cluster = a wrong merge. The cluster LBR confirms (rcs /
 *   lbr_bulk record), else the one with a CSSF record, else the one whose name is the company's, stays; every
 *   other cluster becomes a new company (records, their claims, identifiers, names and review candidates move).
 *   Records without exclusive identifiers (website…) stay. Both companies are recomputed; a "company_split" change
 *   is recorded. Then run build_groups so group memberships follow (they are rebuilt from LEIs / compartments).
 * WHERE IT RUNS: CLI `engine companies:split-conflicts [--apply] [--limit n]`.
 */

import { sql } from "drizzle-orm";
import { db, type EngineTx } from "@fundhub/engine-db/client";
import { recomputeCompany, withActor } from "@fundhub/engine-db/core/entity";
import { normalizeName } from "@fundhub/engine-db/core/normalize";
import { changes, companies } from "@fundhub/engine-db/schema";
import { EXCLUSIVE_SCHEMES } from "../core/resolve";

type Rec = { id: number; source: string; name: string | null; ids: { scheme: string; value: string }[] };
/** Kind: type alias. One planned split: the company, the records staying, and each cluster leaving. */
export type SplitPlan = { companyId: string; companyName: string; keep: number[]; leave: { recordIds: number[]; name: string; ids: { scheme: string; value: string }[] }[] };

/** Kind: function (pure). Clusters records by shared exclusive identifiers (union-find). Exported for tests. */
export function clusterRecords(recs: Rec[]): Rec[][] {
  const parent = new Map<number, number>(recs.map((r) => [r.id, r.id]));
  const find = (x: number): number => (parent.get(x) === x ? x : (parent.set(x, find(parent.get(x)!)), parent.get(x)!));
  const owner = new Map<string, number>();
  for (const r of recs)
    for (const i of r.ids) {
      const k = `${i.scheme}:${i.value}`;
      const o = owner.get(k);
      if (o === undefined) owner.set(k, r.id);
      else parent.set(find(r.id), find(o));
    }
  const groups = new Map<number, Rec[]>();
  for (const r of recs) if (r.ids.length) groups.set(find(r.id), [...(groups.get(find(r.id)) ?? []), r]);
  return [...groups.values()];
}

/** Kind: function (pure). Which cluster stays on the company. Exported for tests. */
export function keptCluster(clusters: Rec[][], companyName: string): number {
  const score = (c: Rec[]) =>
    (c.some((r) => r.source === "rcs" || r.source === "lbr_bulk") ? 100 : 0) +
    (c.some((r) => r.source === "cssf") ? 10 : 0) +
    (c.some((r) => r.name && normalizeName(r.name) === normalizeName(companyName)) ? 5 : 0) +
    c.length;
  let best = 0;
  clusters.forEach((c, i) => {
    if (score(c) > score(clusters[best]) || (score(c) === score(clusters[best]) && Math.min(...c.map((r) => r.id)) < Math.min(...clusters[best].map((r) => r.id)))) best = i;
  });
  return best;
}

/** Kind: async function. Plans every split (reads only). */
export async function planSplits(limit = 100_000): Promise<SplitPlan[]> {
  const schemes = EXCLUSIVE_SCHEMES.map((s) => `'${s}'`).join(", ");
  const rows = (
    await db.execute<{ company_id: string; company_name: string; id: number; source: string; name: string | null; ids: { scheme: string; value: string }[] | null }>(sql.raw(`
      with suspects as (
        select company_id from core.company_identifiers where scheme in (${schemes}) group by company_id, scheme having count(*) > 1)
      select c.id as company_id, c.canonical_name as company_name, s.id, s.source, s.released->'facts'->>'name' as name,
             (select jsonb_agg(i) from jsonb_array_elements(coalesce(s.released->'identifiers', '[]')) i where i->>'scheme' in (${schemes})) as ids
      from core.companies c join staging.source_records s on s.company_id = c.id
      where c.id in (select distinct company_id from suspects)
      order by c.id, s.id`)
    )
  ).rows;
  const byCompany = new Map<string, { name: string; recs: Rec[] }>();
  for (const r of rows) {
    const e = byCompany.get(r.company_id) ?? { name: r.company_name, recs: [] };
    e.recs.push({ id: Number(r.id), source: r.source, name: r.name, ids: r.ids ?? [] });
    byCompany.set(r.company_id, e);
  }
  const plans: SplitPlan[] = [];
  for (const [companyId, { name, recs }] of byCompany) {
    const clusters = clusterRecords(recs);
    if (clusters.length < 2) continue;
    const k = keptCluster(clusters, name);
    const leaving = new Set(clusters.flatMap((c, i) => (i === k ? [] : c.map((r) => r.id))));
    plans.push({
      companyId,
      companyName: name,
      keep: recs.filter((r) => !leaving.has(r.id)).map((r) => r.id),
      leave: clusters
        .filter((_, i) => i !== k)
        .map((c) => ({ recordIds: c.map((r) => r.id), name: c.find((r) => r.name)?.name ?? name, ids: [...new Map(c.flatMap((r) => r.ids).map((i) => [`${i.scheme}:${i.value}`, i])).values()] })),
    });
    if (plans.length >= limit) break;
  }
  return plans;
}

/** Kind: async function. Moves one cluster to a new company (inside a transaction). Returns the new id. */
async function splitOff(tx: EngineTx, from: string, part: SplitPlan["leave"][number]): Promise<string> {
  const [c] = await tx.insert(companies).values({ canonicalName: part.name, normalizedName: normalizeName(part.name) }).returning({ id: companies.id });
  const ids = part.recordIds;
  const pairs = JSON.stringify(part.ids);
  await tx.execute(sql`update staging.source_records set company_id = ${c.id} where id in ${ids}`);
  await tx.execute(sql`update clean.claims set company_id = ${c.id} where source_record_id in ${ids}`);
  await tx.execute(sql`
    update core.company_identifiers ci set company_id = ${c.id}
    from jsonb_to_recordset(${pairs}::jsonb) as x(scheme text, value text)
    where ci.company_id = ${from} and ci.scheme = x.scheme and ci.value = x.value`);
  // The legal names the leaving records state go with them (copied; the old company's recompute keeps its own).
  await tx.execute(sql`
    insert into core.company_names (company_id, name, kind, source, valid_from)
    select ${c.id}, n.name, n.kind, n.source, n.valid_from from core.company_names n
    where n.company_id = ${from} and exists (select 1 from staging.source_records s where s.id in ${ids} and lower(s.released->'facts'->>'name') = lower(n.name))
    on conflict do nothing`);
  await tx.execute(sql`
    delete from core.company_names n where n.company_id = ${from}
      and exists (select 1 from staging.source_records s where s.id in ${ids} and lower(s.released->'facts'->>'name') = lower(n.name))
      and not exists (select 1 from staging.source_records s where s.company_id = ${from} and lower(s.released->'facts'->>'name') = lower(n.name))`);
  await tx.execute(sql`update match.candidates set company_id = ${c.id} where source_record_id in ${ids} and company_id = ${from}`);
  await tx.insert(changes).values({ companyId: c.id, source: "engine", kind: "company_split", oldValue: { from, records: ids } });
  await tx.insert(changes).values({ companyId: from, source: "engine", kind: "company_split", newValue: { to: c.id, records: ids } });
  return c.id;
}

/**
 * Kind: async function. Pass 2: companies holding several CSSF compartment codes. A code is ONE sub-fund of ONE
 * umbrella, so "SELECT" with the codes of MAS VALUE, OFG PORTFOLIO and MOVEARIS is three sub-funds. The code whose
 * CSSF line states the company's own LEI stays (else the lowest); every other code becomes its own sub-fund company.
 * (These codes sit on the company, not on a source record, so pass 1 does not see them.)
 */
export async function splitCompartments(opts: { apply?: boolean }) {
  const rows = (
    await db.execute<{ company_id: string; lei: string | null; code: string; label: string | null; line_lei: string | null }>(sql`
      select i.company_id, c.lei, i.value as code,
             (select l.label from clean.licences l where l.kind = 'compartment' and split_part(l.code, '-', 1) = i.value order by l.last_seen_at desc limit 1) as label,
             (select l.lei from clean.licences l where l.kind = 'compartment' and split_part(l.code, '-', 1) = i.value order by l.last_seen_at desc limit 1) as line_lei
      from core.company_identifiers i join core.companies c on c.id = i.company_id
      where i.scheme = 'cssf_compartment'
        and i.company_id in (select company_id from core.company_identifiers where scheme = 'cssf_compartment' group by 1 having count(*) > 1)
      order by i.company_id, i.value`)
  ).rows;
  const byCompany = new Map<string, typeof rows>();
  for (const r of rows) byCompany.set(r.company_id, [...(byCompany.get(r.company_id) ?? []), r]);
  let moved = 0;
  for (const [companyId, codes] of byCompany) {
    const keep = codes.find((c) => c.lei && c.line_lei === c.lei) ?? codes[0];
    const leaving = codes.filter((c) => c !== keep);
    moved += leaving.length;
    if (!opts.apply) continue;
    await db.transaction(async (tx) => {
      await withActor(tx, "engine:split-conflicts");
      for (const c of leaving) {
        const name = (c.label ?? c.code).trim();
        const [n] = await tx
          .insert(companies)
          .values({ canonicalName: name, normalizedName: normalizeName(name), status: "active", companyKind: "fund", fundRole: "sub_fund", legalVehicle: "sub_fund", registryStatus: "compartment" })
          .returning({ id: companies.id });
        await tx.execute(sql`update core.company_identifiers set company_id = ${n.id} where company_id = ${companyId} and scheme = 'cssf_compartment' and value = ${c.code}`);
        await tx.insert(changes).values({ companyId: n.id, source: "engine", kind: "company_split", oldValue: { from: companyId, compartment: c.code } });
      }
      await tx.insert(changes).values({ companyId, source: "engine", kind: "company_split", newValue: { compartmentsMoved: leaving.map((c) => c.code) } });
    });
  }
  return { companies: byCompany.size, newCompanies: moved, applied: !!opts.apply };
}

/** Kind: async function. Plans, and with apply performs, every split. One transaction per company. */
export async function splitConflicts(opts: { apply?: boolean; limit?: number }) {
  const plans = await planSplits(opts.limit);
  const out = { companies: plans.length, newCompanies: plans.reduce((a, p) => a + p.leave.length, 0), applied: !!opts.apply, examples: plans.slice(0, 8).map((p) => ({ company: p.companyName, leaving: p.leave.map((l) => l.name) })) };
  if (!opts.apply) return out;
  for (const p of plans) {
    await db.transaction(async (tx) => {
      await withActor(tx, "engine:split-conflicts");
      const created: string[] = [];
      for (const part of p.leave) created.push(await splitOff(tx, p.companyId, part));
      await recomputeCompany(tx, p.companyId);
      for (const id of created) await recomputeCompany(tx, id);
    });
  }
  return out;
}
