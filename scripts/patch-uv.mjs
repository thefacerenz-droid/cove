/*
 * Rebuilds public/uv/uv.bundle.js from the vendored Ultraviolet build with the
 * two Cove patches applied:
 *
 *   1. CSS url() rewriting is paren safe. Upstream's /url\(['"]?(.+?)['"]?\)/
 *      eats the closing paren of an empty url() inside a var() fallback and the
 *      rest of the stylesheet is swallowed by the parser.
 *   2. The cookie IndexedDB connection is memoized. Upstream opens a fresh
 *      connection per proxied request; a heavy page pays that cost per asset.
 *
 * Run: node scripts/patch-uv.mjs
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const source = join(
  root,
  "node_modules/@titaniumnetwork-dev/ultraviolet/dist/uv.bundle.js",
);
const target = join(root, "public/uv/uv.bundle.js");

const PATCHES = [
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

let text = readFileSync(source, "utf8");
const before = text.length;

for (const patch of PATCHES) {
  if (!text.includes(patch.from)) {
    throw new Error(`patch missing: ${patch.name}`);
  }
  text = text.replace(patch.from, patch.to);
  console.log("applied", patch.name);
}

text =
  "/* cove: ultraviolet 3.2.10, patched by scripts/patch-uv.mjs (paren-safe css url(), memoized cookie db). */\n" +
  text;

mkdirSync(dirname(target), { recursive: true });
writeFileSync(target, text, "utf8");
console.log(`wrote ${target} (${before} -> ${text.length} bytes)`);
