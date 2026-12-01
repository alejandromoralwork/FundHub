/**
 * FILE: apps/web/src/app/page.tsx
 * PART: website (apps/web)
 * WHAT IT DOES: The home page ("/"). A dark "hero" banner with the pitch and a search box, headline statistics,
 *   the problem FundHub solves, how it works in four steps, the eight service categories, a "referral route vs
 *   FundHub" comparison table, the advisory offer, top-rated providers, the latest articles, and a closing
 *   call to action for service providers.
 * WHERE IT RUNS: on the server (Node.js), as a React server component: it reads the database directly and
 *   sends finished HTML. Even the search box works without any browser code (it is a plain HTML form).
 * FRAMEWORK NOTES: In the Next.js App Router, app/page.tsx (at the top of the app folder) is the home page.
 *   `metadata` sets the <title>/description; `title: { absolute: ... }` ignores the root layout's
 *   "%s · FundHub" template so the home page uses exactly this title. `dynamic = "force-dynamic"` makes
 *   Next.js rebuild the page on every visit so the figures are live.
 * TYPESCRIPT YOU WILL SEE HERE:
 *   - arrays of objects as constants, and a tuple type `[string, string, string][]` (list of 3-text rows).
 *   - `Promise.all` with array destructuring `const [a, b, c] = await ...`.
 *   - `Map` lookup tables; `.map`, `.find`; optional chaining `?.`; nullish coalescing `??`.
 *   - destructuring with renaming `({ icon: Icon, title })`: take `icon` but call it `Icon`.
 *   - JSX `style={{ ... }}`: inline CSS given as a JavaScript object (outer braces = "JS value", inner = object).
 */

// `import { a } from "b"` loads named exports ("next", "lucide-react" = npm libraries; "@/..." = this app's
// src folder; "@fundhub/..." = our shared packages). `import X from "b"` loads the default export.
// Metadata: the Next.js type for page title/description data.
import type { Metadata } from "next";
// Link: Next.js in-site link (switches pages without a full reload).
import Link from "next/link";
// articleHref(kind, slug): builds an article's address, e.g. "/news/my-story".
import { articleHref } from "@/lib/articles";
// Icons from the Lucide library, each drawn as an inline SVG component.
import {
  ArrowRight,
  BadgeCheck,
  Ban,
  Database,
  EyeOff,
  FileSearch,
  Handshake,
  Network,
  Scale,
  Search,
  ShieldCheck,
  TrendingDown,
} from "lucide-react";
// IndependentBadge: the small "Independent" pill shown in the hero.
import { IndependentBadge } from "@/components/badges";
// Our design pieces: ButtonLink (link styled as a button), CtaBand (call-to-action strip), Panel (bordered
// box), SectionTitle (heading with eyebrow label and intro).
import { ButtonLink, CtaBand, Panel, SectionTitle } from "@/components/marketing";
// StatCards: the row of headline-number tiles under the hero.
import { StatCards } from "@/components/stat-cards";
// Stars: draws a 0–5 star rating.
import { Stars } from "@/components/stars";
// Database queries: overall stats, providers per category, fee benchmarks, best-rated providers, articles.
import { getCategoryCounts, getEcosystemStats, getFeeBenchmarks, getTopRatedProviders, listPublishedPosts } from "@fundhub/db/queries";
// Formatting helpers: euros ("€2,500"), plain numbers ("1,234"), and a fee range ("€1,000 – €2,000").
import { formatEur, formatNumber, formatPriceRange, perQuarter } from "@fundhub/core/format";
// ADVISORY_SERVICES: the list of advisory offers (id, label, description) shared with the request forms.
import { ADVISORY_SERVICES } from "@fundhub/core/request-options";
// TAXONOMY: the eight service categories with their slug, label, icon and summary.
import { TAXONOMY } from "@fundhub/core/taxonomy";

/** Kind: constant (Next.js setting). Render on every request so the live figures are always current. */
export const dynamic = "force-dynamic";

/**
 * Kind: constant (Next.js metadata). `absolute` means "use this exact title" (no "· FundHub" suffix added by
 * the root layout's template, since the brand is already in it).
 */
export const metadata: Metadata = {
  title: { absolute: "FundHub · Independent Fund Services Comparator & Advisor in Luxembourg" },
  description:
    "Compare Luxembourg fund administrators, depositaries, ManCos, tax and legal providers on real fees, technology and peer reviews. Independent: no referral fees, no commissions.",
};

/**
 * Kind: constant (array of objects). The three market problems shown in "The problem" section.
 * `icon` holds a component itself (not text), so it can be drawn later as <Icon />.
 */
const PROBLEMS = [
  {
    icon: Network,
    title: "Referral loops, not choice",
    body: "Managers are steered to a few 'trusted' providers by the law firms and administrators who set up their fund, often under pre-agreed referral fees or reciprocal deals.",
  },
  {
    icon: EyeOff,
    title: "No public price benchmarks",
    body: "Fees are almost never published. Without market references, incoming funds routinely overpay for essential services.",
  },
  {
    icon: Scale,
    title: "Proposals you can't compare",
    body: "Each provider defines scope and fees its own way, so a true apples-to-apples comparison is impossible, and boutiques never get a fair hearing.",
  },
];

/**
 * Kind: constant (array of objects). The four "How FundHub works" steps: number label `n`, `title`,
 * explanation `body`, and `href`, the page each step card links to.
 */
const STEPS = [
  {
    n: "01",
    title: "Compare",
    body: "Filter every indexed provider by service, licence, asset class, tech stack, scale and peer score.",
    href: "/compare",
  },
  {
    n: "02",
    title: "Benchmark",
    body: "See empirical fee ranges per category and provider type before you talk to anyone.",
    href: "/benchmarks",
  },
  {
    n: "03",
    title: "Request quotes",
    body: "Send one standardized RFI, so every proposal covers the same scope and can be compared line by line.",
    href: "/rfi",
  },
  {
    n: "04",
    title: "Negotiate",
    body: "Bring a FundHub advisor to the table for a fee audit and pricing negotiation, paid by you, not by the provider.",
    href: "/advisory",
  },
];

/**
 * Kind: constant with an explicit type. `[string, string, string][]` means "an array of rows, each row being
 * exactly three texts" (a fixed-length array is called a tuple). Each row is
 * [topic, how the usual referral route does it, how FundHub does it] for the comparison table.
 */
const ROUTE_ROWS: [string, string, string][] = [
  ["Who pays the adviser", "Often the provider, via referral fees or reciprocal deals", "Only you: flat fee or share of savings"],
  ["Providers considered", "Two or three pre-selected 'partners'", "The whole indexed market, from boutique to institutional"],
  ["Price visibility", "None; quotes requested one by one", "Empirical fee ranges and benchmarks up front"],
  ["Comparability", "Bespoke proposals, different scopes", "Standardized taxonomy and RFI"],
  ["Reviews & reputation", "Word of mouth", "Closed, verified peer reviews, independent of ad spend"],
];

/**
 * Kind: async React component (server component) — the home page. Takes no parameters.
 * @returns `Promise<JSX>`: the whole home page, ready once the database figures have arrived.
 */
export default async function HomePage() {
  // Run five database queries at the same time and wait for all of them. The results come back in the same
  // order as the list, and array destructuring gives each a name:
  // stats (overall figures), counts (providers per category), benchmarks (fees per category),
  // top (the 4 best-rated providers), latest (the 3 newest articles).
  const [stats, counts, benchmarks, top, latest] = await Promise.all([
    getEcosystemStats(),
    getCategoryCounts(),
    getFeeBenchmarks(),
    getTopRatedProviders(4),
    listPublishedPosts({ limit: 3 }),
  ]);
  // A Map (lookup table) from category slug to its benchmark, so each category card can find its fees with
  // `bench.get(slug)`. Each `[b.category, b]` is a [key, value] pair.
  const bench = new Map(benchmarks.map((b) => [b.category, b]));

  return (
    <main className="flex-1">
      {/* Hero */}
      {/* Dark full-width banner. `relative` lets the grid pattern below be positioned over it, and
          `overflow-hidden` hides anything that sticks out. */}
      <section className="relative overflow-hidden bg-ink-900 text-white">
        {/* Decorative faint grid in the background: two CSS gradients drawing 1px white lines every 40px, at
            7% opacity (`opacity-[0.07]`). `aria-hidden` hides it from screen readers; `pointer-events-none`
            lets clicks pass through it. `style={{...}}` is inline CSS written as a JavaScript object. */}
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0 opacity-[0.07]"
          style={{
            backgroundImage:
              "linear-gradient(to right, #fff 1px, transparent 1px), linear-gradient(to bottom, #fff 1px, transparent 1px)",
            backgroundSize: "40px 40px",
          }}
        />
        <div className="relative mx-auto max-w-6xl px-4 py-12 sm:px-6 sm:py-16">
          <IndependentBadge className="bg-emerald/15 text-emerald ring-emerald/40" />
          <h1 className="mt-4 max-w-3xl text-3xl font-semibold leading-tight sm:text-4xl">
            Luxembourg&apos;s independent fund services comparator, and your advisor at the negotiating table.
          </h1>
          <p className="mt-4 max-w-2xl text-base leading-relaxed text-slate-300">
            Compare fund administrators, depositaries, ManCos, tax, legal and corporate-services providers on real fees,
            technology and peer reviews. When it&apos;s time to negotiate, our advisors sit on <em>your</em> side of the
            table. <span className="font-semibold text-white">No referral fees. No commissions. Ever.</span>
          </p>

          {/* Search box as a plain HTML form: submitting it opens /compare?q=<typed text> (method "get" puts
              the field values in the URL). No JavaScript is needed. `role="search"` helps screen readers. */}
          <form action="/compare" method="get" role="search" className="mt-7 flex max-w-2xl flex-col gap-2 sm:flex-row">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input
                type="search"
                name="q"
                aria-label="Search providers"
                placeholder="e.g. depositary-lite, eFront, RAIF, transfer pricing…"
                className="w-full rounded-md border border-white/10 bg-white py-3 pl-10 pr-3 text-sm text-ink placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-emerald"
              />
            </div>
            <button
              type="submit"
              className="rounded-md bg-emerald px-5 py-3 text-sm font-semibold text-white hover:bg-emerald-700"
            >
              Compare providers
            </button>
          </form>

          {/* Three trust points with a shield icon each: an inline array of texts turned into <span>s by `.map`. */}
          <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-slate-300">
            {["Paid by buyers, never by referrals", "Rankings can't be bought", "Data from RCS, RESA & CSSF registers"].map(
              (t) => (
                <span key={t} className="flex items-center gap-1.5">
                  <ShieldCheck className="h-3.5 w-3.5 text-emerald" /> {t}
                </span>
              ),
            )}
          </div>

          <div className="mt-8 flex flex-wrap gap-2">
            <ButtonLink href="/advisory" variant="ghost">
              <Handshake className="h-4 w-4" /> Talk to an independent advisor
            </ButtonLink>
            <ButtonLink href="/independence" variant="ghost">
              Why independence matters <ArrowRight className="h-4 w-4" />
            </ButtonLink>
          </div>
        </div>
      </section>

      {/* Headline numbers. Each tile is an object: `label`, display `value` (already formatted as text;
          `String(...)` turns a number into text), an `icon`, an optional `hint` and optional `accent`
          (highlighted tile). */}
      <StatCards
        stats={[
          { label: "Indexed Providers", value: formatNumber(stats.indexedProviders), icon: Database },
          { label: "Service Categories", value: String(TAXONOMY.length), icon: FileSearch },
          {
            label: "Avg. Market Fee",
            value: formatEur(stats.marketAvgMidpoint),
            icon: TrendingDown,
            hint: "Midpoint per quarter, all categories",
          },
          { label: "FundHub Verified", value: formatNumber(stats.verifiedProviders), icon: BadgeCheck, accent: true },
        ]}
      />

      <div className="mx-auto max-w-6xl space-y-14 px-4 py-12 sm:px-6">
        {/* Problem */}
        <section>
          <SectionTitle
            eyebrow="The problem"
            title="The Luxembourg “black box”"
            lead="Europe's largest fund domicile still selects service providers through closed networks and personal contacts. That creates conflicts of interest and keeps prices hidden."
          />
          <div className="mt-6 grid gap-4 md:grid-cols-3">
            {/* `({ icon: Icon, title, body })` destructures each object and renames `icon` to `Icon`, because
                JSX only treats capitalised names as components. */}
            {PROBLEMS.map(({ icon: Icon, title, body }) => (
              <Panel key={title}>
                <Icon className="h-5 w-5 text-red-500" />
                <h3 className="mt-3 text-sm font-semibold text-ink">{title}</h3>
                <p className="mt-1.5 text-sm leading-relaxed text-ink-600">{body}</p>
              </Panel>
            ))}
          </div>
        </section>

        {/* How it works */}
        <section>
          <SectionTitle
            eyebrow="How FundHub works"
            title="From opaque referrals to an objective, data-driven choice"
          />
          {/* 1, 2 or 4 columns depending on screen width. `group` on the link lets children react to hovering
              the whole card (`group-hover:underline` underlines the title). */}
          <ol className="mt-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {STEPS.map((s) => (
              <li key={s.n}>
                <Link href={s.href} className="group block h-full rounded-lg border border-slate-200 bg-white p-5 hover:border-emerald/50">
                  <p className="font-mono text-xs text-emerald-700">{s.n}</p>
                  <h3 className="mt-1 text-sm font-semibold text-ink group-hover:underline">{s.title}</h3>
                  <p className="mt-1.5 text-sm leading-relaxed text-ink-600">{s.body}</p>
                </Link>
              </li>
            ))}
          </ol>
        </section>

        {/* Categories */}
        <section>
          <div className="flex flex-wrap items-end justify-between gap-3">
            <SectionTitle
              eyebrow="What we compare"
              title="Eight service categories, one standard taxonomy"
              lead="Every provider is mapped to the same sub-services, so you compare like with like."
            />
            <Link href="/services" className="text-sm font-medium text-emerald-700 hover:underline">
              All categories →
            </Link>
          </div>
          <div className="mt-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {/* One clickable card per category. The arrow function has a `{ }` body so it can prepare
                variables, then `return`s the JSX. */}
            {TAXONOMY.map((c) => {
              // Capitalised copy of the icon so it can be drawn as <Icon />.
              const Icon = c.icon;
              // This category's fee benchmark, or undefined if none.
              const b = bench.get(c.slug);
              // In the card footer: `counts[c.slug] ?? 0` = provider count or 0; `b && ...` shows the
              // "from €X/qtr" starting price only when fee data exists.
              return (
                <Link
                  key={c.slug}
                  href={`/services/${c.slug}`}
                  className="group flex flex-col rounded-lg border border-slate-200 bg-white p-4 hover:border-emerald/50 hover:shadow-sm"
                >
                  <span className="flex h-8 w-8 items-center justify-center rounded-md bg-ink-900 text-emerald">
                    <Icon className="h-4 w-4" />
                  </span>
                  <h3 className="mt-3 text-sm font-semibold text-ink group-hover:underline">{c.label}</h3>
                  <p className="mt-1 flex-1 text-xs leading-relaxed text-ink-600">{c.short}</p>
                  <p className="mt-3 flex items-center justify-between text-[11px] text-slate-500">
                    <span className="tnum">{counts[c.slug] ?? 0} providers</span>
                    {b && <span className="tnum">from {formatEur(b.lowestMin)}/qtr</span>}
                  </p>
                </Link>
              );
            })}
          </div>
        </section>

        {/* Independence */}
        <section>
          <SectionTitle
            eyebrow="Independence"
            title="The referral route vs. FundHub"
            lead="We don't take a cut from the providers we compare. That's the whole point."
          />
          {/* Comparison table; scrolls sideways on phones narrower than its 640px minimum width. */}
          <div className="mt-6 overflow-x-auto rounded-lg border border-slate-200 bg-white">
            <table className="w-full min-w-[640px] text-sm">
              <thead className="bg-canvas text-left text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-4 py-2.5" />
                  <th className="px-4 py-2.5">
                    <span className="flex items-center gap-1.5">
                      <Ban className="h-3.5 w-3.5 text-red-500" /> Typical referral route
                    </span>
                  </th>
                  <th className="px-4 py-2.5">
                    <span className="flex items-center gap-1.5 text-emerald-700">
                      <ShieldCheck className="h-3.5 w-3.5" /> FundHub
                    </span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {/* Each row tuple is destructured into k (topic), them (referral route), us (FundHub). */}
                {ROUTE_ROWS.map(([k, them, us]) => (
                  <tr key={k}>
                    <td className="px-4 py-3 font-medium text-ink">{k}</td>
                    <td className="px-4 py-3 text-ink-600">{them}</td>
                    <td className="px-4 py-3 font-medium text-emerald-700">{us}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Link href="/independence" className="mt-3 inline-block text-sm font-medium text-emerald-700 hover:underline">
            Read the Independence Charter →
          </Link>
        </section>

        {/* Advisory */}
        {/* A 5-column grid on large screens: the pitch takes 2 columns (`lg:col-span-2`), the service boxes 3. */}
        <section className="grid gap-6 lg:grid-cols-5">
          <div className="lg:col-span-2">
            <SectionTitle
              eyebrow="Independent advisory"
              title="An advocate on your side of the table"
              lead="For managers who want high-touch support, our senior operational experts apply FundHub's market data directly to your provider selection and fee negotiation."
            />
            <p className="mt-4 rounded-md bg-emerald-50 px-3 py-2 text-sm text-emerald-700">
              <span className="font-semibold">Conflict-free mandate:</span> you pay a flat advisory fee or a share of the
              savings we capture. Providers pay us nothing for your business.
            </p>
            <div className="mt-5 flex flex-wrap gap-2">
              <ButtonLink href="/advisory#contact" variant="dark">
                Book a consultation
              </ButtonLink>
              <ButtonLink href="/advisory" variant="outline">
                How it works
              </ButtonLink>
            </div>
          </div>
          <div className="grid gap-3 sm:grid-cols-2 lg:col-span-3">
            {ADVISORY_SERVICES.map((s) => (
              <Panel key={s.id} className="p-4">
                <h3 className="text-sm font-semibold text-ink">{s.label}</h3>
                <p className="mt-1 text-xs leading-relaxed text-ink-600">{s.description}</p>
              </Panel>
            ))}
          </div>
        </section>

        {/* Top-rated + insights */}
        <section className="grid gap-6 lg:grid-cols-2">
          <div>
            <div className="flex items-end justify-between">
              <h2 className="text-lg font-semibold text-ink">Top-rated verified providers</h2>
              <Link href="/compare" className="text-xs font-medium text-emerald-700 hover:underline">
                Open comparator →
              </Link>
            </div>
            {/* One row per top provider: name and category on the left, stars, rating and fee range on the right.
                `TAXONOMY.find(...)?.label` finds the provider's category and reads its label; `?.` avoids a
                crash if no category matches. `p.rating.toFixed(1)` shows the rating with one decimal ("4.3").
                `truncate` cuts long names with "…" instead of wrapping. */}
            <ul className="mt-3 divide-y divide-slate-100 rounded-lg border border-slate-200 bg-white">
              {top.map((p) => (
                <li key={p.id}>
                  <Link href={`/providers/${p.slug}`} className="flex items-center justify-between gap-3 px-4 py-3 hover:bg-canvas">
                    <span className="min-w-0">
                      <span className="flex items-center gap-1.5 truncate text-sm font-medium text-ink">
                        <BadgeCheck className="h-3.5 w-3.5 shrink-0 text-emerald" />
                        <span className="truncate">{p.name}</span>
                      </span>
                      <span className="text-xs text-slate-500">
                        {TAXONOMY.find((c) => c.slug === p.category)?.label}
                      </span>
                    </span>
                    <span className="shrink-0 text-right">
                      <span className="flex items-center justify-end gap-1">
                        <Stars score={p.rating} />
                        <span className="tnum text-xs font-medium">{p.rating.toFixed(1)}</span>
                      </span>
                      <span className="tnum text-[11px] text-slate-500">{formatPriceRange(p.priceMin, p.priceMax)}{perQuarter(p.priceMin, p.priceMax)}</span>
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          </div>
          <div>
            <div className="flex items-end justify-between">
              <h2 className="text-lg font-semibold text-ink">News & Learn</h2>
              <span className="flex gap-3 text-xs font-medium text-emerald-700">
                <Link href="/news" className="hover:underline">
                  News →
                </Link>
                <Link href="/learn" className="hover:underline">
                  Learn →
                </Link>
              </span>
            </div>
            {/* The three newest articles (news or learn) as clickable cards; `line-clamp-2` cuts the summary
                after two lines. */}
            <ul className="mt-3 space-y-3">
              {latest.map((i) => (
                <li key={i.slug}>
                  <Link
                    href={articleHref(i.kind, i.slug)}
                    className="block rounded-lg border border-slate-200 bg-white p-4 hover:border-emerald/50"
                  >
                    <p className="text-[10px] font-semibold uppercase tracking-wide text-emerald-700">{i.topic}</p>
                    <p className="mt-0.5 text-sm font-semibold text-ink">{i.title}</p>
                    <p className="mt-1 line-clamp-2 text-xs text-ink-600">{i.summary}</p>
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        </section>

        {/* Closing call to action aimed at service providers. */}
        <CtaBand
          title="Are you a service provider?"
          body="Every active Luxembourg provider is listed for free. Claim your profile, get your data verified at no cost, and compete on merit, not on referral networks."
          primary={{ href: "/for-providers", label: "For service providers" }}
          secondary={{ href: "/methodology", label: "Our methodology" }}
        />
      </div>
    </main>
  );
}
