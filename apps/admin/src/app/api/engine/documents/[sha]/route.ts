/**
 * FILE: apps/admin/src/app/api/engine/documents/[sha]/route.ts
 * PART: console (apps/admin)
 * WHAT IT DOES: Opens a stored LBR filing PDF. The PDFs live on the engine VM, not here: this route checks that
 *   you are logged in (with two-factor), signs a 10-minute link (DOCUMENT_LINK_SECRET, same value on the VM) and
 *   redirects your browser to the engine's GET /doc/<sha256>, which serves the file. `?download=1` saves it
 *   instead of showing it. The PDF never passes through Vercel (no size limit, no bandwidth here).
 * WHERE IT RUNS: on the server (Node.js) only. Env: ENGINE_PUBLIC_URL (e.g. https://<vm>/engine) and
 *   DOCUMENT_LINK_SECRET.
 */

import { NextResponse } from "next/server";
import { isDocumentSha, signDocumentLink } from "@fundhub/engine-db/core/document-link";
import { apiStaff, jsonError } from "@/lib/api";

type Ctx = { params: Promise<{ sha: string }> };

export async function GET(req: Request, ctx: Ctx) {
  const staff = await apiStaff();
  if (staff instanceof NextResponse) return staff;
  const { sha } = await ctx.params;
  if (!isDocumentSha(sha)) return jsonError("Not a document id", 400);
  const base = process.env.ENGINE_PUBLIC_URL?.trim().replace(/\/+$/, "");
  const secret = process.env.DOCUMENT_LINK_SECRET?.trim();
  if (!base || !secret) return jsonError("PDF viewing is not set up: set ENGINE_PUBLIC_URL and DOCUMENT_LINK_SECRET for the Console.", 503);
  const download = new URL(req.url).searchParams.get("download") ? "&download=1" : "";
  return NextResponse.redirect(`${base}/doc/${sha}?${signDocumentLink(sha, secret)}${download}`, 302);
}
