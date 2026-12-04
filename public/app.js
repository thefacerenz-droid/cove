"use strict";

const SW_PATH = "/sw.js?v=28";
const TRANSPORT = "/epoxy/index.mjs";
const WISP_PATH = "/wisp/";

const els = {
  form: document.getElementById("open-form"),
  input: document.getElementById("url-input"),
  button: document.getElementById("open-btn"),
  notice: document.getElementById("notice"),
  status: document.getElementById("status"),
  statusText: document.getElementById("status-text"),
  cloak: document.getElementById("cloak-toggle"),
  favicon: document.getElementById("favicon"),
  stage: document.getElementById("stage"),
  stageFrame: document.getElementById("stage-frame"),
  stageTitle: document.getElementById("stage-title"),
  stageHome: document.getElementById("stage-home"),
  stageBack: document.getElementById("stage-back"),
  stageReload: document.getElementById("stage-reload"),
};

const connection = (() => {
  try {
    return new BareMux.BareMuxConnection("/baremux/worker.js");
  } catch {
    return null;
  }
})();

let booting = null;
let ready = false;

function wispUrl() {
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  return `${scheme}://${location.host}${WISP_PATH}`;
}

function setStatus(state, label) {
  els.status.dataset.state = state;
  els.statusText.textContent = label;
}

function say(message, kind = "") {
  els.notice.textContent = message;
  els.notice.className = "notice" + (kind ? ` ${kind}` : "");
}

function setBusy(busy) {
  els.button.classList.toggle("is-busy", busy);
  els.button.disabled = busy;
  els.input.disabled = busy;
}

async function boot() {
  if (!("serviceWorker" in navigator)) {
    setStatus("offline", "unsupported");
    throw new Error("This browser blocks service workers, so the proxy cannot run.");
  }

  if (!connection) {
    setStatus("offline", "update browser");
    throw new Error("This browser is missing SharedWorker. Update iOS or use a newer browser.");
  }

  if (!window.isSecureContext) {
    setStatus("offline", "needs https");
    throw new Error("The proxy needs HTTPS (or localhost) to register its service worker.");
  }

  setStatus("connecting", "connecting");

  const registration = await navigator.serviceWorker.register(SW_PATH, {
    scope: "/",
    updateViaCache: "none",
  });

  await navigator.serviceWorker.ready;
  void registration;

  if ((await connection.getTransport()) !== TRANSPORT) {
    await connection.setTransport(TRANSPORT, [{ wisp: wispUrl() }]);
  }

  setStatus("online", "proxy online");
  ready = true;
  startKeepalive();
}

/*
 * Cloudflare closes WebSockets that carry no traffic for ~100 seconds, and the
 * Wisp mux rides one socket. A tiny proxied fetch every 30s keeps frames moving
 * so a page opened after a pause doesn't hit a dead mux.
 */
let keepalive = null;

function startKeepalive() {
  if (keepalive) return;
  keepalive = setInterval(beat, 15000);
}

async function beat() {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);

  try {
    await fetch(__uv$config.prefix + __uv$config.encodeUrl("https://example.com/favicon.ico"), {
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

/*
 * The proxied site loads in a frame inside this page, and this page never
 * navigates. That matters: the service worker asks an open window for its
 * transport port on every request, and this document keeps answering for the
 * whole session. Reloads and internal link clicks happen inside the frame, so
 * the connection never drops. One tab, no popups, no dead reloads.
 */
function launch(target) {
  const href = __uv$config.prefix + __uv$config.encodeUrl(target);

  els.stageTitle.textContent = "loading…";
  els.stage.hidden = false;
  document.body.classList.add("staged");

  try {
    els.stageFrame.src = href;
  } catch {
    /* frame blocked — fall back to a same-tab navigation */
    location.assign(href);
    return;
  }

  say("");
}

function goHome() {
  els.stage.hidden = true;
  document.body.classList.remove("staged");
  els.stageTitle.textContent = "";
  try {
    els.stageFrame.src = "about:blank";
  } catch {
    /* frame already gone */
  }
  els.input.focus();
}

function frameWindow() {
  try {
    return els.stageFrame.contentWindow;
  } catch {
    return null;
  }
}

function frameBack() {
  try {
    frameWindow().history.back();
  } catch {
    /* frame not reachable yet */
  }
}

function frameReload() {
  try {
    frameWindow().location.reload();
  } catch {
    /* frame not reachable yet */
  }
}

els.stageFrame.addEventListener("load", () => {
  let title = "cove";
  try {
    title = frameWindow().document.title || "cove";
  } catch {
    /* cross-origin frame — keep the placeholder */
  }
  els.stageTitle.textContent = title.slice(0, 120);
});

els.stageHome.addEventListener("click", goHome);
els.stageBack.addEventListener("click", frameBack);
els.stageReload.addEventListener("click", frameReload);

document.querySelector(".brand").addEventListener("click", (event) => {
  if (els.stage.hidden) return;
  event.preventDefault();
  goHome();
});

async function open(raw) {
  const target = resolveTarget(raw);
  if (!target) {
    say("Paste a link first.", "error");
    els.input.focus();
    return;
  }

  say("");
  setBusy(true);

  if (!ready) {
    try {
      await ensureReady();
    } catch (error) {
      console.error("[cove]", error);
      say(error?.message || "The proxy could not start. Refresh and try again.", "error");
      setStatus("offline", "offline");
      setBusy(false);
      return;
    }
  }

  launch(target);
  setBusy(false);
}

els.form.addEventListener("submit", (event) => {
  event.preventDefault();
  void open(els.input.value);
});

document.querySelectorAll(".chip[data-url]").forEach((chip) => {
  chip.addEventListener("click", () => {
    const url = chip.dataset.url;
    els.input.value = url;
    void open(url);
  });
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
  document.title = cloaked ? "Classes" : "Cove — browse freely";
  els.favicon.href = cloaked ? "/cloak.svg" : "/favicon.svg";
  els.cloak.classList.toggle("is-on", cloaked);
  els.cloak.setAttribute("aria-pressed", String(cloaked));
  const label = cloaked ? "Uncloak this tab" : "Cloak this tab as Classes";
  els.cloak.title = label;
  els.cloak.setAttribute("aria-label", label);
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

ensureReady().catch((error) => {
  console.warn("[cove]", error);
  say(error?.message || "The proxy is not ready. Refresh and try again.", "error");
});
