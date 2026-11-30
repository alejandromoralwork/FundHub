/**
 * FILE: apps/admin/src/app/api/engine/cssf/export/route.ts
 * PART: console (apps/admin)
 * WHAT IT DOES: CSV export of the CSSF register page (same filters as the page): the register (tab=register)
 *   or the movements (tab=movements). Up to 100 000 rows. Staff with two-factor only.
 * WHERE IT RUNS: on the server (Node.js).
 */

import { NextResponse } from "next/server";
import { apiStaff } from "@/lib/api";
import { cssfExport, type CssfFilters } from "@/lib/engine-data";

const cell = (v: unknown) => {
  const s = v == null ? "" : Array.isArray(v) ? v.join("; ") : typeof v === "object" ? JSON.stringify(v) : String(v);
  return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export async function GET(req: Request) {
  const staff = await apiStaff();
  if (staff instanceof NextResponse) return staff;
  const f = Object.fromEntries(new URL(req.url).searchParams) as CssfFilters;
  const rows = await cssfExport(f);
  const cols = rows.length ? Object.keys(rows[0]) : ["empty"];
  const csv = [cols.join(","), ...rows.map((r) => cols.map((c) => cell(r[c])).join(","))].join("\n");
  const name = `cssf-${f.tab === "movements" ? "movements" : "register"}-${new Date().toISOString().slice(0, 10)}.csv`;
  return new NextResponse("﻿" + csv, { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${name}"` } });
}
