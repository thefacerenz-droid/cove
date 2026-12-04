# Cove

A small, self-hosted web proxy. Paste a link and it opens through your own server — a
full site, not a stripped-down text version.

Built on [Ultraviolet](https://github.com/titaniumnetwork-dev/Ultraviolet), the proxy
engine used by most modern unblockers. Traffic moves over Epoxy/Wisp, so the browser and
the server talk through a single encrypted WebSocket stream.

## What you need

- [Node.js](https://nodejs.org) 20 or newer (24 recommended)
- npm

## Run it locally

```bash
npm install
npm start
```

Open <http://localhost:8787>, paste a URL, press **Open**.

On Windows you can also double-click `start.bat` — it installs dependencies the first
time and starts the server. `npm run dev` does the same with auto-restart on file changes.

## Put it online

Any host that runs a Node process works (a VPS, Railway, Fly.io). The site must be
served over **HTTPS** — browsers only allow the service worker that powers the proxy on
secure origins. `localhost` is the one exception. Free tiers often throttle or block
proxy traffic, so a small VPS is the reliable option.

### Render

1. Push this folder to a GitHub repo.
2. On Render: **New → Web Service**, connect the repo.
3. Build command: `npm install`
4. Start command: `npm start`
5. Deploy. Render gives you an `https://…onrender.com` URL.

The server reads the `PORT` environment variable automatically, so no other settings are
needed.

### Railway / Fly.io

Same idea: build with `npm install`, start with `npm start`, expose the injected `PORT`.
A `Dockerfile` is included if the platform prefers containers.

## How it works

```
browser ── service worker (/sw.js)
              │  rewrites every request under /service/
              ▼
        bare-mux + epoxy  ── wisp WebSocket (/wisp/) ──►  @mercuryworkshop/wisp-js
                                                              │
                                                              ▼
                                                        target website
```

- `server.js` serves the app, Ultraviolet's client files, and the Wisp server.
- `public/sw.js` registers the Ultraviolet service worker at site scope.
- `public/uv/uv.config.js` wires the service worker to the vendor files.
- `public/app.js` starts the proxy client, sets the transport, and runs the browser bar.
- `public/muxhost.js` keeps the transport alive inside proxied pages.

The proxied site loads in a frame under the landing page, and the landing page never
navigates. The service worker asks an open window for its transport port on every request;
this page answers for the whole session, so reloads and link clicks inside the frame keep
working. No popups, no second tab to babysit.

## Files

```
server.js              express app + wisp upgrade handler
public/index.html      landing page + browser frame
public/style.css       styling
public/app.js          search bar, transport, stage, cloak
public/muxhost.js      transport host for proxied pages
public/sw.js           root service worker
public/uv/uv.config.js ultraviolet config
public/favicon.svg     mark
public/cloak.svg       cloak icon
Dockerfile
start.bat              one-click start for Windows
tunnel.bat             start + cloudflared quick tunnel
```

## Notes and limits

- DRM video (Netflix, Disney+) will not play — the player detects the proxy.
- A few sites block known proxy hosts, and some show a CAPTCHA on first load.
- If the first click lands on a blank page, refresh once: the service worker may still be
  installing.
- Keep the Cove tab open while you browse. The frame inside it is the live connection.
- The server keeps no logs or history. Cookies are stored in your browser by the service
  worker so logins survive page loads.
- Run `npm update` now and then. The proxy internals change often as sites update.

If you put this on a public URL, keep the link to yourself or add a password in front of
it. Open proxies collect scanners and abuse reports fast, and hosts suspend accounts over
it. A private link or basic auth in front of the app is usually enough.

## Credits

Ultraviolet and the TompHTTP/Bare ecosystem — TitaniumNetwork and MercuryWorkshop.
Epoxy and Wisp are AGPL-3.0; if you host this publicly, publish the source for your
deployment to stay compliant.
