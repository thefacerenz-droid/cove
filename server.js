// Cove — web proxy server. Node 20+, ESM.
import { createServer } from "node:http";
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

// Static responses stream immediately. Versioned links can skip revalidation.
const staticOptions = {
  etag: true,
  maxAge: 0,
  setHeaders(res, filePath) {
    if (res.req.query.v && !filePath.endsWith("sw.js")) {
      res.setHeader("Cache-Control", immutable);
    } else {
      res.setHeader("Cache-Control", "no-cache");
    }
  },
};

app.use(express.static(publicDir, staticOptions));
app.use("/uv/", express.static(uvPath, staticOptions));
app.use("/epoxy/", express.static(epoxyPath, staticOptions));
app.use("/baremux/", express.static(baremuxPath, staticOptions));

/*
 * A /cove/ request only reaches this process when no service worker handled
 * it: a fresh install, a worker still activating, or a frame opened in the
 * gap while an update swaps workers. Booting a second worker from inside that
 * page races the shell's own install and can loop. Hand the requested path to
 * the shell instead; it opens the tab once the worker is actually live.
 */
app.get(/^\/cove\//, (req, res) => {
  res
    .status(302)
    .setHeader("Cache-Control", "no-store")
    .location("/?open=" + encodeURIComponent(req.originalUrl))
    .end();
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
