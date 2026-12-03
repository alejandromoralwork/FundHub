"use client";
/**
 * FILE: apps/admin/src/components/engine-lbr.tsx
 * PART: console (apps/admin)
 * WHAT IT DOES: The LBR coverage page, in four parts:
 *   1. Discovery — which RCS numbers exist: numbers known per prefix vs the highest number seen, the search
 *      sweep's words (done / left / list full), name searches;
 *   2. Capture — companies captured / to capture / not found (all, and in the document scope) and the active round;
 *   3. Documents — for captured companies in the document scope, the key PDFs saved vs missing;
 *   4. Activity — per day (numbers found, searches, companies captured, PDFs saved), the extension's recent runs,
 *      and the numbers LBR did not show (not found, or once so far).
 * WHERE IT RUNS: in the browser (client component), rendered by app/(console)/engine/lbr/page.tsx.
 */

import Link from "next/link";
import { Alert, Card, Col, Empty, Progress, Row, Space, Statistic, Table, Tag, Typography } from "antd";
import type { lbrCoveragePage } from "@/lib/engine-data";
import { CurrentRoundCard, fmt, STATE_COLOR } from "./engine-overview";

type Data = Awaited<ReturnType<typeof lbrCoveragePage>>;

const pct = (a: number, b: number | null | undefined) => (b ? Math.round((a / b) * 1000) / 10 : 0);
const n = (v: number | null | undefined) => (v ?? 0).toLocaleString();
const RUN_COLOR: Record<string, string> = { ...STATE_COLOR, ended: "default", lost: "orange" };

/** Kind: React component. The page. */
export function LbrCoverage({ data }: { data: Data }) {
  const { sweep, companies: c, documents: d } = data;
  const w = sweep.words;
  const names = Object.fromEntries(data.nameSearches.map((r) => [r.status, r.n]));
  const namesTotal = data.nameSearches.reduce((a, r) => a + r.n, 0);
  return (
    <Space direction="vertical" size="large" style={{ width: "100%" }}>
      <Typography.Paragraph type="secondary" style={{ marginBottom: 0 }}>
        How far the LBR capture has got. <b>Discovery</b> finds which RCS numbers exist (search sweep, name searches, bulk data);{" "}
        <b>rounds</b> capture the companies we know; their <b>key documents</b> (fixed list of filing types) are then saved. Numbers found by discovery join
        the active round within 10 minutes. Worked through with the FundHub LBR Capture extension (Autopilot: ▶ Companies / ▶ Discovery).
      </Typography.Paragraph>

      {/* ---------------- 1. Discovery */}
      <Typography.Title level={5} style={{ margin: 0 }}>1 · Discovery — which companies exist</Typography.Title>
      <Row gutter={16}>
        <Col span={12}>
          <Card size="small" title="RCS numbers known per prefix (vs highest number seen)">
            {sweep.coverage.length === 0 ? (
              <Empty description="No RCS numbers yet." />
            ) : (
              sweep.coverage.map((k) => (
                <div key={k.prefix}>
                  <Typography.Text>
                    <b>{k.prefix}</b>: {n(k.known)} known of up to {k.max ? n(k.max) : "?"}
                  </Typography.Text>
                  <Progress percent={pct(k.known, k.max)} size="small" />
                </div>
              ))
            )}
          </Card>
        </Col>
        <Col span={12}>
          <Card size="small" title="Search sweep (words searched on LBR)">
            {!sweep.planned ? (
              <Typography.Text type="secondary">No search list yet: extension popup → 1 · Find companies → Prepare search list.</Typography.Text>
            ) : (
              <>
                <Progress percent={pct(w.done, w.total)} format={() => `${n(w.done)} / ${n(w.total)}`} />
                <Row gutter={8} style={{ marginTop: 8 }}>
                  <Col span={6}><Statistic title="Words left" value={w.pending} /></Col>
                  <Col span={6}><Statistic title="New numbers found" value={w.found} /></Col>
                  <Col span={6}><Statistic title="Lists full" value={w.capped} /></Col>
                  <Col span={6}><Statistic title="Skipped" value={w.skipped} /></Col>
                </Row>
                <Typography.Text type="secondary">Today: {n(w.today)} searches, {n(w.found_today)} new numbers.</Typography.Text>
                <Table size="small" pagination={false} style={{ marginTop: 8 }} rowKey="phase" dataSource={sweep.phases}
                  columns={[
                    { title: "Phase", dataIndex: "phase" },
                    { title: "Words", dataIndex: "total", render: n },
                    { title: "Done", dataIndex: "done", render: (v: number, r) => `${n(v)} (${pct(v, r.total)} %)` },
                    { title: "New numbers", dataIndex: "found", render: n },
                  ]} />
              </>
            )}
          </Card>
          <Card size="small" title="Name searches (in-scope companies without an RCS number)" style={{ marginTop: 16 }}>
            {namesTotal === 0 ? (
              <Typography.Text type="secondary">None.</Typography.Text>
            ) : (
              <Space wrap>
                {data.nameSearches.map((r) => (
                  <Tag key={r.status} color={r.status === "pending" ? "default" : r.status === "no_match" ? "red" : "green"}>{r.status}: {n(r.n)}</Tag>
                ))}
                <Typography.Text type="secondary">{pct(namesTotal - (names.pending ?? 0), namesTotal)} % searched</Typography.Text>
              </Space>
            )}
          </Card>
        </Col>
      </Row>

      {/* ---------------- 2. Capture */}
      <Typography.Title level={5} style={{ margin: 0 }}>2 · Capture — company pages saved</Typography.Title>
      <Row gutter={16}>
        <Col span={6}><Card size="small"><Statistic title="RCS numbers known" value={c.known} /></Card></Col>
        <Col span={6}><Card size="small"><Statistic title="Captured" value={c.captured} suffix={<small>({pct(c.captured, c.known)} %)</small>} /><Typography.Text type="secondary">today {n(c.captured_today)}</Typography.Text></Card></Col>
        <Col span={6}><Card size="small"><Statistic title="To capture" value={c.remaining} /></Card></Col>
        <Col span={6}><Card size="small"><Statistic title="Not found on LBR" value={c.not_found} /></Card></Col>
      </Row>
      <Card size="small" title="In the document scope (CSSF entities, service providers, investment-related companies)">
        <Progress percent={pct(c.scope_captured, c.scope_known)} format={() => `${n(c.scope_captured)} / ${n(c.scope_known)}`} />
        <Typography.Text type="secondary">{n(c.scope_remaining)} still to capture. Rounds take these first.</Typography.Text>
      </Card>
      <CurrentRoundCard round={data.round} />

      {/* ---------------- 3. Documents */}
      <Typography.Title level={5} style={{ margin: 0 }}>3 · Key documents (captured companies in the document scope)</Typography.Title>
      <Row gutter={16}>
        <Col span={12}>
          <Card size="small" title="Key PDFs saved">
            <Progress percent={pct(d.saved, d.wanted)} format={() => `${n(d.saved)} / ${n(d.wanted)}`} />
            <Typography.Text type="secondary">
              {n(d.missing)} missing. All filings known: {n(d.filings)}; PDFs saved in all: {n(d.all_saved)}. Struck-off companies keep only accounts, domiciliation / registered office
              and the latest articles ({n(d.struck_companies)} of these companies).
            </Typography.Text>
          </Card>
        </Col>
        <Col span={12}>
          <Card size="small" title="Companies">
            <Progress percent={pct(d.complete, d.companies)} format={() => `${n(d.complete)} / ${n(d.companies)} complete`} />
            <Typography.Text type="secondary">
              {n(d.missing_companies)} companies miss some PDFs. To fetch them: extension work-list filter <b>Missing documents</b>, then ▶ Companies (or wait for the next round).
            </Typography.Text>
          </Card>
        </Col>
      </Row>

      {/* ---------------- 4. Activity */}
      <Typography.Title level={5} style={{ margin: 0 }}>4 · Activity</Typography.Title>
      <Row gutter={16}>
        <Col span={10}>
          <Card size="small" title="Per day">
            <Table size="small" pagination={false} rowKey="day" dataSource={[...data.daily].reverse()}
              columns={[
                { title: "Day", dataIndex: "day" },
                { title: "Searches", dataIndex: "searches", render: n },
                { title: "Bulk numbers", dataIndex: "numbers", render: n },
                { title: "Captured", dataIndex: "captured", render: n },
                { title: "PDFs", dataIndex: "documents", render: n },
              ]} />
          </Card>
        </Col>
        <Col span={14}>
          <Card size="small" title="Extension runs" extra={<Link href="/engine/rounds">Rounds →</Link>}>
            {data.runsTablesMissing && <Alert type="warning" showIcon style={{ marginBottom: 8 }} message="Runs are not recorded yet: the engine database migration 0011 has not run." />}
            <Table size="small" pagination={{ pageSize: 10, hideOnSinglePage: true }} rowKey="id" dataSource={data.runs as RunRow[]}
              locale={{ emptyText: "No runs recorded yet." }}
              columns={[
                { title: "Started", dataIndex: "started_at", render: fmt },
                { title: "State", dataIndex: "state", render: (s: string) => <Tag color={RUN_COLOR[s] ?? "default"}>{s}</Tag> },
                { title: "Round", dataIndex: "round_name", render: (v: string | null) => v ?? "—" },
                { title: "Done", dataIndex: "companies_done", render: n },
                { title: "Failed", dataIndex: "companies_failed", render: n },
                { title: "PDFs", dataIndex: "documents_saved", render: n },
                { title: "Ended", dataIndex: "stop_reason", render: (v: string | null, r) => (r.ended_at ? <Typography.Text type="secondary">{fmt(r.ended_at)} · {v ?? ""}</Typography.Text> : `seen ${fmt(r.last_seen_at)}`) },
              ]} />
          </Card>
        </Col>
      </Row>
      <Row gutter={16}>
        <Col span={12}>
          <Card size="small" title="Marked not found on LBR">
            <Table size="small" pagination={{ pageSize: 10, hideOnSinglePage: true }} rowKey="rcs" dataSource={data.notFound} locale={{ emptyText: "None." }}
              columns={[
                { title: "RCS", dataIndex: "rcs" },
                { title: "Name", dataIndex: "name", render: (v: string | null) => v ?? "—" },
                { title: "Marked", dataIndex: "at", render: fmt },
              ]} />
          </Card>
        </Col>
        <Col span={12}>
          <Card size="small" title={`Not shown by LBR (marked not found at ${data.notShownTimes} times, an hour apart)`}>
            <Table size="small" pagination={{ pageSize: 10, hideOnSinglePage: true }} rowKey="rcs" dataSource={data.notShown} locale={{ emptyText: "None." }}
              columns={[
                { title: "RCS", dataIndex: "rcs" },
                { title: "Times", dataIndex: "times" },
                { title: "Last", dataIndex: "last", render: fmt },
              ]} />
          </Card>
        </Col>
      </Row>
    </Space>
  );
}

/** Kind: type alias. One row of the runs table (core/capture-runs.ts listRuns). */
type RunRow = {
  id: number;
  started_at: string;
  last_seen_at: string | null;
  ended_at: string | null;
  stop_reason: string | null;
  state: string;
  round_name: string | null;
  companies_done: number;
  companies_failed: number;
  documents_saved: number;
};
