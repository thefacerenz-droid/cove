"use strict";

const SW_PATH = "/sw.js";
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
};

const connection = new BareMux.BareMuxConnection("/baremux/worker.js");

let booting = null;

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

function launch(target) {
  location.assign(__uv$config.prefix + __uv$config.encodeUrl(target));
}

async function open(raw) {
  const target = resolveTarget(raw);
  if (!target) {
    say("Paste a link first.", "error");
    els.input.focus();
    return;
  }

  say("");
  setBusy(true);

  try {
    await ensureReady();
    launch(target);
  } catch (error) {
    console.error("[cove]", error);
    say(error?.message || "The proxy could not start. Refresh and try again.", "error");
    setStatus("offline", "offline");
    setBusy(false);
  }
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
