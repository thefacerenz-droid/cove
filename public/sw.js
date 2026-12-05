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
const CACHE_NAME = "cove-assets-v43";
const ASSET_TYPES = new Set([
  "style",
  "script",
  "worker",
  "sharedworker",
  "image",
  "font",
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
    return /invalid MessagePort|invalid client/i.test(text);
  } catch {
    return false;
  }
}

async function proxy(event, done) {
  const request = event.request;
  const get = request.method === "GET";
  const asset = get && !request.headers.has("range") && ASSET_TYPES.has(request.destination);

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
      settle();
      console.error("[cove] proxy error", error);
      return new Response("cove: " + String(error), {
        status: 502,
        headers: { "content-type": "text/plain" },
      });
    }),
  );
});
