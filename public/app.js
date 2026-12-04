"use strict";

const SW_PATH = "/sw.js";
const TRANSPORT = "/epoxy/index.mjs?v=31";
const WISP_PATH = "/wisp/";
const SESSION_KEY = "cove:tabs";
const PREFIX = __uv$config.prefix;
const MAX_RESTORE = 6;

const els = {
  tabstrip: document.getElementById("tabstrip"),
  newTab: document.getElementById("new-tab"),
  frames: document.getElementById("frames"),
  newtab: document.getElementById("newtab"),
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

const connection = (() => {
  try {
    return new BareMux.BareMuxConnection("/baremux/worker.js?v=31");
  } catch {
    return null;
  }
})();

let booting = null;
let ready = false;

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

  /* The transport module is 1.7 MB. Start it while the worker installs so the
   * download and the service-worker handshake overlap instead of stacking. */
  const transport = (async () => {
    if ((await connection.getTransport()) === TRANSPORT) return;
    await connection.setTransport(TRANSPORT, [{ wisp: wispUrl() }]);
  })();
  transport.catch(() => {});

  const registration = await navigator.serviceWorker.register(SW_PATH, {
    scope: "/",
    updateViaCache: "all",
  });

  /* Older builds registered /sw.js?v=N as its own registration, so a version
   * bump used to leave the old worker in control. One stable URL now, and the
   * leftovers get dropped. */
  for (const stale of await navigator.serviceWorker.getRegistrations()) {
    if (stale.scope === registration.scope && stale.scriptURL !== registration.scriptURL) {
      await stale.unregister().catch(() => {});
    }
  }

  await navigator.serviceWorker.ready;
  void registration;

  await transport;
  await warmup();

  setStatus("online", "online");
  ready = true;
  startKeepalive();
}

/*
 * A freshly started SharedWorker can miss the first port handshake, which
 * leaves proxied navigations waiting on a dead port. Push one real request
 * through the tunnel before anything else uses it, and re-arm the transport
 * if it does not answer.
 */
async function warmup() {
  for (let attempt = 0; attempt < 3; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      const res = await fetch(PREFIX + __uv$config.encodeUrl("https://example.com/"), {
        cache: "no-store",
        signal: ctrl.signal,
      });
      if (res.status > 0) return true;
    } catch {
      /* port dead or wisp cold - retry below */
    } finally {
      clearTimeout(timer);
    }
    try {
      await connection.setTransport(TRANSPORT, [{ wisp: wispUrl() }]);
    } catch {
      /* next attempt retries the handshake */
    }
  }
  return false;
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
    try {
      if (connection) await connection.setTransport(TRANSPORT, [{ wisp: wispUrl() }]);
    } catch {
      /* wisp offline — the next tick retries */
    }
  } finally {
    clearTimeout(timer);
  }
}

function ensureReady() {
  if (!booting) {
    booting = boot().catch((error) => {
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
 * A proxied navigation that never starts leaves the frame on about:blank and
 * the tab spinning forever. Give it one clean second chance.
 */
function kick(tab) {
  setTimeout(() => {
    let stuck = false;
    try {
      stuck = tab.frame.contentWindow.location.href === "about:blank";
    } catch {
      stuck = false;
    }
    if (!stuck || !tabs.includes(tab)) return;
    tab.frame.src = PREFIX + __uv$config.encodeUrl(tab.url);
  }, 7000);
}

function createTab(url, options = {}) {
  const id = ++seq;
  const frame = document.createElement("iframe");
  frame.className = "frame";
  frame.title = "Cove tab";
  frame.setAttribute(
    "allow",
    "clipboard-write; fullscreen; autoplay; encrypted-media; picture-in-picture",
  );
  frame.allowFullscreen = true;
  els.frames.appendChild(frame);

  const tab = {
    id,
    url,
    title: hostOf(url),
    favicon: null,
    frame,
    pending: options.defer === true,
  };

  frame.addEventListener("load", () => onFrameLoad(tab));
  tabs.push(tab);

  if (!tab.pending) pointAt(tab, url);
  if (options.activate !== false) activateTab(id);
  else {
    renderTabs();
    save();
  }

  return tab;
}

function flushPending() {
  for (const tab of tabs) {
    if (!tab.pending) continue;
    tab.pending = false;
    pointAt(tab, tab.url);
  }
}

function activateTab(id) {
  activeId = id;

  for (const tab of tabs) {
    tab.frame.classList.toggle("is-active", tab.id === id);
  }

  const tab = tabs.find((t) => t.id === id) || null;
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
        tabs: tabs.map((t) => ({ url: t.url, title: t.title })),
      }),
    );
  } catch {
    /* storage disabled — tabs still work for this page */
  }
}

function restore() {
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
    const tab = createTab(entry.url, { activate: false, defer: true });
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

const restored = restore();
if (!restored) {
  renderTabs();
  activateTab(null);
}

ensureReady()
  .then(() => {
    flushPending();
  })
  .catch((error) => {
    console.warn("[cove]", error);
    say(error?.message || "The tunnel is not ready. Refresh and try again.", "error");
  });
