/*
 * Rebuilds the three vendored Ultraviolet files in public/uv from the
 * installed package with the Cove patches applied:
 *
 *   uv.bundle.js
 *     1. CSS url() rewriting is paren safe. Upstream's /url\(['"]?(.+?)['"]?\)/
 *        eats the closing paren of an empty url() inside a var() fallback and
 *        the rest of the stylesheet is swallowed by the parser.
 *     2. The cookie IndexedDB connection is memoized. Upstream opens a fresh
 *        connection per proxied request; a heavy page pays that cost per asset.
 *
 *   uv.sw.js
 *     3. Worker scripts get the proxy client through importScripts. If that
 *        import throws, the worker dies before its own body runs. Unity's wasm
 *        worker is one of these. A try/catch keeps the worker alive.
 *
 *   uv.client.js
 *     4. The transport host (muxhost) rides in the same file so a proxied
 *        document mounts the port bridge. A worker imports this file too and
 *        has no window, so the host returns early instead of throwing.
 *
 * Run: node scripts/patch-uv.mjs
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "node_modules/@titaniumnetwork-dev/ultraviolet/dist");
const out = join(root, "public/uv");

const BUNDLE_PATCHES = [
  {
    name: "css url()",
    from: "let u=/url\\(['\"]?(.+?)['\"]?\\)/gm",
    to: "let u=/url\\(\\s*(['\"]?)([^)]*?)\\1\\s*\\)/gm",
  },
  {
    name: "css url() callback",
    from: 't=t.replace(u,(i,f)=>{let d=n==="rewrite"?this.ctx.rewriteUrl(f):this.ctx.sourceUrl(f);return i.replace(f,d)})',
    to: 't=t.replace(u,(i,q,f)=>{if(!f)return i;let d=n==="rewrite"?this.ctx.rewriteUrl(f):this.ctx.sourceUrl(f);return"url("+q+d+q+")"})',
  },
  {
    name: "cookie db memo",
    from: 'async function Xa(e){let t=await e("__op",1,{upgrade(r){r.createObjectStore("cookies",{keyPath:"id"}).createIndex("path","path")}});return t.transaction(["cookies"],"readwrite").store.index("path"),t}',
    to: 'var __coveDb=null;async function Xa(e){if(__coveDb){try{__coveDb.transaction(["cookies"],"readonly");return __coveDb}catch{__coveDb=null}}let t=await e("__op",1,{upgrade(r){r.createObjectStore("cookies",{keyPath:"id"}).createIndex("path","path")}});return __coveDb=t,t.transaction(["cookies"],"readwrite").store.index("path"),t}',
  },
];

const SW_PATCHES = [
  {
    name: "worker client import",
    from: "importScripts(${i});",
    to: 'try{importScripts(${i});}catch(__coveWorkerClient){console.error("[cove] worker client:",__coveWorkerClient&&__coveWorkerClient.message);}',
  },
  {
    /* Player configs ship as escaped JSON inside an inline script:
     * "https:\/\/cdn.example\/file.m3u8". The JS rewriter only recognises a
     * literal https:// so those media URLs stayed absolute and the player
     * fetched them cross-origin, where CORS killed it. Decode the two scheme
     * prefixes before the rewriter runs; every other escape is left alone. */
    name: "escaped urls in documents",
    from: "let i=await c.text();",
    to: 'let i=(await c.text()).split("https:\\\\/\\\\/").join("https://").split("http:\\\\/\\\\/").join("http://");',
  },
];

/* The transport host is appended to the proxy client. The guard goes in front
 * of its IIFE body so the same bytes can be imported by a worker. */
const HOST_GUARD = `(function () {
  "use strict";

  /* A worker imports this file too, and a worker has no window. The proxy
   * client above is worker-safe; this transport host is not, so it steps
   * aside instead of throwing and killing the worker. */
  if (typeof window === "undefined") return;
`;

function read(name) {
  return readFileSync(join(dist, name), "utf8");
}

function apply(text, patches, label) {
  for (const patch of patches) {
    if (!text.includes(patch.from)) {
      throw new Error(`${label}: patch missing: ${patch.name}`);
    }
    text = text.replace(patch.from, patch.to);
    console.log(`  applied ${patch.name}`);
  }
  return text;
}

mkdirSync(out, { recursive: true });

/* uv.bundle.js */
{
  let text = read("uv.bundle.js");
  const before = text.length;
  console.log("uv.bundle.js");
  text = apply(text, BUNDLE_PATCHES, "uv.bundle.js");
  text =
    "/* cove: ultraviolet 3.2.10, patched by scripts/patch-uv.mjs (paren-safe css url(), memoized cookie db). */\n" +
    text;
  writeFileSync(join(out, "uv.bundle.js"), text, "utf8");
  console.log(`  ${before} -> ${text.length} bytes`);
}

/* uv.sw.js */
{
  let text = read("uv.sw.js");
  const before = text.length;
  console.log("uv.sw.js");
  text = apply(text, SW_PATCHES, "uv.sw.js");
  writeFileSync(join(out, "uv.sw.js"), text, "utf8");
  console.log(`  ${before} -> ${text.length} bytes`);
}

/* uv.client.js */
{
  const vendor = read("uv.client.js");
  const host = readFileSync(join(root, "public/muxhost.js"), "utf8");

  const open = host.indexOf("(function () {");
  if (open < 0) throw new Error("uv.client.js: transport host IIFE not found");

  /* Swap the plain IIFE head for the guarded one. The guard is idempotent:
   * a host file that already carries it is left alone. */
  let body = host;
  if (!body.includes('if (typeof window === "undefined") return;')) {
    const plain = `(function () {
  "use strict";
`;
    const at = body.indexOf(plain);
    if (at < 0) throw new Error("uv.client.js: unexpected host head");
    body = body.slice(0, at) + HOST_GUARD + body.slice(at + plain.length);
  }

  const text = `${vendor}\n${body}`;
  writeFileSync(join(out, "uv.client.js"), text, "utf8");
  console.log(`uv.client.js  ${vendor.length} + ${body.length} = ${text.length} bytes`);
}
