// Cove — web proxy server. Node 20+, ESM.
import { createServer } from "node:http";
import { readFileSync, statSync } from "node:fs";
import { brotliCompressSync, gzipSync, constants as zlibConstants } from "node:zlib";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import compression from "compression";
import { WebSocketServer } from "ws";
import { server as wisp } from "@mercuryworkshop/wisp-js/server";
import { uvPath } from "@titaniumnetwork-dev/ultraviolet";
import { epoxyPath } from "@mercuryworkshop/epoxy-transport";
import { baremuxPath } from "@mercuryworkshop/bare-mux/node";

/*
 * wisp-js builds its WebSocketServer with compression off. Turning it on for
 * the shared prototype lets the mux negotiate permessage-deflate, so proxied
 * HTML, CSS and JS cross the tunnel compressed instead of raw.
 */
const upgrade = WebSocketServer.prototype.handleUpgrade;
WebSocketServer.prototype.handleUpgrade = function handleUpgradeCompressed(
  req,
  socket,
  head,
  done,
) {
  if (!this.options.perMessageDeflate) {
    this.options.perMessageDeflate = {
      threshold: 1024,
      zlibDeflateOptions: { level: 4, memLevel: 7 },
      zlibInflateOptions: { chunkSize: 16 * 1024 },
    };
  }
  return upgrade.call(this, req, socket, head, done);
};

const here = dirname(fileURLToPath(import.meta.url));
const publicDir = join(here, "public");
const port = Number.parseInt(process.env.PORT ?? "8787", 10);
const host = process.env.HOST ?? "0.0.0.0";

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", true);

app.use(compression({ threshold: 512, level: 6 }));

app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  next();
});

app.get("/healthz", (_req, res) => {
  res.type("text/plain").send("ok");
});

const immutable = "public, max-age=31536000, immutable";

/*
 * The transport bundle is 1.7 MB and the UV bundles are another 450 KB. They
 * are versioned and immutable, so they are compressed once at boot instead of
 * on every cold visit. Brotli quality 11 on a fixed buffer costs a second of
 * background CPU and saves most of the wire time.
 */
const heavy = new Map();

function heavyFile(url, filePath, type) {
  heavy.set(url, { filePath, type, br: null, gzip: null, raw: null });
}

function compressEntry(entry, quality = 11) {
  try {
    const raw = readFileSync(entry.filePath);
    entry.raw = raw;
    entry.mtimeMs = statSync(entry.filePath).mtimeMs;
    entry.br = brotliCompressSync(raw, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: quality,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.length,
      },
    });
    entry.gzip = gzipSync(raw, { level: 9 });
  } catch {
    entry.raw = null;
  }
}

function registerHeavy() {
  const js = "text/javascript; charset=utf-8";
  heavyFile("/epoxy/index.mjs", join(epoxyPath, "index.mjs"), js);
  heavyFile("/baremux/index.js", join(baremuxPath, "index.js"), js);
  heavyFile("/baremux/worker.js", join(baremuxPath, "worker.js"), js);
  heavyFile("/uv/uv.bundle.js", join(publicDir, "uv", "uv.bundle.js"), js);
  heavyFile("/uv/uv.client.js", join(publicDir, "uv", "uv.client.js"), js);
  heavyFile("/uv/uv.config.js", join(publicDir, "uv", "uv.config.js"), js);
  heavyFile("/uv/uv.handler.js", join(uvPath, "uv.handler.js"), js);
  heavyFile("/uv/uv.sw.js", join(publicDir, "uv", "uv.sw.js"), js);
  heavyFile("/app.js", join(publicDir, "app.js"), js);
  heavyFile("/muxhost.js", join(publicDir, "muxhost.js"), js);
  heavyFile("/style.css", join(publicDir, "style.css"), "text/css; charset=utf-8");

  setImmediate(() => {
    for (const [url, entry] of heavy) {
      compressEntry(entry);
      if (!entry.raw) heavy.delete(url);
    }
    const saved = [...heavy.values()].reduce(
      (sum, entry) => sum + (entry.raw ? entry.raw.length : 0),
      0,
    );
    console.log(`[cove] precompressed ${heavy.size} files (${Math.round(saved / 1024)} KB raw)`);
  });
}

registerHeavy();

app.use((req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD") return next();

  const entry = heavy.get(req.path);
  if (!entry || !entry.raw) return next();

  /* A file changed after boot (an edit, a pull). Serve it from the static
   * handler and rebuild the compressed copy in the background. */
  try {
    if (statSync(entry.filePath).mtimeMs !== entry.mtimeMs) {
      entry.raw = null;
      setImmediate(() => compressEntry(entry, 6));
      return next();
    }
  } catch {
    return next();
  }

  const accept = String(req.headers["accept-encoding"] || "");
  const br = /\bbr\b/.test(accept);
  const gzip = !br && /\bgzip\b/.test(accept);
  const body = br ? entry.br : gzip ? entry.gzip : entry.raw;

  res.setHeader("Content-Type", entry.type);
  res.setHeader("Cache-Control", immutable);
  res.setHeader("Vary", "Accept-Encoding");
  res.setHeader("Content-Length", String(body.length));
  if (br) res.setHeader("Content-Encoding", "br");
  else if (gzip) res.setHeader("Content-Encoding", "gzip");
  res.end(req.method === "HEAD" ? undefined : body);
});

// App shell first, so our /uv/uv.config.js wins over the vendor copy.
app.use(
  express.static(publicDir, {
    etag: true,
    maxAge: 0,
    setHeaders(res, filePath) {
      // The worker must revalidate so a stale copy can never pin old code.
      if (filePath.endsWith("sw.js")) {
        res.setHeader("Cache-Control", "no-cache");
        return;
      }
      // Versioned files never change under the same URL.
      if (res.req.query.v) res.setHeader("Cache-Control", immutable);
    },
  }),
);
app.use("/uv/", express.static(uvPath, { maxAge: "1y", immutable: true }));
app.use("/epoxy/", express.static(epoxyPath, { maxAge: "1y", immutable: true }));
app.use("/baremux/", express.static(baremuxPath, { maxAge: "1y", immutable: true }));

/*
 * A /cove/ request only reaches this process when no service worker handled
 * it: a fresh install, a worker that is still activating, or a frame opened
 * before the worker took control. Answering 404 there turns a timing window
 * into a dead page, and the tab keeps showing it. Hand back a page that waits
 * for control and reloads itself instead.
 */
const BOOTSTRAP = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Starting</title>
<style>
 html,body{height:100%;margin:0;background:#0b0b0c;color:#e8e6e3;
   font:14px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
 body{display:grid;place-items:center;text-align:center}
 .n{color:#ff5c39;font-size:11px;letter-spacing:.14em;text-transform:uppercase}
 p{color:#8b8880;margin:8px 0 0;font-size:12px}
</style></head><body><div>
<div class="n">starting</div>
<p id="s">waking the worker</p>
</div>
<script>
(function(){
  var s = document.getElementById("s");
  var retried = /(?:[?&])retry=1(?:&|$)/.test(location.search);
  var tries = 0;

  function reloadOnce(){
    if (retried) { s.textContent = "worker is not routing this page"; return; }
    var u = location.href.replace(/([?&])retry=1(&|$)/, "$1");
    location.replace(u + (u.indexOf("?") < 0 ? "?" : "&") + "retry=1");
  }

  function wait(){
    if (navigator.serviceWorker.controller) return reloadOnce();
    if (++tries > 60) { s.textContent = "worker did not start"; return; }
    setTimeout(wait, 250);
  }

  navigator.serviceWorker.register("/sw.js", { scope: "/", updateViaCache: "none" })
    .then(function(){ return navigator.serviceWorker.ready; })
    .then(wait, function(e){ s.textContent = "worker failed: " + e; });
})();
<\/script></body></html>`;

app.get(/^\/cove\//, (_req, res) => {
  res
    .status(200)
    .setHeader("Cache-Control", "no-store")
    .type("html")
    .send(BOOTSTRAP);
});

app.use((_req, res) => {
  res.status(404).sendFile(join(publicDir, "404.html"));
});

app.use((error, _req, res, next) => {
  console.error("[cove]", error);
  if (res.headersSent) return next(error);
  res.status(500).type("text/plain").send("internal error");
});

const server = createServer(app);

server.on("upgrade", (req, socket, head) => {
  let pathname = "/";
  try {
    pathname = new URL(req.url ?? "/", "http://localhost").pathname;
  } catch {
    socket.destroy();
    return;
  }

  if (pathname === "/wisp/" || pathname.startsWith("/wisp/")) {
    wisp.routeRequest(req, socket, head);
    return;
  }

  socket.destroy();
});

server.on("error", (error) => {
  if (error.code === "EADDRINUSE") {
    console.error(`[cove] port ${port} is already in use`);
    process.exit(1);
  }
  console.error("[cove] server error", error);
});

server.listen(port, host, () => {
  console.log(`[cove] listening on http://localhost:${port}`);
});

let closing = false;

function shutdown(signal) {
  if (closing) return;
  closing = true;
  console.log(`[cove] ${signal} received, closing`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 8000).unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
