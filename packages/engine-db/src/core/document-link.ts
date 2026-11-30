/**
 * FILE: packages/engine-db/src/core/document-link.ts
 * PART: shared package (packages/engine-db) — engine core
 * WHAT IT DOES: Short-lived signed links to a stored filing PDF. The PDFs live on the engine VM (blob store);
 *   the Console (Vercel) checks that you are logged in, signs a link with DOCUMENT_LINK_SECRET and sends your
 *   browser to the engine's GET /engine/doc/<sha256>?exp=…&sig=…, which serves the PDF only when the signature
 *   is valid and not expired. The PDF never passes through Vercel, and the Console never holds the capture
 *   token (it can only read documents, never write).
 * WHERE IT RUNS: Console (signs) and capture server (verifies). Node only.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

/** Kind: constant. How long a signed link works. */
export const DOCUMENT_LINK_TTL_S = 10 * 60;

const SHA_RE = /^[0-9a-f]{64}$/;
/** Kind: function. Is this a document key (lower-case hex sha256)? */
export const isDocumentSha = (s: string) => SHA_RE.test(s);

const sign = (sha: string, exp: number, secret: string) => createHmac("sha256", secret).update(`doc:${sha}:${exp}`).digest("base64url");

/** Kind: function. Query string (`exp=…&sig=…`) for a link to the document, valid DOCUMENT_LINK_TTL_S seconds. */
export function signDocumentLink(sha: string, secret: string, now = Date.now()): string {
  const exp = Math.floor(now / 1000) + DOCUMENT_LINK_TTL_S;
  return `exp=${exp}&sig=${sign(sha, exp, secret)}`;
}

/** Kind: function. Does the link's exp / sig allow this document now? */
export function verifyDocumentLink(sha: string, exp: string | null, sig: string | null, secret: string, now = Date.now()): boolean {
  if (!secret || !isDocumentSha(sha) || !exp || !sig || !/^\d+$/.test(exp)) return false;
  if (Number(exp) * 1000 < now) return false;
  const a = Buffer.from(sig);
  const b = Buffer.from(sign(sha, Number(exp), secret));
  return a.length === b.length && timingSafeEqual(a, b);
}
