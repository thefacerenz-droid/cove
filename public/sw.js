/* Cove - root service worker. Only /service/ traffic is intercepted. */
importScripts("/uv/uv.bundle.js?v=24");
importScripts("/uv/uv.config.js?v=24");
importScripts(__uv$config.sw);

const uv = new UVServiceWorker();

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

/*
 * The transport hands back a body that fetch already decoded, but the origin's
 * headers still describe the compressed bytes. A stale content-length makes
 * the browser cut the decoded body at the compressed size - large stylesheets
 * arrive as a truncated prefix and the page renders unstyled. Drop both
 * headers and pass the stream through untouched.
 */
async function proxy(event) {
  /* Proxied responses were cached under the proxy origin with the origin's
   * one-year max-age. Earlier builds cached truncated bodies, so force the
   * transport to go back to the network instead of reusing them. */
  let request = event.request;
  if (request.method === "GET" || request.method === "HEAD") {
    try {
      request = new Request(request, { cache: "no-store" });
    } catch {
      /* navigation requests cannot be rebuilt - keep the original */
    }
  }

  const response = await uv.fetch({ request });

  if (
    !response ||
    response.body === null ||
    response.status === 204 ||
    response.status === 205 ||
    response.status === 206 ||
    response.status === 304
  ) {
    return response;
  }

  const headers = new Headers(response.headers);

  /* Nothing was compressed on the wire - leave the response alone. */
  if (!headers.has("content-encoding")) {
    return response;
  }

  headers.delete("content-encoding");
  headers.delete("content-length");

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

self.addEventListener("fetch", (event) => {
  if (!uv.route(event)) {
    return;
  }

  event.respondWith(
    proxy(event).catch((error) => {
      console.error("[cove] proxy error", error);
      return new Response("cove: " + String(error), {
        status: 502,
        headers: { "content-type": "text/plain" },
      });
    }),
  );
});
