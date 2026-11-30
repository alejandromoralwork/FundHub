"use client";
/**
 * FILE: apps/admin/src/components/engine-cssf.tsx
 * PART: console (apps/admin)
 * WHAT IT DOES: The CSSF register replica page: a per-type summary (listed today, entered / left since the first
 *   copy), the register (one row per CSSF entity, its type = licence, its licence lines) and the movements feed
 *   (who entered or left the list, licences gained or lost, deactivations, type changes, renames). Filters live in
 *   the URL so a view can be bookmarked; CSV export of the same view.
 * WHERE IT RUNS: in the browser, rendered by app/(console)/engine/cssf/page.tsx.
 */

import Link from "next/link";
import { useRouter } from "next/navigation";
import { Alert, Button, Card, Input, Select, Space, Table, Tabs, Tag, Typography } from "antd";
import { DownloadOutlined } from "@ant-design/icons";
import type { cssfPage, CssfFilters } from "@/lib/engine-data";
import { REGISTRY_COLOR, REGISTRY_LABEL } from "./engine-registry";

type Data = Awaited<ReturnType<typeof cssfPage>>;
type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Kind: constant. Movement → label and colour. */
export const MOVEMENT: Record<string, { label: string; color: string }> = {
  entered: { label: "entered the list", color: "green" },
  left: { label: "left the list", color: "red" },
  licence_gained: { label: "licence gained", color: "green" },
  licence_lost: { label: "licence lost", color: "red" },
  deactivated: { label: "deactivated", color: "volcano" },
  reactivated: { label: "reactivated", color: "cyan" },
  type_changed: { label: "type changed", color: "purple" },
  end_date_set: { label: "end date set", color: "orange" },
  renamed: { label: "renamed", color: "blue" },
  moved: { label: "address changed", color: "default" },
  compartment_added: { label: "compartment added", color: "default" },
  compartment_closed: { label: "compartment closed", color: "default" },
  other_change: { label: "other change", color: "default" },
};

const day = (v: unknown) => (typeof v === "string" ? v.slice(0, 10) : "—");
const short = (v: unknown) => (v == null ? "—" : typeof v === "object" ? ((v as Row).label ?? (v as Row).code ?? (v as Row).raw ?? JSON.stringify(v)) : String(v));

export function CssfView({ data, filters }: { data: Data; filters: CssfFilters }) {
  const router = useRouter();
  const go = (patch: Partial<CssfFilters>) => {
    const next = { ...filters, page: undefined, ...patch };
    const q = new URLSearchParams(Object.entries(next).filter(([, v]) => v !== undefined && v !== "") as [string, string][]);
    router.push(`/engine/cssf${q.size ? `?${q}` : ""}`);
  };
  const exportQ = new URLSearchParams(Object.entries({ ...filters, page: undefined }).filter(([, v]) => v) as [string, string][]);
  const typeOptions = data.summary.map((s) => ({ value: s.type, label: `${s.type} — ${s.label ?? ""} (${s.listed})` }));
  const sinceBaseline = data.summary.reduce((a, s) => ({ entered: a.entered + s.entered, left: a.left + s.left, lic: a.lic + s.licence_changes }), { entered: 0, left: 0, lic: 0 });
  const pagination = { current: data.page, pageSize: data.pageSize, total: data.total, showSizeChanger: false, onChange: (page: number) => go({ page: String(page) }) };
  const entityLink = (r: Row) => (r.company_id ? <Link href={`/engine/companies/${r.company_id}`}>{r.name}</Link> : r.name);

  return (
    <Space direction="vertical" size={16} style={{ width: "100%" }}>
      <Card size="small" title="CSSF register — replica with change tracking"
        extra={<Typography.Text type="secondary">Copied daily from CSSF eDesk (census 10:30, licence details every 7 days) · last census {data.lastCensus ?? "—"}</Typography.Text>}>
        <Alert type="info" showIcon style={{ marginBottom: 12 }}
          message={`Baseline: ${data.baseline?.note ?? "first full copy"}. Since then: ${sinceBaseline.entered} entered, ${sinceBaseline.left} left, ${sinceBaseline.lic} licence changes.`}
          description="Each CSSF entity type is a licence / status (e.g. AIFM_AUT = authorised AIFM, SPP = specialised PFS). Leaving a type's list = losing that licence. Movements appear from the next censuses on." />
        <Table size="small" rowKey="type" dataSource={data.summary} pagination={false} scroll={{ y: 260 }}
          onRow={(s) => ({ onClick: () => go({ type: filters.type === s.type ? undefined : s.type }), style: { cursor: "pointer", background: filters.type === s.type ? "rgba(22,119,255,0.08)" : undefined } })}
          columns={[
            { title: "Type", dataIndex: "type", width: 230, render: (t: string) => <span className="mono">{t}</span> },
            { title: "Licence / status", dataIndex: "label" },
            { title: "Listed", dataIndex: "listed", width: 80, align: "right" },
            { title: "Active", dataIndex: "active", width: 80, align: "right" },
            { title: "Entered", dataIndex: "entered", width: 80, align: "right", render: (n: number) => (n ? <Typography.Text type="success">+{n}</Typography.Text> : 0) },
            { title: "Left", dataIndex: "left", width: 80, align: "right", render: (n: number) => (n ? <Typography.Text type="danger">−{n}</Typography.Text> : 0) },
            { title: "Licence changes", dataIndex: "licence_changes", width: 120, align: "right" },
          ]} />
      </Card>

      <Card size="small">
        <Tabs activeKey={data.tab} onChange={(tab) => go({ tab, movement: undefined, state: undefined })}
          tabBarExtraContent={<Button size="small" icon={<DownloadOutlined />} href={`/admin/api/engine/cssf/export?${exportQ}`}>CSV</Button>}
          items={[
            { key: "register", label: `Register${data.tab === "register" ? ` (${data.total.toLocaleString()})` : ""}` },
            { key: "movements", label: `Movements${data.tab === "movements" ? ` (${data.total.toLocaleString()})` : ""}` },
          ]} />
        <Space wrap style={{ marginBottom: 12 }}>
          <Input.Search allowClear placeholder="Name, CSSF code, LEI, B123456…" defaultValue={filters.q} style={{ width: 300 }} onSearch={(q) => go({ q })} />
          <Select allowClear showSearch optionFilterProp="label" placeholder="Entity type / licence" style={{ width: 340 }} value={filters.type} options={typeOptions} onChange={(type) => go({ type })} />
          {data.tab === "register" ? (
            <Select allowClear placeholder="State" style={{ width: 170 }} value={filters.state} onChange={(state) => go({ state })}
              options={[{ value: "active", label: "Active" }, { value: "inactive", label: "Listed, not active" }, { value: "gone", label: "Left the list" }]} />
          ) : (
            <>
              <Select allowClear placeholder="Movement (main ones)" style={{ width: 200 }} value={filters.movement} onChange={(movement) => go({ movement })}
                options={Object.entries(MOVEMENT).map(([value, m]) => ({ value, label: m.label }))} />
              <Select style={{ width: 200 }} value={filters.baseline === "yes" ? "yes" : "no"} onChange={(b) => go({ baseline: b === "yes" ? "yes" : undefined })}
                options={[{ value: "no", label: "Real changes only" }, { value: "yes", label: "Include the first copy" }]} />
            </>
          )}
        </Space>

        {data.tab === "register" ? (
          <Table size="small" rowKey="cssf_id" dataSource={data.rows} pagination={pagination}
            columns={[
              { title: "Entity", render: (_, r: Row) => <Space direction="vertical" size={0}>{entityLink(r)}<Typography.Text type="secondary" className="mono">{r.cssf_code ?? r.cssf_id}{r.lei ? ` · ${r.lei}` : ""}</Typography.Text></Space> },
              { title: "Type / licence", width: 260, render: (_, r: Row) => <Space direction="vertical" size={0}><span className="mono">{r.entity_type}</span><Typography.Text type="secondary">{r.entity_type_label}</Typography.Text></Space> },
              { title: "Licence lines", dataIndex: "licences", render: (ls: string[], r: Row) => <Space size={[2, 2]} wrap>{ls.slice(0, 6).map((l) => <Tag key={l}>{l}</Tag>)}{ls.length > 6 && <Tag>+{ls.length - 6}</Tag>}{r.compartments > 0 && <Tag color="blue">{r.compartments} compartments</Tag>}</Space> },
              { title: "State", width: 130, render: (_, r: Row) => (!r.listed ? <Tag color="red">left {day(r.left_at)}</Tag> : r.active ? <Tag color="green">active</Tag> : <Tag color="orange">not active</Tag>) },
              { title: "CSSF since", dataIndex: "valid_from", width: 100, render: day },
              { title: "RCS", width: 140, render: (_, r: Row) => <Space direction="vertical" size={0}><span className="mono">{r.rcs_number ?? "—"}</span>{r.registry_status && <Tag color={REGISTRY_COLOR[r.registry_status]}>{REGISTRY_LABEL[r.registry_status] ?? r.registry_status}</Tag>}</Space> },
            ]} />
        ) : (
          <Table size="small" rowKey="id" dataSource={data.rows} pagination={pagination}
            locale={{ emptyText: "No changes since the first copy yet — they appear after the next CSSF censuses." }}
            columns={[
              { title: "Detected", dataIndex: "detected_at", width: 110, render: day },
              { title: "Movement", dataIndex: "movement", width: 160, render: (m: string, r: Row) => <Space size={2}><Tag color={MOVEMENT[m]?.color}>{MOVEMENT[m]?.label ?? m}</Tag>{r.baseline && <Tag>baseline</Tag>}</Space> },
              { title: "Entity", render: (_, r: Row) => <Space direction="vertical" size={0}>{entityLink(r)}<Typography.Text type="secondary" className="mono">{r.cssf_code ?? r.cssf_id} · {r.entity_type}</Typography.Text></Space> },
              { title: "What", render: (_, r: Row) => r.licence ?? (r.attribute ? `${r.attribute}: ${short(r.old_value)} → ${short(r.new_value)}` : "—") },
            ]} />
        )}
      </Card>
    </Space>
  );
}
