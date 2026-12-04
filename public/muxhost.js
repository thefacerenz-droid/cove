/* Cove - transport host.
 *
 * The proxy's service worker asks an open window for a transport port every
 * time it handles a request. The landing tab answers that handshake itself.
 * A proxied document cannot: Ultraviolet deletes navigator.serviceWorker so
 * the page cannot see the worker at all. This file covers both cases:
 *
 *   landing page  -> nothing to do, app.js already answers
 *   proxied page  -> mount a hidden same-origin frame that answers for us,
 *                    and keep a proxied fetch ticking so the worker stays up
 */
(function () {
  "use strict";

  if (window.top !== window) return;

  var FRAME = "/?frame=1&v=24";
  var PING = "/service/hvtrs8%2F-ezaopne%2Ccmm-fcvkcmn%2Ciao";
  var BEAT_MS = 15000;

  var proxied = false;
  try {
    proxied = !("serviceWorker" in navigator);
  } catch (e) {
    proxied = true;
  }

  if (!proxied) {
    try {
      proxied = location.pathname.indexOf("/service/") === 0;
    } catch (e) {
      proxied = false;
    }
  }

  if (!proxied) return;

  var mounted = null;

  function alive(frame) {
    if (!frame || !frame.isConnected || frame.dataset.coveHub !== "1") return false;
    try {
      var loc = frame.contentWindow.location;
      return loc.pathname === "/" && loc.search.indexOf("frame=1") !== -1;
    } catch (e) {
      return false;
    }
  }

  function mount() {
    if (alive(mounted)) return mounted;

    try {
      if (mounted && mounted.parentNode) mounted.parentNode.removeChild(mounted);
    } catch (e) {
      /* already gone */
    }

    try {
      var frame = document.createElement("iframe");
      frame.dataset.coveHub = "1";
      frame.setAttribute("aria-hidden", "true");
      frame.setAttribute("tabindex", "-1");
      frame.style.cssText =
        "position:absolute!important;width:0!important;height:0!important;border:0!important;opacity:0!important;pointer-events:none!important";
      (document.body || document.documentElement).appendChild(frame);
      frame.contentWindow.location.replace(FRAME);
      mounted = frame;
      return frame;
    } catch (e) {
      mounted = null;
      return null;
    }
  }

  mount();

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mount, { once: true });
  }

  /* Remount if the frame is removed, navigated away, or never finished. */
  setInterval(mount, 5000);

  var busy = false;

  function beat() {
    if (busy) return;
    busy = true;

    var controller = new AbortController();
    var timer = setTimeout(function () {
      try {
        controller.abort();
      } catch (e) {
        /* aborted realm */
      }
    }, 8000);

    fetch(PING + "?t=" + Date.now(), { cache: "no-store", signal: controller.signal })
      .catch(function () {
        mount();
      })
      .then(function () {
        clearTimeout(timer);
        busy = false;
      });
  }

  beat();
  setInterval(beat, BEAT_MS);
})();
