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
const host = process.env.HOST ?? "::";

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

/*
 * The page a /cove/ miss gets when it is not a top-level document. It asks
 * again shortly; by then the worker owns the client and the same navigation
 * is served by Ultraviolet. With a path it also upgrades itself to the shell
 * handoff when it turns out nobody framed it.
 */
function retryPage(path) {
  const open = path ? JSON.stringify(path) : "null";
  return (
    "<!doctype html><meta charset=utf-8><title>Starting</title>" +
    "<style>html,body{height:100%;margin:0;background:#0b0b0c;color:#61616a;" +
    "font:11px/1.4 ui-monospace,Menlo,monospace;letter-spacing:.08em;text-transform:uppercase}" +
    "body{display:flex;align-items:center;justify-content:center;text-align:center;padding:20px}" +
    "a{color:#ff5c39;text-decoration:none}</style>" +
    "<div id=o>starting</div><script>" +
    "var p=" + open + ";" +
    "if(p&&window.top===window.self){location.replace('/?open='+encodeURIComponent(p))}" +
    "else{var n=0;try{n=Number(sessionStorage.getItem('cove:retry')||'0')}catch(e){}" +
    "if(n>12){document.getElementById('o').innerHTML='the worker did not start<br><br>" +
    "<a href=\"\" onclick=\"location.reload();return false\">reload</a>'}" +
    "else{try{sessionStorage.setItem('cove:retry',String(n+1))}catch(e){}" +
    "setTimeout(function(){location.reload()},1200)}}" +
    "<\/script>"
  );
}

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
 * it: a fresh install, a worker still activating, or a frame opened in the
 * gap while an update swaps workers. Booting a second worker from inside that
 * page races the shell's own install and can loop. Hand the requested path to
 * the shell instead; it opens the tab once the worker is actually live.
 *
 * The exception is a frame. Redirecting a frame to the shell loads the shell
 * inside itself, and the shell then proxies its own root, which loads another
 * shell: the tab strip fills with the tunnel host and the page never settles.
 * A framed miss gets a page that reloads itself until the worker owns it.
 */
app.get(/^\/cove\//, (req, res) => {
  const path = req.originalUrl;
  const dest = String(req.get("sec-fetch-dest") || "").toLowerCase();
  const framed = dest === "iframe" || dest === "frame" || dest === "embed" || dest === "object";

  res.setHeader("Cache-Control", "no-store");

  if (framed) {
    res.status(200).type("html").send(retryPage());
    return;
  }

  if (dest === "document") {
    res.status(302).location("/?open=" + encodeURIComponent(path)).end();
    return;
  }

  /* No Sec-Fetch-Dest (older Safari). Decide in the document itself: a
   * top-level view becomes the shell handoff, a frame retries in place. */
  res.status(200).type("html").send(retryPage(path));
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
  /* A host without IPv6 falls back to IPv4 rather than refusing to boot. */
  if ((error.code === "EAFNOSUPPORT" || error.code === "EADDRNOTAVAIL") && host === "::") {
    server.listen(port, "0.0.0.0", () => {
      console.log(`[cove] listening on http://localhost:${port} (ipv4)`);
    });
    return;
  }
  console.error("[cove] server error", error);
});

/*
 * Bind dual-stack on purpose. cloudflared dials "localhost", which resolves to
 * ::1 first on this machine, and an IPv4-only socket answers that with a
 * refused connection. Every request that lost that race came back from the
 * edge as 502 bad gateway.
 */
server.listen(port, host, () => {
  console.log(`[cove] listening on http://localhost:${port} (${host})`);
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
