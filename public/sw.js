/* Cove - root service worker. Only proxy traffic is intercepted. */
importScripts("/uv/uv.bundle.js?v=42");
importScripts("/uv/uv.config.js?v=52");
importScripts(__uv$config.sw);

const uv = new UVServiceWorker();

/* Diagnostics: the page asks the worker which config it actually loaded. */
self.addEventListener("message", async (event) => {
  if (event.data === "cove:skip") {
    self.skipWaiting();
    return;
  }
  if (event.data === "cove:claim") {
    /* The page loaded while this worker was still activating, so it was never
     * given a controller. Claim it now instead of making it wait or reload. */
    event.waitUntil(self.clients.claim());
    return;
  }
  if (event.data === "cove:force") {
    const port = event.ports && event.ports[0];
    const out = { type: "cove:force", before: self.serviceWorker.state };
    try {
      await self.skipWaiting();
      out.ok = true;
    } catch (error) {
      out.error = String(error);
    }
    out.after = self.serviceWorker.state;
    if (port) port.postMessage(out);
    return;
  }
  if (event.data !== "cove:config") return;
  const payload = {
    type: "cove:config",
    inject: Array.isArray(__uv$config.inject) ? __uv$config.inject.length : 0,
    config: __uv$config.config,
    cache: CACHE_NAME,
    state: self.serviceWorker ? self.serviceWorker.state : "?",
  };
  if (event.ports && event.ports[0]) event.ports[0].postMessage(payload);
  else if (event.source) event.source.postMessage(payload);
});

/*
 * Proxied responses can land in the browser's HTTP cache with the origin's
 * one-year max-age. This worker keeps a second copy in its own namespace so a
 * reload can be answered without crossing the tunnel, and so the namespace can
 * be dropped whole when the cache format changes.
 */
const CACHE_NAME = "cove-assets-v42";
const ASSET_TYPES = new Set([
  "style",
  "script",
  "worker",
  "sharedworker",
  "image",
  "font",
  "audio",
  "video",
  "track",
  "manifest",
]);
const MIN_MAX_AGE = 300; // seconds
const MAX_ENTRY = 16 * 1024 * 1024; // bytes

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys()) {
        if (name.startsWith("cove-") && name !== CACHE_NAME) {
          await caches.delete(name);
        }
      }
      await self.clients.claim();
    })(),
  );
});

function maxAgeOf(response) {
  const control = response.headers.get("cache-control") || "";
  if (/(?:^|,)\s*(?:no-store|no-cache|private)\b/i.test(control)) return 0;
  const match = control.match(/max-age=(\d+)/i);
  return match ? Number(match[1]) : 0;
}

async function lookup(request) {
  /* A Range request wants specific bytes. The cache holds one full body and
   * cannot answer it, and returning 200 where the player asked for 206 is
   * exactly what makes a media pipeline abort. Bypass the cache entirely. */
  if (request.headers.has("range")) return null;

  let hit = null;
  try {
    const cache = await caches.open(CACHE_NAME);
    hit = await cache.match(request);
  } catch {
    return null;
  }
  if (!hit) return null;

  const maxAge = Number(hit.headers.get("x-cove-max-age") || "0");
  const stored = Number(hit.headers.get("x-cove-stored") || "0");
  const age = (Date.now() - stored) / 1000;

  return { hit, fresh: maxAge > 0 && stored > 0 && age <= maxAge };
}

async function writeCache(request, response) {
  if (!ASSET_TYPES.has(request.destination)) return;
  if (request.headers.has("range")) return;
  if (response.status !== 200) return;
  /* A partial body must never stand in for the whole file. */
  if (response.headers.has("content-range")) return;

  const maxAge = maxAgeOf(response);
  if (maxAge < MIN_MAX_AGE) return;

  let blob;
  try {
    blob = await response.blob();
  } catch {
    return;
  }
  if (!blob.size || blob.size > MAX_ENTRY) return;

  const headers = new Headers(response.headers);
  headers.delete("content-encoding");
  headers.set("content-length", String(blob.size));
  headers.set("x-cove-max-age", String(maxAge));
  headers.set("x-cove-stored", String(Date.now()));

  try {
    const cache = await caches.open(CACHE_NAME);
    await cache.put(
      request,
      new Response(blob, {
        status: response.status,
        statusText: response.statusText,
        headers,
      }),
    );
  } catch {
    /* quota or a bad entry - keep serving from the network */
  }
}

/*
 * Header work happens on every proxied response, so the body is only rebuilt
 * when a header actually changes. Two jobs:
 *
 * 1. Drop content-encoding and content-length when the origin still claims the
 *    body is compressed. A stale content-length cuts the decoded body short and
 *    large stylesheets arrive as a truncated prefix.
 * 2. Drop the origin's embedding policy headers. youtube.com answers with
 *    COEP: require-corp, which then applies to our frame and blocks every
 *    subresource that has no CORP header. The isolation belongs to the origin,
 *    not to the proxy surface that is rendering it.
 */
const STRIP = [
  "cross-origin-embedder-policy",
  "cross-origin-embedder-policy-report-only",
  "cross-origin-opener-policy",
  "cross-origin-resource-policy",
  "content-security-policy",
  "content-security-policy-report-only",
];

function clean(response) {
  if (!response || response.body === null) return response;
  if (
    response.status === 204 ||
    response.status === 205 ||
    response.status === 206 ||
    response.status === 304
  ) {
    return response;
  }

  const headers = new Headers(response.headers);
  let changed = false;

  /*
   * content-encoding and content-length stay. The proxy hands back the origin's
   * bytes untouched, so the browser still has to decode them; deleting the
   * header made pre-compressed assets (Unity .unityweb, .br bundles) arrive as
   * raw gzip and fail to parse.
   */

  for (const name of STRIP) {
    if (headers.has(name)) {
      headers.delete(name);
      changed = true;
    }
  }

  if (!changed) return response;

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/* Revalidate a stale entry without holding up the paint. */
async function refresh(request) {
  try {
    const fresh = clean(await uv.fetch({ request }));
    if (fresh && fresh.status === 200 && fresh.body !== null) {
      await writeCache(request, fresh);
    }
  } catch {
    /* the stored copy keeps serving */
  }
}

/*
 * Range requests are how every media pipeline asks for bytes: the player
 * probes with bytes=0-1, then walks the file, then seeks. Proxying each of
 * those separately means a fresh tunnel round trip per chunk, which on a
 * tablet reads as a video that never starts. A full body is fetched once,
 * kept in the worker cache, and every later range is cut out of that body
 * locally.
 */
const RANGE_HEAD = /^bytes=(\d*)-(\d*)$/i;
const MEDIA_TYPES = new Set(["video", "audio"]);
const SLICE_MAX = 32 * 1024 * 1024;

function parseRange(header, size) {
  const match = RANGE_HEAD.exec(String(header || "").trim());
  if (!match) return null;
  let start = match[1] === "" ? null : Number(match[1]);
  let end = match[2] === "" ? null : Number(match[2]);
  if (start === null && end === null) return null;
  if (start === null) {
    const length = Math.min(end, size);
    start = size - length;
    end = size - 1;
  } else if (end === null || end >= size) {
    end = size - 1;
  }
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  if (start < 0 || start > end || start >= size) return null;
  return { start, end };
}

function sliceFrom(blob, headers, rangeHeader) {
  const range = parseRange(rangeHeader, blob.size);
  if (!range) return null;
  const part = blob.slice(range.start, range.end + 1);
  const out = new Headers(headers);
  out.set("content-range", `bytes ${range.start}-${range.end}/${blob.size}`);
  out.set("content-length", String(part.size));
  out.set("accept-ranges", "bytes");
  out.delete("content-encoding");
  out.delete("transfer-encoding");
  return new Response(part, { status: 206, statusText: "Partial Content", headers: out });
}

async function serveRange(request, done) {
  const rangeHeader = request.headers.get("range");
  const key = new Request(request.url, { method: "GET" });

  let cache = null;
  try {
    cache = await caches.open(CACHE_NAME);
    const hit = await cache.match(key);
    if (hit) {
      const blob = await hit.blob();
      const sliced = sliceFrom(blob, hit.headers, rangeHeader);
      if (sliced) {
        done();
        return sliced;
      }
    }
  } catch {
    /* fall through to the network */
  }

  /* Ask for the whole file, not the range, so the answer can be reused. */
  const headers = new Headers(request.headers);
  headers.delete("range");
  headers.delete("if-range");
  let full;
  try {
    full = clean(await uv.fetch({ request: new Request(request, { headers }) }));
  } catch {
    done();
    return null;
  }

  if (!full || full.status !== 200 || full.body === null) {
    done();
    return null;
  }

  const length = Number(full.headers.get("content-length") || "0");
  if (length > SLICE_MAX) {
    done();
    return null;
  }

  let blob;
  try {
    blob = await full.blob();
  } catch {
    done();
    return null;
  }
  if (!blob.size || blob.size > SLICE_MAX) {
    done();
    return null;
  }

  const stored = new Headers(full.headers);
  stored.delete("content-encoding");
  stored.set("content-length", String(blob.size));
  stored.set("accept-ranges", "bytes");

  if (blob.size <= MAX_ENTRY && maxAgeOf(full) >= MIN_MAX_AGE) {
    try {
      const copy = new Headers(stored);
      copy.set("x-cove-max-age", String(maxAgeOf(full)));
      copy.set("x-cove-stored", String(Date.now()));
      await cache.put(
        key,
        new Response(blob, { status: 200, statusText: "OK", headers: copy }),
      );
    } catch {
      /* quota - the slice below still answers this request */
    }
  }

  const sliced = sliceFrom(blob, stored, rangeHeader);
  done();
  return sliced;
}

/* The worker can be in control before the page has handed it a transport.
 * Ultraviolet then answers with its own 500 page and the tab is stuck on it.
 * A navigation in that state belongs back at the shell, which mounts the
 * transport and opens the tab properly. */
function handback(request) {
  if (request.destination === "iframe") {
    /* A frame cannot be redirected to the shell without loading the shell
     * inside itself. Ask again in a moment: the transport is mounted by then. */
    return new Response(
      "<!doctype html><meta charset=utf-8><title>Starting</title>" +
        "<script>setTimeout(function(){location.reload()},1500)<\/script>",
      {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      },
    );
  }
  let path = "/";
  try {
    const url = new URL(request.url);
    path = url.pathname + url.search;
  } catch {
    /* keep the root */
  }
  return new Response(null, {
    status: 302,
    headers: {
      location: "/?open=" + encodeURIComponent(path),
      "cache-control": "no-store",
    },
  });
}

async function transportMissing(response, request) {
  if (!response || response.status !== 500) return false;
  if (request.destination !== "document" && request.destination !== "iframe") return false;
  try {
    const text = await response.clone().text();
    return /invalid MessagePort|Error processing your request/i.test(text);
  } catch {
    return false;
  }
}

async function proxy(event, done) {
  const request = event.request;
  const get = request.method === "GET";
  const asset = get && ASSET_TYPES.has(request.destination);

  if (get && request.headers.has("range") && MEDIA_TYPES.has(request.destination)) {
    const sliced = await serveRange(request, done);
    if (sliced) return sliced;
  }

  if (asset) {
    const found = await lookup(request);
    if (found) {
      /* Stale-while-revalidate: paint from the worker cache on the same tick,
       * then swap the entry in the background. Repeat visits stop crossing the
       * tunnel for CSS, JS, fonts and icons. Every path must settle the
       * waitUntil or the worker stays pinned and the next version cannot
       * activate. */
      if (!found.fresh) done(refresh(request));
      else done();
      return found.hit;
    }
  }

  let response;
  try {
    /*
     * Never rebuild the request here. A rebuilt Request loses its destination
     * and mode, and Ultraviolet only rewrites HTML when the destination is
     * document or iframe. Rebuilding a navigation leaves the page unstyled.
     */
    response = clean(await uv.fetch({ request }));
  } catch (error) {
    done();
    if (request.destination === "document" || request.destination === "iframe") {
      if (/MessagePort|invalid client/i.test(String(error))) return handback(request);
    }
    throw error;
  }

  if (await transportMissing(response, request)) {
    done();
    return handback(request);
  }

  if (asset && response && response.status === 200 && response.body !== null) {
    done(writeCache(request, response.clone()));
  } else {
    done();
  }

  return response;
}

self.addEventListener("fetch", (event) => {
  if (!uv.route(event)) {
    return;
  }

  /* waitUntil has to be armed during dispatch, before the proxy awaits the
   * transport. Resolving this deferred with the cache write keeps the worker
   * alive until the entry lands. */
  let settle = () => {};
  const stored = new Promise((resolve) => {
    settle = resolve;
  });
  event.waitUntil(stored);

  event.respondWith(
    proxy(event, settle).catch((error) => {
      console.error("[cove] proxy error", error);
      return new Response("cove: " + String(error), {
        status: 502,
        headers: { "content-type": "text/plain" },
      });
    }),
  );
});
