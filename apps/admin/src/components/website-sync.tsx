"use client";
/**
 * FILE: apps/admin/src/components/website-sync.tsx
 * PART: console (apps/admin)
 * WHAT IT DOES: The Website sync page: last refresh, "Preview" / "Refresh website DB" buttons, and the listings
 *   the bridge created (staged / published / archived) with publish / hide / archive actions.
 * WHERE IT RUNS: in the browser, rendered by app/(console)/engine/website-sync/page.tsx.
 */

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Alert, Button, Card, Col, Input, Popconfirm, Row, Segmented, Space, Statistic, Table, Tag, Typography } from "antd";
import { CloudSyncOutlined, EyeOutlined } from "@ant-design/icons";
import type { SyncFilters, websiteSyncPage } from "@/lib/website-sync";
import { refreshWebsite, setWebsiteListingStatus } from "@/lib/website-sync-actions";
import { useAction } from "./use-action";

type Data = Awaited<ReturnType<typeof websiteSyncPage>>;
const STATUS_COLOR: Record<string, string> = { staged: "gold", published: "green", archived: "default" };

export function WebsiteSyncView({ data, filters, siteUrl }: { data: Data; filters: SyncFilters; siteUrl: string }) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [selected, setSelected] = useState<number[]>([]);
  const go = (patch: Partial<SyncFilters>) => {
    const next = { ...filters, page: undefined, ...patch };
    const q = new URLSearchParams(Object.entries(next).filter(([, v]) => v !== undefined && v !== "") as [string, string][]);
    router.push(`/engine/website-sync${q.size ? `?${q}` : ""}`);
    setSelected([]);
  };
  const setStatus = (status: "published" | "staged" | "archived", target: number[] | "all-staged") =>
    run(async () => {
      const r = await setWebsiteListingStatus({ target, status });
      setSelected([]);
      return r;
    });
  const last = data.last;

  return (
    <Space direction="vertical" size={16} style={{ width: "100%" }}>
      <Card size="small" title="Website sync — service providers from the Intelligence DB to the website"
        extra={<Space>
          <Button icon={<EyeOutlined />} loading={pending} onClick={() => run(() => refreshWebsite(true))}>Preview</Button>
          <Popconfirm title="Refresh the website DB now?" description="New providers are added as staged (hidden); engine listings get the latest data." onConfirm={() => run(() => refreshWebsite(false))}>
            <Button type="primary" icon={<CloudSyncOutlined />} loading={pending}>Refresh website DB</Button>
          </Popconfirm>
        </Space>}>
        <Alert type="info" showIcon style={{ marginBottom: 12 }}
          message="Service providers that are not asset managers and not struck off (fund administrators, domiciliation, legal / audit / support firms, banks, financial institutions)."
          description="New ones arrive staged (hidden): publish them below. A refresh updates the engine fields of engine listings, never status, fees, ratings or verification, and never a listing the provider took over or FundHub verified. Fix wrong data in the engine (Companies page) — a refresh would overwrite edits made on the listing itself." />
        <Row gutter={16}>
          <Col xs={12} md={5}><Statistic title="Staged (hidden)" value={data.counts.staged ?? 0} /></Col>
          <Col xs={12} md={5}><Statistic title="Published" value={data.counts.published ?? 0} valueStyle={{ color: "#16a34a" }} /></Col>
          <Col xs={12} md={5}><Statistic title="Archived" value={data.counts.archived ?? 0} /></Col>
          <Col xs={24} md={9}>
            <Typography.Text type="secondary">Last refresh</Typography.Text>
            <div>{last ? <>{new Date(last.at).toLocaleString()} · {last.by.replace(/^staff:/, "")}</> : "never"}</div>
            {last && <Typography.Text type="secondary" style={{ fontSize: 12 }}>{last.stats.inScope} in scope · {last.stats.created} new · {last.stats.updated} updated · {last.stats.linkedToManual} linked · {last.stats.archived} archived</Typography.Text>}
          </Col>
        </Row>
      </Card>

      <Card size="small">
        <Space wrap style={{ marginBottom: 12, width: "100%", justifyContent: "space-between" }}>
          <Space wrap>
            <Segmented value={data.status} onChange={(status) => go({ status: String(status) })}
              options={[{ value: "staged", label: "Staged" }, { value: "published", label: "Published" }, { value: "archived", label: "Archived" }, { value: "all", label: "All" }]} />
            <Input.Search allowClear placeholder="Name or B-number" defaultValue={filters.q} style={{ width: 240 }} onSearch={(q) => go({ q })} />
          </Space>
          <Space wrap>
            <Button disabled={!selected.length} loading={pending} type="primary" onClick={() => setStatus("published", selected)}>Publish selected ({selected.length})</Button>
            <Button disabled={!selected.length} loading={pending} onClick={() => setStatus("staged", selected)}>Hide selected</Button>
            <Button disabled={!selected.length} loading={pending} danger onClick={() => setStatus("archived", selected)}>Archive selected</Button>
            <Popconfirm title={`Publish all ${data.counts.staged ?? 0} staged listings on the website?`} onConfirm={() => setStatus("published", "all-staged")}>
              <Button disabled={!data.counts.staged} loading={pending}>Publish all staged</Button>
            </Popconfirm>
          </Space>
        </Space>
        <Table size="small" rowKey="id" dataSource={data.rows}
          rowSelection={{ selectedRowKeys: selected, onChange: (keys) => setSelected(keys as number[]), preserveSelectedRowKeys: true }}
          pagination={{ current: data.page, pageSize: data.pageSize, total: data.total, showSizeChanger: false, onChange: (page) => go({ page: String(page) }) }}
          locale={{ emptyText: data.counts.staged || data.counts.published ? "Nothing here" : 'No listings yet — press "Refresh website DB".' }}
          columns={[
            { title: "Provider", render: (_, r) => <Space direction="vertical" size={0}>
                <Link href={`/engine/companies/${r.engineCompanyId}`}>{r.name}</Link>
                <Typography.Text type="secondary" className="mono">{r.rcsNumber ?? "no RCS no."}</Typography.Text>
              </Space> },
            { title: "Category", dataIndex: "category", width: 200, render: (c: string, r) => <Space direction="vertical" size={0}><span>{c.replace(/-/g, " ")}</span><Typography.Text type="secondary">{r.providerType}</Typography.Text></Space> },
            { title: "Licences", dataIndex: "licences", render: (ls: string[]) => <Space size={[2, 2]} wrap>{ls.slice(0, 3).map((l) => <Tag key={l}>{l.length > 50 ? `${l.slice(0, 50)}…` : l}</Tag>)}{ls.length > 3 && <Tag>+{ls.length - 3}</Tag>}</Space> },
            { title: "Mandates", dataIndex: "mandates", width: 90, align: "right" },
            { title: "RCS", dataIndex: "tags", width: 110, render: (t: string[]) => (t.includes("RCS verified") ? <Tag color="green">verified</Tag> : <Tag color="gold">not yet</Tag>) },
            { title: "Status", dataIndex: "status", width: 120, render: (s: string, r) => s === "published" ? <a href={`${siteUrl}/providers/${r.slug}`} target="_blank" rel="noopener noreferrer"><Tag color="green">published ↗</Tag></a> : <Tag color={STATUS_COLOR[s]}>{s}</Tag> },
          ]} />
      </Card>
    </Space>
  );
}
