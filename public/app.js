"use strict";

/*
 * The shell is a top-level document. If this copy is running inside a frame,
 * something proxied our own root: booting here would build tabs inside a tab,
 * register a second worker and proxy the shell again. Stop before any of that.
 */
if (window.top !== window.self) {
  document.documentElement.innerHTML =
    '<body style="margin:0;height:100%;display:flex;align-items:center;justify-content:center;' +
    "background:#0b0b0c;color:#61616a;font:11px/1.4 ui-monospace,Menlo,monospace;" +
    'letter-spacing:.08em;text-transform:uppercase">starting</body>';
  throw new Error("shell inside a frame");
}

const SW_PATH = "/sw.js";
const TRANSPORT = "/epoxy/index.mjs?v=31";
const WISP_PATH = "/wisp/";
const SESSION_KEY = "cove:tabs";
const PREFIX = __uv$config.prefix;
const MAX_RESTORE = 6;
const MAX_TABS = 12;

const els = {
  tabstrip: document.getElementById("tabstrip"),
  newTab: document.getElementById("new-tab"),
  frames: document.getElementById("frames"),
  newtab: document.getElementById("newtab"),
  boot: document.getElementById("boot"),
  bootText: document.getElementById("boot-text"),
  bootRetry: document.getElementById("boot-retry"),
  newtabForm: document.getElementById("newtab-form"),
  newtabInput: document.getElementById("newtab-input"),
  form: document.getElementById("open-form"),
  input: document.getElementById("url-input"),
  notice: document.getElementById("notice"),
  status: document.getElementById("status"),
  statusText: document.getElementById("status-text"),
  cloak: document.getElementById("cloak-toggle"),
  favicon: document.getElementById("favicon"),
  back: document.getElementById("nav-back"),
  forward: document.getElementById("nav-forward"),
  reload: document.getElementById("nav-reload"),
  home: document.getElementById("nav-home"),
};

/*
 * A SharedWorker instance is keyed by its URL. If one ever starts badly (a
 * failed module import leaves a dead instance bound to that URL for the life
 * of the tab) every later handshake fails until the URL changes. The version
 * is part of the key, so a bad instance is abandoned instead of inherited.
 */
const WORKER = "/baremux/worker.js?v=35";

function makeConnection(bust = "") {
  try {
    return new BareMux.BareMuxConnection(WORKER + bust);
  } catch {
    return null;
  }
}

let connection = makeConnection();

let booting = null;
let ready = false;
let bootPhase = "worker";
const bootStart = performance.now();

function phase(name) {
  bootPhase = name;
  if (els.bootText && els.boot && !els.boot.hidden) {
    els.bootText.textContent = name;
  }
}

function markBoot(phase) {
  window.__cove = window.__cove || {};
  window.__cove[phase] = Math.round(performance.now() - bootStart);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/* Nothing in the boot path may hang. A promise that never settles is the one
 * failure a user cannot see or recover from. */
function withTimeout(promise, ms, message) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms)),
  ]);
}

/* Resolves true once the worker controls this page, or false on timeout. */
function whenControlled(ms) {
  if (navigator.serviceWorker.controller) return Promise.resolve(true);
  return new Promise((resolve) => {
    const finish = (value) => {
      clearTimeout(timer);
      navigator.serviceWorker.removeEventListener("controllerchange", onChange);
      resolve(value);
    };
    const onChange = () => finish(true);
    const timer = setTimeout(() => finish(!!navigator.serviceWorker.controller), ms);
    navigator.serviceWorker.addEventListener("controllerchange", onChange);
  });
}

/* ------------------------------------------------------------------ */
/* connection                                                          */
/* ------------------------------------------------------------------ */

function wispUrl() {
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  return `${scheme}://${location.host}${WISP_PATH}`;
}

function setStatus(state, label) {
  els.status.dataset.state = state;
  els.statusText.textContent = label;
}

let toastTimer = 0;

function say(message, kind = "") {
  clearTimeout(toastTimer);
  els.notice.textContent = message;
  els.notice.className = "toast" + (message ? " is-visible" : "") + (kind ? ` is-${kind}` : "");
  if (message) {
    toastTimer = setTimeout(() => els.notice.classList.remove("is-visible"), 6000);
  }
}

async function boot() {
  if (!("serviceWorker" in navigator)) {
    setStatus("offline", "unsupported");
    throw new Error("This browser blocks service workers, so the tunnel cannot run.");
  }

  if (!connection) {
    setStatus("offline", "update browser");
    throw new Error("This browser is missing SharedWorker. Update iOS or use a newer browser.");
  }

  if (!window.isSecureContext) {
    setStatus("offline", "needs https");
    throw new Error("The tunnel needs HTTPS (or localhost) to register its worker.");
  }

  setStatus("connecting", "connecting");

  /* Pull the transport module while the worker installs. It is 1.7 MB and it
   * has to be in the HTTP cache before the port handshake, but it must not be
   * mounted yet: setTransport asks the service worker for a port, and an
   * uncontrolled page has nobody to answer that request. It hangs forever. */
  fetch(TRANSPORT, { cache: "force-cache" }).catch(() => {});

  const registration = await withTimeout(
    navigator.serviceWorker.register(SW_PATH, {
      scope: "/",
      /* The worker is the one file that must never come from the HTTP cache.
       * "all" let a stale copy pin the old config for the life of the browser. */
      updateViaCache: "none",
    }),
    12000,
    "The worker did not start. Reload the page.",
  );

  /* Older builds registered /sw.js?v=N as its own registration, so a version
   * bump used to leave the old worker in control. One stable URL now, and the
   * leftovers get dropped. */
  for (const stale of await navigator.serviceWorker.getRegistrations()) {
    if (stale.scope === registration.scope && stale.scriptURL !== registration.scriptURL) {
      await stale.unregister().catch(() => {});
    }
  }

  /* A worker that installs while this page is open sits in "waiting" until
   * every tab closes. Ask it to take over now; the next proxied document is
   * then served by the current config. */
  const promote = (worker) => {
    if (!worker) return;
    if (worker.state === "installed") worker.postMessage("cove:skip");
    else worker.addEventListener("statechange", () => {
      if (worker.state === "installed") worker.postMessage("cove:skip");
    });
  };
  promote(registration.waiting);
  registration.addEventListener("updatefound", () => promote(registration.installing));

  /* A waiting worker from a build that predates the skip message never takes
   * over, and it never answers this ping. Drop the registration and install
   * the current file fresh; the new worker claims the page on activate. */
  const ping = (worker) =>
    new Promise((resolve) => {
      const channel = new MessageChannel();
      const timer = setTimeout(() => resolve(false), 1200);
      channel.port1.onmessage = (event) => {
        if (!event.data || event.data.type !== "cove:config") return;
        clearTimeout(timer);
        resolve(true);
      };
      worker.postMessage("cove:config", [channel.port2]);
    });

  if (registration.waiting && !(await ping(registration.waiting))) {
    await registration.unregister().catch(() => {});
    await navigator.serviceWorker.register(SW_PATH, {
      scope: "/",
      updateViaCache: "none",
    }).catch(() => {});
  }

  /*
   * Some installs leave a fresh worker parked in "waiting" even after
   * skipWaiting, and the old worker keeps serving the previous cache. An
   * unregister does not stop a running worker, so the page has to go away
   * before the registration can be rebuilt clean. Reload at most twice; the
   * old worker loses its last client on the first navigation.
   */
  setTimeout(async () => {
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      if (!reg || !reg.waiting) return;
      const attempts = Number(sessionStorage.getItem("cove:workerReset") || "0");
      if (attempts >= 2) return;
      sessionStorage.setItem("cove:workerReset", String(attempts + 1));
      await reg.unregister();
      for (const name of await caches.keys()) {
        if (name.startsWith("cove-")) await caches.delete(name);
      }
      location.reload();
    } catch {
      /* the old worker keeps serving; the next visit tries again */
    }
  }, 2500);

  await withTimeout(
    navigator.serviceWorker.ready,
    10000,
    "The worker did not finish installing. Reload the page.",
  );
  void registration;
  /* Controlled with nothing queued means the reset landed; arm the next one. */
  if (!registration.waiting && navigator.serviceWorker.controller) {
    sessionStorage.removeItem("cove:workerReset");
  }
  markBoot("worker");

  /*
   * The transport asks the worker for a port. If the page is not controlled
   * yet, that handshake has nobody to answer and never settles.
   *
   * A page that loads while the worker is still activating is the cold case,
   * and waiting on it is what made the shell sit on "starting" for sixteen
   * seconds. The worker is active by now, so ask it to claim this page. If the
   * message does not land, one reload puts the page under it instantly.
   */
  let controlled = navigator.serviceWorker.controller != null;

  if (!controlled) {
    phase("claim");
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg && reg.active) reg.active.postMessage("cove:claim");
    } catch {
      /* the reload below covers it */
    }
    controlled = await whenControlled(1500);
  }
  markBoot("control");

  if (!controlled) {
    if (!sessionStorage.getItem("cove:reloaded")) {
      sessionStorage.setItem("cove:reloaded", "1");
      location.reload();
      return;
    }
    setStatus("offline", "reload");
    return;
  }
  sessionStorage.removeItem("cove:reloaded");
  try {
    sessionStorage.removeItem("cove:retry");
  } catch {
    /* storage disabled */
  }

  /*
   * Only now can the worker answer getPort. Mount the transport with a
   * timeout and a few retries: a handshake that lands on a dead port is the
   * single failure that makes every proxied navigation return 500.
   */
  const mounted = await mountTransport(0);
  markBoot("transport");
  phase("transport");

  if (!mounted) {
    transportUp = false;
    retryTransport(0);
  }

  /*
   * Ready means the worker owns the page. When the transport landed late,
   * reviveFrames() pulls whatever 500'd in the meantime.
   */
  setStatus(mounted ? "online" : "connecting", mounted ? "online" : "connecting");
  ready = true;
  markBoot("ready");
  startKeepalive();
  flushHandoff();
}

/*
 * A /cove/ URL that reached the server means no worker was in control when
 * that navigation started. The server sends those here with the requested
 * path attached.
 *
 * The destination is parked in sessionStorage and the query is stripped before
 * anything paints. That matters on a cold tablet boot: the shell reloads
 * itself once when the worker is not in control yet, and a target that only
 * lived in the query would be gone by the second document. It would also be
 * built twice, once per document, which is the second tab.
 */
function handoffPath() {
  try {
    return new URL(location.href).searchParams.get("open");
  } catch {
    return null;
  }
}

const PENDING_KEY = "cove:pending";
const PENDING_TTL = 120000;
let pendingTarget = null;

function readPending() {
  let raw = null;
  try {
    raw = sessionStorage.getItem(PENDING_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;

  let target = raw;
  let at = 0;
  try {
    const data = JSON.parse(raw);
    if (data && typeof data === "object") {
      target = data.target || null;
      at = Number(data.at) || 0;
    }
  } catch {
    /* an older plain-string claim */
  }

  /* A claim that never opened a tab is a dead end, not a destination. Let it
   * expire instead of hiding the landing screen forever. */
  if (!target || !at || Date.now() - at > PENDING_TTL) {
    try {
      sessionStorage.removeItem(PENDING_KEY);
    } catch {
      /* storage disabled */
    }
    return null;
  }
  return target;
}

function writePending(target) {
  try {
    if (target) sessionStorage.setItem(PENDING_KEY, JSON.stringify({ target, at: Date.now() }));
    else sessionStorage.removeItem(PENDING_KEY);
  } catch {
    /* storage disabled; the tab still opens on this document */
  }
}

let bootWatch = 0;

function showBoot(target) {
  if (!els.boot) return;
  if (els.bootText) els.bootText.textContent = "starting " + hostOf(target);
  if (els.bootRetry) els.bootRetry.hidden = true;
  els.boot.hidden = false;

  /* After ten seconds the wait is a fault, not a phase. Say which phase and
   * put a reload in reach, so a stuck page is one tap from recovering instead
   * of a blank stare. */
  clearTimeout(bootWatch);
  bootWatch = setTimeout(() => {
    if (!els.boot || els.boot.hidden) return;
    if (els.bootText) els.bootText.textContent = "stuck at " + bootPhase;
    if (els.bootRetry) els.bootRetry.hidden = false;
  }, 10000);
}

function hideBoot() {
  clearTimeout(bootWatch);
  if (els.boot) els.boot.hidden = true;
}

function claimHandoff() {
  let target = null;

  const raw = handoffPath();
  if (raw) {
    const path = raw.startsWith(PREFIX) ? raw.slice(PREFIX.length) : raw;
    const decoded = __uv$config.decodeUrl(path);
    if (decoded && /^https?:\/\//i.test(decoded)) target = decoded;
  }

  if (!target) target = readPending();
  if (!target || !/^https?:\/\//i.test(target) || isSelf(target)) return false;

  writePending(target);
  pendingTarget = target;

  try {
    history.replaceState(null, "", "/");
  } catch {
    /* the query stays; harmless */
  }
  try {
    sessionStorage.removeItem(SESSION_KEY);
  } catch {
    /* storage disabled */
  }

  /* Exactly one tab is the whole point. Anything already open goes. */
  for (const tab of tabs.splice(0)) tab.frame.remove();
  activeId = null;
  loadingId = null;
  document.body.classList.add("is-loading");
  showBoot(target);
  return true;
}

function flushHandoff(attempt = 0) {
  if (!pendingTarget) return;
  if (!transportUp) {
    if (attempt < 60) {
      setTimeout(() => flushHandoff(attempt + 1), 300);
      return;
    }
    /* No tunnel after ~18s. Drop the claim rather than leave an empty pane,
     * and put the destination in the box so one tap retries it. */
    const target = pendingTarget;
    pendingTarget = null;
    writePending(null);
    document.body.classList.remove("is-loading");
    hideBoot();
    renderTabs();
    activateTab(null);
    els.newtabInput.value = target;
    say("The tunnel did not start. Open it again.", "error");
    return;
  }

  const target = pendingTarget;
  pendingTarget = null;
  writePending(null);
  document.body.classList.remove("is-loading");
  hideBoot();
  createTab(target);
}

let transportUp = false;

async function mountTransport(attempt) {
  if (transportUp) return true;
  if (!connection) return false;
  try {
    if ((await connection.getTransport()) === TRANSPORT) {
      transportUp = true;
      flushHandoff();
      return true;
    }
    await Promise.race([
      connection.setTransport(TRANSPORT, [{ wisp: wispUrl() }]),
      sleep(4500).then(() => {
        throw new Error("transport timeout");
      }),
    ]);
    transportUp = true;
    flushHandoff();
    return true;
  } catch {
    if (attempt >= 2) return false;
    /* New URL, new worker instance: a wedged one is left behind. */
    connection = makeConnection("&b=" + Date.now());
    await sleep(600);
    return mountTransport(attempt + 1);
  }
}

function retryTransport(attempt) {
  setTimeout(async () => {
    if (transportUp) return;
    connection = makeConnection("&b=" + Date.now());
    if (await mountTransport(0)) {
      setStatus("online", "online");
      reviveFrames();
      return;
    }
    if (attempt < 12) retryTransport(attempt + 1);
    else setStatus("offline", "no tunnel");
  }, 2500);
}

/* Re-point frames that were served the proxy's error page. A working page is
 * left alone; only the shell's own failure states get pulled again. */
function reviveFrames() {
  for (const tab of tabs) {
    let title = "";
    let head = "";
    try {
      title = tab.frame.contentDocument?.title || "";
      head = (tab.frame.contentDocument?.body?.textContent || "").slice(0, 5);
    } catch {
      title = "";
    }
    if (!tab.frame.src || title === "Error" || title === "Not found - Cove" || head === "cove:") {
      tab.frame.src = PREFIX + __uv$config.encodeUrl(tab.url);
    }
  }
}

/*
 * Cloudflare closes WebSockets that carry no traffic for ~100 seconds, and the
 * Wisp mux rides one socket. A tiny proxied fetch every 45s keeps frames moving
 * without competing with the page load for tunnel time.
 */
let keepalive = null;

function startKeepalive() {
  if (keepalive) return;
  keepalive = setInterval(beat, 45000);
}

async function beat() {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);

  try {
    await fetch(PREFIX + __uv$config.encodeUrl("https://example.com/favicon.ico"), {
      cache: "no-store",
      signal: ctrl.signal,
    });
  } catch {
    transportUp = false;
    await mountTransport(0).catch(() => {});
  } finally {
    clearTimeout(timer);
  }
}

function ensureReady() {
  if (!booting) {
    /* Hard ceiling on the whole boot. Whatever hangs, the page recovers. */
    booting = Promise.race([
      boot(),
      new Promise((_, reject) =>
        setTimeout(
          () => reject(new Error("The tunnel stopped at " + bootPhase + ". Reload the page.")),
          25000,
        ),
      ),
    ]).catch((error) => {
      booting = null;
      throw error;
    });
  }
  return booting;
}

/* ------------------------------------------------------------------ */
/* tabs                                                                */
/* ------------------------------------------------------------------ */

let tabs = [];
let activeId = null;
let seq = 0;
let loadingId = null;
let restoring = false;

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return String(url);
  }
}

/* Last two labels. Enough to tell "a page on this site" from "an OAuth
 * provider or an ad network" without a public-suffix list. */
function siteOf(url) {
  const host = hostOf(url).toLowerCase();
  const parts = host.split(".");
  return parts.length > 2 ? parts.slice(-2).join(".") : host;
}

function monogram(tab) {
  const host = hostOf(tab.url);
  return (host[0] || "?").toUpperCase();
}

function decodeTarget(href) {
  if (typeof href !== "string") return null;
  const base = location.origin + PREFIX;
  if (!href.startsWith(base)) return null;
  try {
    return __uv$config.decodeUrl(href.slice(base.length));
  } catch {
    return null;
  }
}

/* The client rewrites location.href back to the source URL, so a frame can
 * report either the proxied path or the plain target. Accept both. */
function targetOf(doc) {
  let href = null;
  try {
    href = doc.location.href;
  } catch {
    return null;
  }
  if (!href) return null;

  const decoded = decodeTarget(href);
  if (decoded) return decoded;

  if (/^https?:\/\//i.test(href) && !href.startsWith(location.origin + "/")) return href;
  return null;
}

function setLoading(on) {
  document.body.classList.toggle("is-loading", !!on);
}

function startLoad(tab) {
  loadingId = tab.id;
  if (tab.id === activeId) setLoading(true);
}

function endLoad(tab) {
  if (loadingId === tab.id) {
    loadingId = null;
    setLoading(false);
  }
}

function pointAt(tab, url) {
  if (!url || isSelf(url)) return;
  tab.url = url;
  tab.title = hostOf(url);
  tab.favicon = null;
  startLoad(tab);
  tab.frame.src = PREFIX + __uv$config.encodeUrl(url);
  kick(tab);
  if (tab.id === activeId) els.input.value = url;
  renderTabs();
  save();
}

/*
 * A freshly started SharedWorker can miss the first port handshake. That is
 * cheaper to absorb at the frame than at boot: a navigation that lands on
 * about:blank or on the worker's error page gets one clean re-point.
 */
function kick(tab, attempt = 0) {
  const delay = attempt === 0 ? 2200 : 4500;
  setTimeout(() => {
    if (!tabs.includes(tab)) return;

    let href = null;
    let head = "";
    let title = "";
    try {
      href = tab.frame.contentWindow.location.href;
      head = (tab.frame.contentDocument?.body?.textContent || "").slice(0, 5);
      title = tab.frame.contentDocument?.title || "";
    } catch {
      href = null;
    }

    /* about:blank is a navigation that never started. The other two are what
     * the shell sees when the worker was not in control yet. */
    const stuck =
      !href ||
      href === "about:blank" ||
      head === "cove:" ||
      title === "Not found — Cove" ||
      title === "Error";
    if (!stuck || attempt >= 2) return;

    tab.frame.src = PREFIX + __uv$config.encodeUrl(tab.url);
    kick(tab, attempt + 1);
  }, delay);
}

function createTab(url, options = {}) {
  /* This origin is the shell. A tab for it would proxy the shell into itself. */
  if (!url || isSelf(url)) return null;

  /* A runaway page can ask for tabs faster than anyone can close them. */
  if (tabs.length >= MAX_TABS) {
    say("Too many tabs open. Close one first.", "error");
    return null;
  }

  /* Two callers can ask for the same tab in the same beat: a handoff plus a
   * restored session, a form submit plus a click handler. One tab is enough. */
  const now = Date.now();
  const twin = tabs.find((t) => t.url === url && now - (t.createdAt || 0) < 1500);
  if (twin) {
    if (options.activate !== false) activateTab(twin.id);
    return twin;
  }

  const id = ++seq;
  const frame = document.createElement("iframe");
  frame.className = "frame";
  frame.title = "Cove tab";
  frame.setAttribute(
    "allow",
    "clipboard-write; fullscreen; autoplay; encrypted-media; picture-in-picture",
  );
  /*
   * No allow-popups and no allow-top-navigation. A proxied page cannot open a
   * real browser tab, and it cannot navigate the shell out from under itself.
   * Clicks that wanted a new window get routed back into the frame instead.
   */
  frame.setAttribute(
    "sandbox",
    "allow-scripts allow-same-origin allow-forms allow-downloads allow-pointer-lock allow-presentation",
  );
  /*
 * Send the origin as referrer. Unity builds read document.referrer to decide
 * whether they are embedded on a different host; an empty referrer makes the
 * azgames wrapper blank out its own config and the loader dies before the
 * first asset request. Cross-origin still gets only the origin, never the path.
 */
frame.setAttribute("referrerpolicy", "origin");
  /*
   * Permissions a media page expects. Without an explicit allow list the
   * frame inherits the shell's policy, and Safari refuses autoplay and
   * fullscreen inside a frame that never granted them.
   */
  frame.setAttribute(
    "allow",
    "autoplay; fullscreen; encrypted-media; picture-in-picture; clipboard-write; gamepad; accelerometer; gyroscope",
  );
  frame.allowFullscreen = true;
  els.frames.appendChild(frame);

  const tab = {
    id,
    url,
    title: hostOf(url),
    favicon: null,
    frame,
    createdAt: now,
    pending: options.defer === true,
  };

  frame.addEventListener("load", () => handleFrameLoad(tab));
  tabs.push(tab);

  if (!tab.pending) pointAt(tab, url);
  if (options.activate !== false) activateTab(id);
  else {
    renderTabs();
    save();
  }

  return tab;
}

function flushTab(tab) {
  if (!tab.pending) return;
  tab.pending = false;
  pointAt(tab, tab.url);
}

/* Only the visible tab loads at boot. Restored background tabs stay cold until
 * they are selected, so six restored frames no longer fight for the tunnel. */
function flushPending() {
  if (!transportUp) return;
  const tab = tabs.find((t) => t.id === activeId);
  if (tab) flushTab(tab);
}

/*
 * A background tab keeps its page alive, and a live feed keeps decoding
 * video for a tab nobody is looking at. On a tablet that is the whole frame
 * budget, and the tab in front starts dropping frames. Park the media on the
 * outgoing tab and put it back on the incoming one, which is what a normal
 * browser does with a hidden tab.
 */
function holdMedia(tab, hold) {
  if (!tab || !tab.frame) return;
  let doc;
  try {
    doc = tab.frame.contentWindow.document;
  } catch {
    return;
  }
  if (!doc) return;
  const media = doc.querySelectorAll("video, audio");
  if (hold) {
    tab.held = [];
    for (const el of media) {
      if (!el.paused) {
        tab.held.push(el);
        el.pause();
      }
    }
  } else if (tab.held) {
    for (const el of tab.held) el.play().catch(() => {});
    tab.held = null;
  }
}

function activateTab(id) {
  const previous = activeId;
  activeId = id;

  if (previous !== id) {
    holdMedia(tabs.find((t) => t.id === previous), true);
  }

  for (const tab of tabs) {
    tab.frame.classList.toggle("is-active", tab.id === id);
  }

  const tab = tabs.find((t) => t.id === id) || null;
  if (tab && tab.pending && ready) flushTab(tab);
  if (tab) holdMedia(tab, false);

  els.newtab.hidden = tab !== null;
  els.input.value = tab ? tab.url : "";
  setLoading(loadingId !== null && loadingId === id);

  renderTabs();
  renderTitle();
  save();
}

function closeTab(id) {
  const index = tabs.findIndex((t) => t.id === id);
  if (index < 0) return;

  const [tab] = tabs.splice(index, 1);
  tab.frame.remove();

  if (loadingId === id) {
    loadingId = null;
    setLoading(false);
  }

  if (activeId === id) {
    const next = tabs[index] || tabs[index - 1] || null;
    activateTab(next ? next.id : null);
  } else {
    renderTabs();
    save();
  }
}

function cycleTab(delta) {
  if (tabs.length < 2) return;
  const index = tabs.findIndex((t) => t.id === activeId);
  const from = index < 0 ? 0 : index;
  const next = (from + delta + tabs.length) % tabs.length;
  activateTab(tabs[next].id);
}

/* This origin is the shell, never a destination. Proxying it would load the
 * shell inside itself and the shell would proxy its own root again. */
function isSelf(url) {
  try {
    return new URL(url, location.href).origin === location.origin;
  } catch {
    return true;
  }
}

/*
 * A frame landed on this origin. That happens when a /cove/ navigation misses
 * the worker and the server hands the path back. Proxying the landing URL is
 * the loop that fills the tab strip, so recover the real destination from
 * ?open= and fall back to the tab's last good URL.
 */
function recoverEscape(tab, href) {
  let target = null;

  try {
    const open = new URL(href).searchParams.get("open");
    if (open) {
      const path = open.startsWith(PREFIX) ? open.slice(PREFIX.length) : open;
      const decoded = __uv$config.decodeUrl(path);
      if (decoded && /^https?:\/\//i.test(decoded) && !isSelf(decoded)) target = decoded;
    }
  } catch {
    /* not a URL we can read */
  }

  if (!target && tab.url && !isSelf(tab.url)) target = tab.url;

  if (!target) {
    endLoad(tab);
    try {
      tab.frame.src = "about:blank";
    } catch {
      /* the frame is already gone */
    }
    say("That link pointed back at the shell.", "error");
    return;
  }

  pointAt(tab, target);
}

/*
 * A proxied page is always same-origin with the shell. A load that yields no
 * document means the frame went straight to the origin, so pull it back.
 */
function handleFrameLoad(tab) {
  let doc = null;
  try {
    doc = tab.frame.contentDocument;
  } catch {
    doc = null;
  }

  if (!doc) {
    /* A page that keeps trying to leave on every load would bounce forever.
     * Two pulls are enough; after that the tab holds its last proxied page. */
    tab.escapes = (tab.escapes || 0) + 1;
    if (tab.escapes > 2) {
      say("That page tried to leave the proxy.", "error");
      endLoad(tab);
      return;
    }
    if (tabs.includes(tab) && tab.url) {
      tab.frame.src = PREFIX + __uv$config.encodeUrl(tab.url);
    }
    return;
  }

  tab.escapes = 0;
  bindFrame(tab, doc);

  /*
   * A navigation that slipped out of the prefix lands on this origin. That is
   * never a destination. The server puts the requested path in ?open= when it
   * hands a miss back, so the real target is still recoverable. The worker's
   * own files are exempt: those belong on this origin.
   */
  try {
    const loc = tab.frame.contentWindow.location;
    if (
      loc.origin === location.origin &&
      !loc.pathname.startsWith(PREFIX) &&
      !/^\/(?:uv|epoxy|baremux|wisp|app\.js|style\.css|sw\.js|logo\.svg|favicon\.svg)\b/.test(
        loc.pathname,
      )
    ) {
      recoverEscape(tab, loc.href);
      return;
    }
  } catch {
    /* cross-origin frame: nothing to correct */
  }

  tab.starts = 0;

  onFrameLoad(tab);
}

function absoluteOf(value, base) {
  try {
    return new URL(value, base).href;
  } catch {
    return null;
  }
}

/* Everything that leaves this frame comes back through the proxy. */
function routeThroughProxy(tab, absolute) {
  if (!absolute) return;
  const decoded = decodeTarget(absolute);
  const dest = decoded || absolute;
  if (!/^https?:\/\//i.test(dest)) return;
  pointAt(tab, dest);
}

function onFrameClick(tab, event) {
  if (event.defaultPrevented) return;
  if (event.button && event.button !== 0 && event.button !== 1) return;

  const link =
    event.target && event.target.closest
      ? event.target.closest("a[href], area[href]")
      : null;
  if (!link) return;

  const raw = link.getAttribute("href");
  if (!raw || raw.startsWith("#")) return;
  if (/^(?:javascript|mailto|tel|blob):/i.test(raw)) return;

  const target = (link.getAttribute("target") || "").toLowerCase();
  const absolute = absoluteOf(raw, tab.url);
  if (!absolute) return;

  /* Same-frame proxied navigation: let the browser and the site's own router
   * handle it. Everything else is ours. */
  if (!target && absolute.startsWith(location.origin + PREFIX)) return;

  event.preventDefault();
  event.stopPropagation();
  routeThroughProxy(tab, absolute);
}

function bindFrame(tab, doc) {
  try {
    if (doc.__coveBound) return;
    doc.__coveBound = true;
  } catch {
    return;
  }

  doc.addEventListener("click", (event) => onFrameClick(tab, event), false);
  doc.addEventListener(
    "auxclick",
    (event) => {
      if (event.button === 1) onFrameClick(tab, event);
    },
    false,
  );

  /* A form aimed at a new window would be blocked by the sandbox and do
   * nothing. Aim it back at this frame. */
  doc.addEventListener(
    "submit",
    (event) => {
      const form = event.target;
      if (form && form.target && form.target !== "_self") form.target = "_self";
    },
    true,
  );

  const win = doc.defaultView;
  if (!win) return;

  /*
   * A scripted popup is not a click. TikTok and every feed like it call
   * window.open on a timer for login sheets, share sheets and ad frames, and
   * routing each one into this tab replaced the feed with whatever fired last
   * — a tab inside a tab, over and over.
   *
   * Same-site popups still navigate this tab, because that is the site moving
   * inside itself. Anything off-site is dropped, and a repeat inside 1.2s is
   * treated as a loop rather than a fresh intent.
   */
  try {
    let lastOpen = 0;
    win.open = function coveOpen(url) {
      const absolute = url ? absoluteOf(String(url), tab.url) : null;
      if (!absolute) return null;
      if (!/^https?:\/\//i.test(absolute)) return null;
      if (siteOf(absolute) !== siteOf(tab.url)) {
        console.warn("[cove] popup dropped:", absolute.slice(0, 120));
        return null;
      }
      const now = Date.now();
      if (now - lastOpen < 1200) return null;
      lastOpen = now;
      routeThroughProxy(tab, absolute);
      return null;
    };
  } catch {
    /* native open stays, the sandbox still refuses the window */
  }

  /* A proxied page that calls alert() freezes the whole shell until someone
   * taps OK. Route it to the console instead; the message is still there. */
  try {
    win.alert = function coveAlert(message) {
      console.error("[cove] alert:", message && message.stack ? message.stack : String(message));
    };
  } catch {
    /* keep the native alert */
  }
}

function onFrameLoad(tab) {
  let doc = null;
  try {
    doc = tab.frame.contentDocument;
  } catch {
    doc = null;
  }

  if (!doc || !doc.location) {
    endLoad(tab);
    return;
  }

  const href = doc.location.href;
  if (href === "about:blank" || href === "about:srcdoc") {
    endLoad(tab);
    return;
  }

  const target = targetOf(doc);
  if (!target) {
    endLoad(tab);
    return;
  }

  tab.url = target;

  try {
    const title = (doc.title || "").trim();
    if (title) tab.title = title.slice(0, 90);
  } catch {
    /* keep the host name */
  }

  try {
    const icon = doc.querySelector('link[rel~="icon"], link[rel="shortcut icon"]');
    const raw = icon && icon.getAttribute("href");
    if (raw && !/^(?:data:|about:|blob:|javascript:)/i.test(raw)) {
      tab.favicon = PREFIX + __uv$config.encodeUrl(new URL(raw, target).href);
    } else {
      tab.favicon = null;
    }
  } catch {
    tab.favicon = null;
  }

  endLoad(tab);
  if (tab.id === activeId) {
    els.input.value = target;
    renderTitle();
  }
  renderTabs();
  save();
}

/* ------------------------------------------------------------------ */
/* tab strip                                                           */
/* ------------------------------------------------------------------ */

function renderTabs() {
  els.tabstrip.textContent = "";

  for (const tab of tabs) {
    const el = document.createElement("div");
    el.className = "tab" + (tab.id === activeId ? " is-active" : "");
    el.dataset.id = String(tab.id);
    el.setAttribute("role", "tab");
    el.setAttribute("aria-selected", String(tab.id === activeId));
    el.tabIndex = tab.id === activeId ? 0 : -1;
    el.title = tab.title || hostOf(tab.url);

    const icon = document.createElement("span");
    icon.className = "tab-icon";

    if (tab.favicon) {
      const img = document.createElement("img");
      img.alt = "";
      img.loading = "lazy";
      img.src = tab.favicon;
      img.addEventListener("error", () => {
        img.remove();
        icon.textContent = monogram(tab);
      });
      icon.appendChild(img);
    } else {
      icon.textContent = monogram(tab);
    }

    const label = document.createElement("span");
    label.className = "tab-label";
    label.textContent = tab.title || hostOf(tab.url);

    const close = document.createElement("button");
    close.className = "tab-close";
    close.type = "button";
    close.tabIndex = -1;
    close.setAttribute("aria-label", "Close tab");
    close.textContent = "\u00d7";

    el.append(icon, label, close);

    el.addEventListener("mousedown", (event) => {
      if (event.button === 1) {
        event.preventDefault();
        closeTab(tab.id);
        return;
      }
      if (event.button !== 0) return;
      if (event.target.closest(".tab-close")) return;
      event.preventDefault();
      activateTab(tab.id);
    });

    el.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        activateTab(tab.id);
      }
    });

    close.addEventListener("mousedown", (event) => event.stopPropagation());
    close.addEventListener("click", (event) => {
      event.stopPropagation();
      closeTab(tab.id);
    });

    els.tabstrip.appendChild(el);
  }

  const active = els.tabstrip.querySelector(".tab.is-active");
  if (active && active.scrollIntoView) {
    active.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
}

function renderTitle() {
  if (cloaked) {
    document.title = "Classes";
    return;
  }
  const tab = tabs.find((t) => t.id === activeId);
  document.title = tab ? `${tab.title} — cove` : "Cove";
}

/* ------------------------------------------------------------------ */
/* session persistence                                                 */
/* ------------------------------------------------------------------ */

function save() {
  if (restoring) return;
  try {
    sessionStorage.setItem(
      SESSION_KEY,
      JSON.stringify({
        active: tabs.findIndex((t) => t.id === activeId),
        /* A tab parked on the shell's own origin is a dead end. Never write it
         * back: that is how a bad navigation outlived the page that made it. */
        tabs: tabs.filter((t) => t.url && !isSelf(t.url)).map((t) => ({ url: t.url, title: t.title })),
      }),
    );
  } catch {
    /* storage disabled — tabs still work for this page */
  }
}

function restore() {
  /* A claimed handoff is the tab; restoring the session on top of it is what
   * produced two tabs for one navigation. */
  if (pendingTarget) return false;

  let data = null;
  try {
    data = JSON.parse(sessionStorage.getItem(SESSION_KEY) || "null");
  } catch {
    data = null;
  }

  if (!data || !Array.isArray(data.tabs) || !data.tabs.length) return false;

  restoring = true;
  let added = 0;

  for (const entry of data.tabs.slice(0, MAX_RESTORE)) {
    if (!entry || typeof entry.url !== "string" || !entry.url) continue;
    if (isSelf(entry.url)) continue;
    const tab = createTab(entry.url, { activate: false, defer: true });
    if (!tab) continue;
    if (typeof entry.title === "string" && entry.title) tab.title = entry.title;
    added++;
  }

  restoring = false;
  if (!added) return false;

  if (!Number.isInteger(data.active) || data.active < 0) {
    activateTab(null);
    return true;
  }

  const index = Math.min(Math.max(data.active, 0), tabs.length - 1);
  activateTab(tabs[index].id);
  return true;
}

/* ------------------------------------------------------------------ */
/* navigation                                                          */
/* ------------------------------------------------------------------ */

/*
 * Turn whatever was typed into a target:
 *   full URL      -> itself
 *   bare domain   -> https://domain
 *   anything else -> a web search
 */
function resolveTarget(raw) {
  const value = raw.trim();
  if (!value) return null;

  if (/^https?:\/\//i.test(value)) return value;

  if (!/\s/.test(value) && /^(?:[\w-]+\.)+[a-z]{2,}(?::\d+)?(?:\/\S*)?$/i.test(value)) {
    return `https://${value}`;
  }

  return `https://www.bing.com/search?q=${encodeURIComponent(value)}`;
}

async function open(raw, options = {}) {
  const target = resolveTarget(raw);
  if (!target) {
    say("Paste a link first.", "error");
    focusAddress();
    return;
  }

  if (isSelf(target)) {
    say("That is this page, not a site to open.", "error");
    return;
  }

  if (!ready) {
    try {
      await ensureReady();
    } catch (error) {
      console.error("[cove]", error);
      say(error?.message || "The tunnel could not start. Refresh and try again.", "error");
      setStatus("offline", "offline");
      return;
    }
  }

  const current = tabs.find((t) => t.id === activeId) || null;
  if (current && !options.fresh) pointAt(current, target);
  else createTab(target);
}

function frameWindow() {
  const tab = tabs.find((t) => t.id === activeId);
  if (!tab) return null;
  try {
    return tab.frame.contentWindow;
  } catch {
    return null;
  }
}

function newTabPage() {
  activateTab(null);
  focusAddress();
}

function focusAddress() {
  const input = els.newtab.hidden ? els.input : els.newtabInput;
  input.focus();
  input.select();
}

/* ------------------------------------------------------------------ */
/* wiring                                                              */
/* ------------------------------------------------------------------ */

els.form.addEventListener("submit", (event) => {
  event.preventDefault();
  void open(els.input.value);
});

els.newtabForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void open(els.newtabInput.value, { fresh: true });
});

document.querySelectorAll(".shortcuts button[data-url]").forEach((button) => {
  button.addEventListener("click", () => {
    void open(button.dataset.url, { fresh: true });
  });
});

els.input.addEventListener("focus", () => els.input.select());

if (els.bootRetry) {
  els.bootRetry.addEventListener("click", () => location.reload());
}

els.newTab.addEventListener("click", newTabPage);
els.home.addEventListener("click", newTabPage);

els.back.addEventListener("click", () => {
  const win = frameWindow();
  if (!win) return;
  try {
    win.history.back();
  } catch {
    /* frame not reachable yet */
  }
});

els.forward.addEventListener("click", () => {
  const win = frameWindow();
  if (!win) return;
  try {
    win.history.forward();
  } catch {
    /* frame not reachable yet */
  }
});

els.reload.addEventListener("click", () => {
  const tab = tabs.find((t) => t.id === activeId);
  if (!tab) return;
  startLoad(tab);
  try {
    tab.frame.contentWindow.location.reload();
  } catch {
    /* frame not reachable yet */
  }
});

document.querySelector(".mark").addEventListener("click", (event) => {
  event.preventDefault();
  newTabPage();
});

window.addEventListener("keydown", (event) => {
  const mod = event.metaKey || event.ctrlKey;

  if (!mod) {
    if (event.key === "Escape") {
      event.preventDefault();
      focusAddress();
    }
    return;
  }

  const key = event.key.toLowerCase();

  if (key === "t") {
    event.preventDefault();
    newTabPage();
  } else if (key === "w") {
    if (activeId !== null) {
      event.preventDefault();
      closeTab(activeId);
    }
  } else if (key === "l") {
    event.preventDefault();
    focusAddress();
  } else if (event.key === "Tab") {
    event.preventDefault();
    cycleTab(event.shiftKey ? -1 : 1);
  } else if (/^[1-9]$/.test(event.key)) {
    const tab = tabs[Number(event.key) - 1];
    if (tab) {
      event.preventDefault();
      activateTab(tab.id);
    }
  }
});

/* Cloak — swaps title and icon for something forgettable. */
const CLOAK_KEY = "cove:cloak";
let cloaked = false;

try {
  cloaked = localStorage.getItem(CLOAK_KEY) === "1";
} catch {
  cloaked = false;
}

function renderCloak() {
  els.favicon.href = cloaked ? "/cloak.svg" : "/favicon.svg";
  els.cloak.classList.toggle("is-on", cloaked);
  els.cloak.setAttribute("aria-pressed", String(cloaked));
  const label = cloaked ? "Uncloak this tab" : "Cloak this tab";
  els.cloak.title = label;
  els.cloak.setAttribute("aria-label", label);
  renderTitle();
}

els.cloak.addEventListener("click", () => {
  cloaked = !cloaked;
  try {
    localStorage.setItem(CLOAK_KEY, cloaked ? "1" : "0");
  } catch {
    /* storage disabled — cloak still works for this page */
  }
  renderCloak();
});

renderCloak();

/*
 * A page whose load event never fires (a hanging ad request holds it open)
 * would keep native alert() and window.open(). Bind every document as soon as
 * it is interactive, and again whenever the frame swaps documents.
 */
setInterval(() => {
  for (const tab of tabs) {
    let doc = null;
    try {
      doc = tab.frame.contentDocument;
    } catch {
      continue;
    }
    if (!doc || doc === tab.boundDoc || doc.readyState === "loading") continue;
    tab.boundDoc = doc;
    bindFrame(tab, doc);
  }
}, 250);

const claimed = claimHandoff();
const restored = restore();
if (!restored && !claimed) {
  renderTabs();
  activateTab(null);
}

ensureReady()
  .then(() => {
    flushPending();
  })
  .catch((error) => {
    console.warn("[cove]", error);
    /* A claim that cannot open is not a destination; release it so the next
     * load shows the landing instead of a blank viewport. */
    if (pendingTarget) {
      const target = pendingTarget;
      pendingTarget = null;
      writePending(null);
      document.body.classList.remove("is-loading");
      hideBoot();
      renderTabs();
      activateTab(null);
      els.newtabInput.value = target;
    }
    say(error?.message || "The tunnel is not ready. Refresh and try again.", "error");
  });
