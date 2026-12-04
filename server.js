// Cove — web proxy server. Node 20+, ESM.
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { server as wisp } from "@mercuryworkshop/wisp-js/server";
import { uvPath } from "@titaniumnetwork-dev/ultraviolet";
import { epoxyPath } from "@mercuryworkshop/epoxy-transport";
import { baremuxPath } from "@mercuryworkshop/bare-mux/node";

const here = dirname(fileURLToPath(import.meta.url));
const publicDir = join(here, "public");
const port = Number.parseInt(process.env.PORT ?? "8787", 10);
const host = process.env.HOST ?? "0.0.0.0";

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", true);

app.use((_req, res, next) => {
  // The proxy client wants a cross-origin isolated page.
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  next();
});

app.get("/healthz", (_req, res) => {
  res.type("text/plain").send("ok");
});

// App shell first, so our /uv/uv.config.js wins over the vendor copy.
app.use(express.static(publicDir, { etag: true, maxAge: 0 }));
app.use("/uv/", express.static(uvPath, { maxAge: "1h" }));
app.use("/epoxy/", express.static(epoxyPath, { maxAge: "1h" }));
app.use("/baremux/", express.static(baremuxPath, { maxAge: "1h" }));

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
