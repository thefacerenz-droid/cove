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

self.addEventListener("fetch", (event) => {
  if (!uv.route(event)) {
    return;
  }

  event.respondWith(
    uv.fetch(event).catch((error) => {
      console.error("[cove] proxy error", error);
      return new Response("cove: " + String(error), {
        status: 502,
        headers: { "content-type": "text/plain" },
      });
    }),
  );
});
