# CLAUDE.md — sideform-light (app/)

Sideform Light is a browser-only cut of Sideform Desktop: ONE window with the agent chat on the left and
browser tabs on the right. The agent can drive several isolated browser sessions in parallel. There is no
canvas, no documents, no workflows, no showcase, no accounts or sign-in, no computer use (external desktop
apps) and no desktop `browse_*` MCP bridge (a small, off-by-default MCP *task* bridge exists: see "MCP agent bridge"). `app/` is the Electron shell; the sibling `../ui/` (Vite + React) is the
agent panel, the trace page and the settings page, bundled into the app. The integration contract between
`app/`, `ui/` and the backend is `../CONTRACT.md` — read it before changing the `app://` protocol, the
`penAgentPanel` / `penDesktop` shapes or the backend endpoints.

Imported from `pen-editor-desktop` 87a9d1c and cut down (see `git log`). The browser engine
(`BrowserController` wiring in `window.ts`, sessions, passwords, history, ad blocking, QA, journal) is
unchanged; the notes in `docs/agents/` that describe it were written for Desktop and are still true.

## Commands

```bash
npm run build     # tsc + scripts/copy-static.mjs → dist/ (copies ../ui/dist → dist/ui; fails if it is missing)
npm start         # build + launch Electron (the bundled ui)
npm run dev       # SIDEFORM_LIGHT_UI_URL=http://localhost:5174 against the ui's Vite dev server (skips bundling the ui)
npm test          # Vitest unit tests (test/)
npm run test:e2e  # build (SIDEFORM_LIGHT_SKIP_UI=1) + Playwright _electron specs against a stub ui (no ui/dist, no network)
npm run lint      # tsc --noEmit (src) + tsc -p tsconfig.e2e.json (e2e/ + configs + test/)
npm run dist      # electron-builder --mac → release/ (dmg + zip, ad-hoc "-" identity, unsigned)
npm run dist:win  # electron-builder --win → release/ (nsis). Config only: not built or tested on CI or on the Mac
```

`npm run dist` must run with a real `node_modules` directory, not a symlink. A symlinked `node_modules` with a stale hidden lockfile makes the electron-builder collector keep only the direct dependencies. The build still exits 0, and the app crashes at launch with `ERR_MODULE_NOT_FOUND`. The `afterPack` hook `scripts/verify-packaged-deps.cjs` fails a build with a symlinked `node_modules` or with a missing production package (macOS target only). To fix a worktree, run `rm node_modules`, then `npm ci`. Do not run `npm ci` through the symlink: it follows the link and erases the target.

**The ui is part of the build.** `scripts/copy-static.mjs` copies `../ui/dist` to `dist/ui` and exits 1 with a clear message when `../ui/dist/index.html` is missing. `SIDEFORM_LIGHT_SKIP_UI=1` is the explicit, loud opt-out for tests and for running against a ui dev server; it is never implied.

Versioning: `package.json` is `sideform-light` 0.1.0. There is no release automation (release-please and Renovate were dropped with the fork); bump by hand with `npm version`.

## Environment variables

| Variable | Meaning |
|---|---|
| `SIDEFORM_LIGHT_UI_URL` | Dev override: http(s) URL of the ui dev server. Only its origin is used; it replaces `app://sideform` for every page and every origin check. Also switches chats to `chats-dev/`. |
| `SIDEFORM_LIGHT_BACKEND_URL` | Dev override (run time): http(s) origin that `app://sideform/api/*` is forwarded to INSTEAD of the bundled backend, which is then not started. No token header is added. Unset = bundled backend. |
| `SIDEFORM_LIGHT_BACKEND_BUNDLE` | Build time: the pen-editor-backend `dist-local` dir (with `server.mjs`) that `scripts/copy-backend.mjs` copies to `dist/backend/`. Unset (and not skipped): warns and skips, so ui-only builds work; packaging fails without it. |
| `SIDEFORM_LIGHT_SKIP_BACKEND` | `1`: `copy-backend` bundles nothing, silently (CI, `test:e2e`). Never for a release build: `afterPack` refuses it. |
| `SIDEFORM_LIGHT_SKIP_UI` | `1`: `copy-static` does not bundle the ui (build-time only). |
| `SIDEFORM_LIGHT_USER_DATA_DIR` | Overrides `userData` (e2e; fresh dir per Playwright run). |
| `SIDEFORM_LIGHT_NO_ADBLOCK` | `1`: never load the ad-block engine (no network; e2e sets it). |
| `SIDEFORM_LIGHT_NO_ANIMATIONS` | `1`: no shell motion (panel slide, tab strip). |
| `SIDEFORM_LIGHT_BROWSER_CURSOR` | `off`/`0`/`false`: kill switch of the in-page agent cursor. |
| `SIDEFORM_LIGHT_BROWSER_CURSOR_MOTION` | Cursor motion override (see `cursorSettings.ts`). |
| `SIDEFORM_LIGHT_MCP_PORT` | Port of the MCP agent bridge (default 47821; whole number 1..65535, else the default). Tests/e2e use a free port. The bridge itself is switched on in Settings (`<userData>/mcp-bridge.json`). `~/.sideform-light/mcp.json` follows `$HOME` (e2e points `HOME` at a temp dir). |
| `SIDEFORM_LIGHT_LANGUAGE` | `en\|ru\|de\|it\|fr`: the initial interface language when `<userData>/ui-language.json` holds none (e2e pins `en`; else the system language is used). |
| `SIDEFORM_LIGHT_SESSION_SLOT_WAIT_MS` | How long an isolated-session command waits for a free partition slot (tests). |

The `PEN_DESKTOP_*` names of Sideform Desktop were renamed to `SIDEFORM_LIGHT_*` (a plain prefix swap; `PEN_DESKTOP_URL`, `PEN_DESKTOP_REGISTER_PROTOCOL` and the editor-URL logic are gone). Names inside tests and e2e helpers (`SIDEFORM_LIGHT_E2E_OWNED_USER_DATA_DIR`) follow the same prefix.

## Architecture

`src/main/window.ts` wires one `BaseWindow`: a tab-bar `WebContentsView` (local HTML, `src/tabbar/`) on top, the agent panel `WebContentsView` (the ui's `/agent`), an address-suggestion popover view, the empty-start view and one `WebContentsView` per tab. All logic lives in pure, unit-tested modules — `tabManager.ts` (tab lifecycle; Electron views injected as `TabViewHandle`), `menu.ts` (template), `navigation.ts` (origin clamp → `shell.openExternal`), `config.ts` (URL resolution and env flags), `localProtocol.ts` (the `app://` file decision, MIME, CSP), `windowTheme.ts`, `layout.ts`, `panelSenders.ts` / `chatFlush.ts` / `quitFlush.ts` (chat flush on close and quit). Keep `window.ts` and `index.ts` free of decisions; put logic in the pure modules and test it.

Tab kinds (`TabKind`): `browser` (the built-in browser), `trace` and `settings` (pages of the bundled ui, tab preload), `passwords` and `history` (local shell pages with their own preloads). Every view runs `contextIsolation: true, sandbox: true, nodeIntegration: false` (`secureWebPreferences`). The whole package compiles as CommonJS (sandboxed preloads can't be ESM) — no `.js` import-extension rule here. `src/tabbar/renderer.ts` must compile to a plain script (no `exports`/`require` in the output — it runs in a CSP'd `<script src>`).

## The `app://sideform` protocol

`src/main/index.ts` registers the scheme `app` as privileged BEFORE `app.ready` (`standard`, `secure`, `supportFetchAPI`, `corsEnabled`; `APP_SCHEME_PRIVILEGES`) and, after ready, serves `dist/ui` with `session.defaultSession.protocol.handle("app", …)`. The decision is the pure `resolveAppRequest(url, distDir, isFile)` in `localProtocol.ts`:

- host must be exactly `sideform`, scheme `app:`; anything else → 404;
- the percent-decoded path (NUL, backslash, `..` out of the dist dir → 404) maps to an existing file inside the dist dir → that file with its MIME type (`mimeTypeFor`);
- any other path (no such file, a directory, the root) → `index.html` (SPA fallback) only if it is route-like (no file extension in the last segment, not under `/assets/`); a missing `.js`/`.css`/… or anything under `/assets/` → 404.

Every response carries `Content-Security-Policy` from `buildCsp()` (`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https: http:; font-src 'self' data:; connect-src 'self' data: blob:; frame-src 'none'; object-src 'none'; base-uri 'none'`) and `X-Content-Type-Options: nosniff`. `new URL("app://x").origin` is `"null"` in Node, so every origin check compares `protocol//host` (`originOf`, `isOnUiOrigin` in `config.ts`) against the ONE ui origin (`resolveUiOrigin`: `app://sideform`, or the origin of `SIDEFORM_LIGHT_UI_URL`).

**`/api` proxy.** Before the file decision the handler checks `apiPathOf(url)` (`localApiProxy.ts`): `app://sideform/api` and `/api/...` are forwarded by `proxyApiRequest` to the backend origin + path + query (method, streamed body with `duplex: "half"`, `signal: request.signal` (harmless: Electron 43's `protocol.handle` Request signal never fires); a renderer abort propagates by cancelling the response body, which closes the upstream connection, so the proxied body is the upstream body stream itself, never buffered; headers minus hop-by-hop/host/cookie/any incoming `X-Sideform-Local-Token`, plus the per-launch token). The response streams back with its status and headers (minus hop-by-hop, `content-encoding`, `content-length`) and our CSP/nosniff. Not ready within 25 s (`API_READY_WAIT_MS`, longer than the backend's own 20 s `READY_TIMEOUT_MS`): 502 `{"error":"local_backend_unavailable"}`; upstream network error: 502 same body. Never 503: the chat client's retryFetch retries 408/429/503 (about a minute of spinner). Only the DEFAULT-session `app` handler does this: browser tabs use `persist:penbrowser` / `qa-*` partitions that have no `app` handler, so they cannot reach `app://sideform/api` (and `attachLocalOnlyPolicy` keeps them off `app:`).

## Local backend

`src/main/localBackend.ts` (Electron-free, `fork` injected, `test/localBackend.test.ts`) runs the bundled backend as `utilityProcess.fork(dist/backend/server.mjs)` (`serviceName: "Sideform Light Backend"`, `stdio: "pipe"`, cwd and `SIDEFORM_LOCAL_DATA_DIR` = `<userData>/backend`). Started from `serveUi()` after ready, only when the ui is the bundled one (`app://`) and `SIDEFORM_LIGHT_BACKEND_URL` is unset. The env is a CLEAN allowlist (`PATH`, `HOME`, temp dirs, `LANG`/`LC_*`, Windows system vars) plus `SIDEFORM_LOCAL=1`, `HOST=127.0.0.1`, `PORT=0`, `SIDEFORM_LOCAL_TOKEN` (32 random bytes hex, new per launch) and the data dir; the shell's env (API keys) is never forwarded. The child posts `{type:"ready", port}` on `parentPort`; `whenReady(ms)` resolves `{origin, token}` or null. stdout/stderr are logged with a `[backend]` prefix. An unexpected exit restarts with backoff (500 ms doubling), at most 3 restarts per rolling minute, then the backend stays down for a 60 s cool-down (502 answers); after it the next `whenReady()` (the next `/api` request) starts it again with a fresh restart budget. A missing bundle (`SIDEFORM_LIGHT_SKIP_BACKEND=1` build) logs once and stays unavailable. The child is killed on `will-quit`.

Build and packaging: `scripts/copy-backend.mjs` (after `copy-static`) copies `SIDEFORM_LIGHT_BACKEND_BUNDLE` to `dist/backend/`. `build.asarUnpack: ["dist/backend/**"]` puts it in `app.asar.unpacked/` (the bundle reads data files with `fs` and is run as a real file); `unpackedPath()` maps the path when `app.isPackaged`. `afterPack` (`scripts/verify-packaged-deps.cjs`, all platforms) fails when `app.asar.unpacked/dist/backend/server.mjs` is missing. The release workflow builds the bundle from the pen-editor-backend commit pinned in `../backend-ref.txt`.

| Page | URL | Preload | View |
|---|---|---|---|
| Agent panel | `<ui origin>/agent` | `preload/agentPanel` (`window.penAgentPanel`) | left island |
| Trace tab | `<ui origin>/trace/<id>?src=local` | `preload/tab` (`window.penDesktop`) | tab |
| Settings tab | `<ui origin>/settings?section=<appearance\|model\|memory\|browser\|mcp\|schedules>` | `preload/tab` | tab (singleton) |

The shell's own HTML (tab bar, empty start, passwords, history, omnibox) stays on `file://` (`attachLocalOnlyPolicy`). All ui pages use the DEFAULT session, whose permission handler denies everything except `clipboard-sanitized-write` (`restrictPermissions`, `UI_ALLOWED_PERMISSIONS`).

## Preload APIs

`window.penAgentPanel` (`preload/agentPanel.ts`) is `{ version: 3, browser, chats, traces, settings, mcp, schedules }` (`schedules` = `{ list, create }` for the agent tools `schedule_list` / `schedule_create`):
`browser` = `open, act, findImages, snapshot, perform, assert, read, screenshot, tabs, applyFixture, releaseFixture, clearActEmulation, fillLogin, startJournal, stopJournal, captureCheckpoint, requests, capture (trace DOM snapshots only), isolated(sessionId), closeSession(sessionId), revealAgentTab(sessionId?)`; `chats` = `list, read, save, remove`; `traces` = `save, open, listTabs, read`; `settings` = `open(section?)`; `mcp` = `onRequest(handler)`, `notifyChanged(taskId)` (the MCP agent bridge, below). Removed from the Desktop shape: `launchApp`, `releaseApp`, `nativeApps`, `forChat`.

`window.penDesktop` (`preload/tab.ts`, trace and settings pages only) is `{ traces: { read }, browserSettings: { get, set }, mcp: { get, set, regenerateToken }, settings: { open, onSection } }`, plus invisible theme and language reporters (`tab:theme`, `tab:language`). No browser bridge, no storage.

`test/preloadTab.test.ts`, `test/preloadBrowserBridge.test.ts` and `test/ipcContract.test.ts` pin both shapes.

## Window layout, panel and theme

The window is the agent layout: a chat panel on the left, tabs on the right, glass + islands. There is no other layout and the window starts with ZERO tabs. The main window has a left panel, a separate `WebContentsView` loading the ui's `/agent` page (`resolveAgentPanelUrl(uiOrigin)`).

Geometry is the pure `src/main/layout.ts` (`computeWindowLayout`, always in islands mode).
The tab bar view spans the FULL window width, so the traffic lights stay where they are. The panel
sits BELOW the tab bar on the left; tab views get `tabArea`, to the right of the panel.
`TabManager.layout(rect)` just applies that rect; it computes nothing. Panel width is a
parameter (`clampAgentPanelWidth`: min 300, max 50% of the window; default 380); drag-resize
is not built; collapse is the sidebar toggle below.

Inside the tab bar the strip starts at the panel's right edge: `window.ts`
adds `tabStripLeft` to the existing `tabbar:state` snapshot (during the panel slide a per-frame `tabbar:strip-left` also carries it);
`renderer.ts` writes it to the CSS var `--tab-strip-left`; the tab row's left
padding is `max(--controls-end, --tab-strip-left)`, where `--controls-end` is the sidebar toggle's right edge (after the macOS traffic lights); the address
row margin uses `--tab-strip-left`. The row stays a window drag region, so the part of
the bar above the panel is an empty draggable title area. Popup anchors (new
tab, browser tools) are tab-bar CSS px = window coords (tab bar at x=0): no
offset.

**Glass + islands.** `computeWindowLayout` gets
`islands: { gap: ISLAND_GAP (8), radius: ISLAND_RADIUS (12) }` (`layout.ts`, unit-tested):
the tab bar full width at the top (it
also holds the traffic lights); below it two rounded islands, the panel at `x = gap`, then
`gap`, then the tab area (active tab view + empty-state view), then `gap` to the right
edge and `gap` to the bottom edge. The panel island starts at the tab ROW height (38,
`tabRowHeight`) whatever the address row does; only the tab area starts below the address
row. Default 1440x900: panel `{x:8, y:38, w:380}`, tab area `{x:396, w:1036}` (y 38, or 79
with an address row). `tabStripLeft` = the tab area's left edge. Radius: `ISLAND_RADIUS`
(12) is set ONCE per view with `WebContentsView.setBorderRadius` (Electron 43) at creation
(panel, empty view, every tab view); `layout()` only places views. There is no window rim
view and no 1px edge (`WINDOW_EDGE` and `WindowLayout.rim` are gone).

*Glass.* macOS `vibrancy: "under-window"` + `visualEffectState: "active"` on the BaseWindow;
the tab bar view is `#00000000` and `tabbar.css` makes body/rows
transparent. Non-macOS: no vibrancy, `win.setBackgroundColor(GLASS_SOLID[theme])`. `tabbar.css` has plain selectors (one layout): a transparent body, tabs on the glass, the address row as the island top.

*Controls (match the ui ghost IconButton).* Nav buttons and the URL field (the island row) share tokens in `tokens.css`: the radius scale `--radius-control-xs|sm|(base)|lg|xl` = 6/8/9/10/12px by control height (20/24/28/32/36-40px; the ui's `rounded-control*`), `--btn-hover` = the ui `--secondary` in light and `--color-surface-hover` (#4a4a4a) in dark, disabled opacity 0.5. **Icon colors** (`--icon` / `--icon-subtle`, the glyph counterparts of `--text-active` / `--glass-text`): in light they are the menu icon gray `oklch(0.52 0 0)` (opaque / alpha 0.8, so idle icons on the glass keep about 3:1 contrast); in dark they equal `--text-active` / `--glass-text`. Nav buttons, the sidebar toggle, "+", the tab glyph and the close "x" use them, and so do History (the remove "x" on hover; idle it stays `--muted`) and Passwords (buttons, rows; Passwords has its own token block, not `tokens.css`, so it carries `--icon` / `--icon-secondary` copies, the light value pinned to `tokens.css` by `test/windowTheme.test.ts`); titles and the URL field keep the text tokens. The sidebar toggle and "+" sit on the glass like the tabs, so they keep `--glass-tab-hover`; like the nav buttons they use `--radius-control` (9px), the tabs keep 8px. Focus ring everywhere (tabs, close "x", "+", nav buttons, URL field, sidebar toggle, empty-start card): `outline: none; box-shadow: 0 0 0 2px var(--focus-ring)`, where `--focus-ring` = the ui `--ring` = the accent `#0d99ff` in both themes (a grey ring failed the 3:1 contrast rule). Header icons are pen-set icons (SidebarSimple, Plus, ArrowLeft, ArrowRight, ArrowClockwise), built at startup by `renderer.ts` from `glyphs.ts` into the empty `<button>`s of `tabbar.html`; the Browser tools "⋮" is the BOLD DotsThreeVertical, as in the ui (`tabbar.css` enlarges the dots: `[data-pen-icon^="Dots"][data-weight="bold"] circle { r: 1.35px }`). All 16px inline SVGs. Tooltips stay native `title` and the menus stay native (an HTML popup would be clipped to the tab bar view's height).

*Font.* The tab bar and the empty start use the system UI font, like the ui (its body is `system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`; on macOS both are SF). No font file is bundled. Sizes: tab labels 12px, URL field 14px, empty start 13px.

*Colours: one place each.* TS: `windowTheme.ts` (`ISLAND_BG` light `#ffffff` / dark
`#2a2a2a` = the ui's `--color-surface-panel`, `GLASS_SOLID`, `contentBackground`,
`FALLBACK_THEME`, `glassTint`). CSS: `tokens.css` (`--island-bg`, same values, pinned equal by
`test/windowTheme.test.ts`). Islands (panel, tab views,
empty view, address row) use the island colour, so in dark the chat and the tab island match.
The active
tab pill keeps its own translucent `--glass-tab-active` (unchanged).

*Address row.* Painted in the island colour as the top of the tab island: inset to the tab
area's x-range, rounded top corners, and it mirrors the agent chat header row of the ui
(pen-editor `ChatPanel` `OpenChatHeader`: `px-2 py-1.5 gap-1 border-b border-border-default`, 28px
icon buttons, title `text-sm text-text-primary` (regular weight)): height `ADDRESS_ROW_HEIGHT` = 41
(28 + 2*6 + 1px border; `layout.ts`, sent as `addressRowHeight` -> CSS `--address-row-height`),
padding 0 8px, gap 4px, `border-bottom: 1px solid var(--border)` (#e0e0e0 / #404040), URL text 14px/400, left-aligned right after the reload button (a normal flex item, `flex: 1`; the Browser tools button sits at the far end), in a field shaped like the nav buttons (28px high, `--radius-control`, `--btn-hover` fill on hover/focus)
in `--text-active`. Panel header and address row both start at the tab row height (38), so their
bottom borders share one line (y = 78). Gap and radius are NOT hardcoded in CSS: `layout.ts`
returns them (`gap`, `radius`), `window.ts` sends them on `tabbar:state` (`islandGap`,
`islandRadius`) and `renderer.ts` writes `--island-gap` / `--island-radius` (pinned by
`layout.test.ts`). The tab VIEW starts exactly below the row (`tabArea`): no page content is
hidden. A parent View's radius does not clip child WebContentsViews in Electron 43, so browser pages keep all-corner rounding; the page's rounded top corners show small wedges against the tail (which starts 1px below the row, `top: calc(100% + 1px)`, so it does not cover the border). The tail is painted in the ACTIVE browser page's own background, not `--island-bg` (dark wedges on a white page in dark theme): main runs a sampling script in the page after `dom-ready`/`did-finish-load`/`did-navigate-in-page` (NOT `did-navigate`: the new document is still empty and would flash white; the old colour is kept until dom-ready). The script reads `getComputedStyle` of `<html>`/`<body>` and converts the colour through a 1x1 canvas, because Chromium returns oklch()/lab()/color() in their authored space; both transparent -> Chromium's canvas (`rgb(18,18,18)` when `color-scheme` (CSS, else the `<meta name="color-scheme">` tag) is dark under a dark OS appearance, else white); failure -> `#ffffff` (`pageBackground.ts`) and sends it on `tabbar:tail`; the renderer sets `--tail-bg`. Blank and canvas tabs send null -> `--island-bg`.

*Theme and tint.* The app/OS appearance is NEVER changed (it is
app-wide and would flip `prefers-color-scheme` for browser tabs, isolated sessions and QA
runs). The vibrancy follows the OS; a plain `View` (`glassTintView`, bottom-most, macOS only,
no page/IPC) paints `glassTint(theme, osDark)` over it: `rgba(244,245,248,a)` light /
`rgba(28,28,30,a)` dark, `a = 0.35` when the theme matches the OS appearance and `0.85`
when it differs; re-applied on each `pushState` and on `nativeTheme` `updated`. The ui
ignores the OS (stored `ui-theme`, default light): fallback "light" (`FALLBACK_THEME`). The panel page paints its
theme as the class `dark` on `<html>`; its preload (`preload/agentPanel.ts`) reads it on
DOMContentLoaded and observes the class with a MutationObserver, sending `panel:theme`
("light" | "dark") on change (no polling). Main (`onPanelTheme`) accepts it only from the panel's
own webContents AND its own page (`isPanelDocument` on the sender frame), and the window chrome follows it (`resolveWindowTheme(panelTheme, FALLBACK_THEME)`): the panel's theme always wins. Trace and Settings pages share the panel's storage, so they paint the same theme; each reports its own (`tab:theme`, tab preload) only to colour its own view background. Vibrancy material stays `under-window` (`sidebar` renders
identically; `menu` ~3 levels darker; `header` near opaque); `screencapture -l` does not include
the blurred wallpaper, so that effect needs a real-screen check.

**Sidebar toggle.** A button right after the traffic lights (before the tab
strip) hides/shows the agent panel; also View > "Show/Hide Agent Panel" with
`CmdOrCtrl+Alt+B`.
State: `panelCollapsed` in `window.ts`, persisted in `agent-panel-settings.json` in userData
(`agentPanelSettings.ts`, like cursor-settings.json). Geometry: `agentPanelWidthFor(collapsed)`
-> 0; `computeWindowLayout` with `panelWidth: 0` in islands mode gives `panelVisible: false`,
`tabArea.x = gap` (left gap 8) and the panel view is `setVisible(false)` (hidden, not
destroyed: the chat keeps running and keeps its state). The strip then starts right after the
button (CSS `--controls-end`). `pushState` computes the layout BEFORE it builds the snapshot, so
`tabStripLeft` (and the island numbers) the tab bar gets always match what is applied; a resize
that moves the offset re-pushes (e2e checks the row padding / address row margin after toggling).
The toggle is animated (240ms, easeOutCubic). `src/main/panelAnimation.ts` is pure and tested: the
motion decision (`shellMotionEnabled(env SIDEFORM_LIGHT_NO_ANIMATIONS, reducedMotion)`), the maths
(`panelAnimationFrame`) and the state machine (`createPanelAnimator`: start / retarget from the CURRENT
progress / stop / `tick(now)` -> frame or done). `window.ts` only owns the `setInterval`
(`startPanelAnimation`) and applies the results. The panel keeps its full width and slides off to the left
while the tab area's left edge interpolates (right edge fixed); the panel is `setVisible(false)` only when
the collapse finishes (a frame's own `panelVisible`), and made visible at the start of an expand. The
expanded and collapsed layouts are computed ONCE per animation (again only if the active tab's kind
changes mid-flight), and each frame moves only the ACTIVE tab view (`TabManager.layoutActive`); one full
`tabs.layout` (all views) plus one `pushState` run when the slide finishes. `applyLayout` applies the
interpolated frame while the animator runs, so a mid-flight `pushState` never snaps it; a second toggle
retargets from the current progress; a window `resize` finishes it at once. ONE clock for views and strip:
on every frame main also sends the interpolated tab-area x over `tabbar:strip-left` and the renderer writes
`--tab-strip-left` from it (there are no CSS transitions on the strip padding / margin); a `tabbar:state`
push mid-slide carries the current interpolated `tabStripLeft`, the final value comes with the push at the
end. Opt-outs: OS reduced motion (`systemPreferences.getAnimationSettings().prefersReducedMotion`) and env
`SIDEFORM_LIGHT_NO_ANIMATIONS=1` both give the instant jump AND turn off the tab strip motion: `tabbar:state`
carries `motion: boolean` (the same decision) and `renderer.ts` skips its tab enter/exit/progress animations
when it is false. e2e polls until bounds settle (and polls the panel's visibility together with the bounds:
the last frames already round to the final x). Focus never goes to the hidden panel: `emptyView.ts` `resolveFocusTarget` sends it to the
placeholder or the active tab, and collapsing while the panel has focus hands it over
(`focusAfterCollapse`). IPC: `tabbar:toggle-panel` tabbar->main (sender-checked,
`fromOurTabbar`), state back on `tabbar:state` as `panelCollapsed`; the menu action
`toggleAgentPanel` is a local action. A tab opened by the agent never auto-expands a collapsed panel: only the user's toggle changes it.
Tests: `layout.test.ts`, `agentPanelSettings.test.ts`, `menu.test.ts`, `e2e/agent-panel-toggle.spec.ts`.

**Tab icons.** Every tab has a leading glyph keyed by `TabState.kind` in
`tabbar/renderer.ts` (one mapping of tab kind to pen icon name): trace "FilmStrip", Settings "Gear", Passwords "Key", History "ClockCounterClockwise", browser tabs
"Globe" ALWAYS, never the site favicon. **Icon set.** Every icon in the shell (tab bar, header buttons, address suggestions, History, Passwords) is a copy of the pen icon set (`src/tabbar/glyphs.ts`; the file still carries a few glyphs no page uses): 16x16 grid, outline strokes, `stroke-width` 1.25 kept at screen width by `vector-effect: non-scaling-stroke`, round caps and joins, `fill: none` (1.5 stroke at 22px and up: the Passwords hero tile and empty glyph set it in CSS). The one source is `src/tabbar/glyphs.ts`: strict-JSON `PEN_GLYPHS` (outline) and `PEN_GLYPHS_FILL` (the solid Globe, fixed mask id `pen-fill-mask-Globe`) mapping icon name to element trees, plus `penIcon(name, cls, weight)` (createElementNS, root attributes as the ui's `createIcon`) and `penMountSlots()` (swaps static `<span data-pen-slot="Name">` placeholders for the svg: History and Passwords use it, they have no sprite). Pages that draw icons load `glyphs.js` first (`../tabbar/glyphs.js` from history/passwords) and carry `[data-pen-icon] * { vector-effect: non-scaling-stroke }` in their CSS. Never hand-draw a glyph or add a path here: copy the markup of the pen icon (the ui carries the same set). The agent cursor arrow (`agentCursorIcon`) is an illustration, not an icon, and stays hand-drawn. The notices file `THIRD_PARTY_NOTICES.md` has no entries now. Just the glyph,
monochrome `currentColor`, no background square; the tab sets that color from `--icon` (active) / `--icon-subtle` (inactive), not from its title color (see Controls). The tab bar CSP has no `img-src`:
the tab bar draws no images. The agent's
cursor arrow replaces the icon while the agent drives a browser tab. Compact paddings, no
separators, the close "x" only on the active tab and on hover; it reserves no room in the row (absolutely positioned over the end of the title, which fades out under it with a mask).
Tab strip motion (`tabbar/renderer.ts`, `tabbar.css`): tabs are rendered keyed by id (elements are reused,
never rebuilt per `tabbar:state`). `TabState.loading` (via `TabViewHandle.onLoadingChanged`, pushed on change only) follows the MAIN-FRAME
document, not every resource (decision in `src/main/tabLoading.ts`, `window.ts` only feeds it raw events): the fill is OWNED by the
navigation that started it (its url, followed through `did-redirect-navigation`). It starts on a main-frame cross-document
`did-start-navigation` (a reload too; never a subframe, same-document or the commit gate's placeholder navigation, `commitGate.isPlaceholderNavigation()`)
and ends at the first of: main-frame `dom-ready` AFTER the owning navigation committed (`did-navigate`; the old document's or the
placeholder's dom-ready does not count), an idle `did-stop-loading`, a main-frame `did-fail-load` of the OWNING navigation (`validatedURL`, any code
including -3 aborted; a failure of an older navigation is ignored), `render-process-gone`. `createTabLoading` alone owns "reported on change only". A page whose subresource never completes (`webContents.isLoading()`
stays true) therefore does not hold the fill at 80%. It drives `span.tab-progress`: a fake-progress fill
behind the content, 0->80% over ~7s, then 100% in 180ms and a 220ms fade (Web Animations API). New tabs
animate in; a closed tab becomes a `.tab-ghost` (NOT `.tab`, so e2e `.tab` counts ignore it; aria-hidden,
inert) that collapses and is removed; ghost rules in `tabbar.css` use `:is(.tab, .tab-ghost)` so a closing
tab keeps its look. The first render never animates. The hidden `about:blank` placeholder of browser tabs never
shows the loading fill (the gate knows its navigation: `isPlaceholderNavigation()`). The strip follows the panel slide through `tabbar:strip-left` (see "Sidebar toggle"). All tab motion is off when
`tabbar:state` `motion` is false (env `SIDEFORM_LIGHT_NO_ANIMATIONS=1` or OS reduced motion) or under
`prefers-reduced-motion: reduce` in the tab bar page (the loading fill becomes a static full-width fill). The empty
view's fade is CSS-only (`empty.css`, `prefers-reduced-motion`) and ignores the env opt-out. The agent cursor stays static.
Reordering: a `.tab` can be dragged along X (pointer events + pointer capture in `renderer.ts`). A drag starts only after >= 4px of horizontal movement (and a quiet strip: no ghost or entering tab, else it stays armed and starts on a later move), so a click still activates on mousedown as before; `.close` and ghosts never start one, and a move with the button up ends a stale gesture. The dragged tab follows the pointer (translateX, clamped to the strip, `.dragging`), the others shift via transforms (150ms ease-out, none when motion is off). `pointercancel` or lost pointer capture cancel and send nothing. There is NO Escape or window-blur cancel on purpose: mousedown activates the tab and main then focuses the tab's page, so the tab bar has no keyboard focus and blurs right after pointerdown. A drop at another slot applies the DOM order at once and sends `tabbar:reorder` `{id, beforeId}` (`penTabbar.reorderTab`); `TabManager.moveTab` reorders the list (the snapshot order, background session tabs included) without touching activation or pins. The optimistic order is kept until a `tabbar:state` confirms it (or the id set changes; 3s safety timeout). A `tabbar:state` mid-drag updates titles/active state but defers DOM reordering until the drag ends. Ctrl+Tab cycles the list, so it follows the new order.

The panel is NOT a tab: not in `TabManager`, not in the tab bar. Its
`webPreferences` come from `secureWebPreferences` (`webPreferences.ts`, shared
with the tab bar and the tab views); its preload `src/preload/agentPanel.ts`
exposes only `window.penAgentPanel = { version: 3, browser, chats, traces, settings }`. Navigation
(`decidePanelNavigation`, `attachPanelNavigationPolicy` in `navigation.ts`):
same origin (the ui origin, see "The app://sideform protocol") AND the panel path or a subpath stays; any other
URL on the ui origin is denied; other http(s) origins go to the
system browser. Its background is theme-matched
like tab views (system theme at creation, tab-bar theme in `pushState`). It is
closed in the window's `closed` handler next to the tab bar view, after a chat flush (`flushThenClose`). Test:
`e2e/agent-layout.spec.ts` (set `AGENT_LAYOUT_SHOT=<png>` to save a composite
screenshot of the views).


**Settings tab (`TabKind` `"settings"`).** The ui's `/settings` page, a SINGLETON per window (`TabManager.openSettingsTab(section?, {focus})`, `findSettingsTab`). Sections: `appearance`, `model`, `memory`, `browser`, `mcp`, `schedules` (`SETTINGS_SECTIONS`, `isValidSettingsSection`; anything else is ignored and the tab still opens). Opened by the panel or a trace/Settings page over `settings:open` (`settingsOpen.ts`: `isPanel || isPageTab`), by File ▸ Settings… (`CmdOrCtrl+,`; in the app menu on macOS). An existing tab is never reloaded: a valid section goes to it over `settings:section` (`penDesktop.settings.onSection`). The page reads and writes the Browser switches through `penDesktop.browserSettings` (`browser-settings:get|set`, answered only to the top frame of a Settings tab on the settings page of the ui origin: `TabManager.isSettingsViewer` checks the view URL AND the sender frame URL). The only switch is `adBlock` (`{ adBlock: boolean }` in `browser-settings.json`; the `mcpBrowser` and `askAppAccess` keys of Desktop are gone and ignored in an old file). Appearance (theme) and Model (the user's own provider, `pen.byok.v1`: base URL, API key, model ids) are the ui's own localStorage, the shell never sees them; the panel and the Settings tab share the `app://sideform` origin, hence the same storage.

**Chat storage.** The agent panel's chats are kept on disk (`<userData>/chats/<id>.json`, `chats-dev` while a valid `SIDEFORM_LIGHT_UI_URL` is in effect, i.e. whenever the resolved ui origin is not `app://sideform` (`chatDirForUiOrigin`); `chatStore.ts`, newer-rev-wins, per-id serialization) so a panel reload or an app restart does not lose them. `chats:list|read|save|delete` are registered ONCE per process (`ensureChatIpc` in `window.ts`; removed on `will-quit`, not on window close) and answered only to the panel's own page (`chatIpc.ts` `isChatSender`: the webContents id must be a known panel — `panelSenders.ts` keeps an id valid for 10 s after `destroyed`, so a last save from a closing panel still lands — and the sender frame URL must be the panel page, or gone). The panel page defines `window.penChatsFlush()`; main runs it (`flushThenClose`, bounded 3 s) before closing the panel, and the quit hold (`quitFlush.ts` + `chatFlush.ts`) flushes every panel before `app.quit()` continues.

**Trace tabs (`TabKind` `"trace"`).** The ui's viewer for a recorded browse run, `<ui origin>/trace/<id>?src=local` (`resolveTraceTabUrl`). The panel stores a finished run over `traces:save` (`traceStore.ts`, `<userData>/browse-traces/<id>/trace.json` + frame files; panel only), opens its tab over `traces:open` (`traceOpen.ts`: panel only, no keyboard focus; an open tab for the id is activated instead), lists open trace tabs over `traces:list-tabs` and reads over `traces:read` (the panel, and a trace tab itself). Title follows the page title. A trace tab has the origin clamp (`attachNavigationPolicy`): other http(s) origins go to the system browser.

**Empty start (zero tabs).** With no active tab the window shows ONLY the agent panel and the empty-start view (`src/tabbar/empty.html`, preload `preload/empty.ts`): a headline and one card, "New browser tab". Its button sends `tabbar:new-browser` (the "+" button sends the same); the page also shows a note while only background session tabs remain. A browser tab created FOR THE AGENT while this view is showing becomes the active tab (so the work is visible): a session tab (`newTab(..., { forAgent: true })`, decided by `planNewTab`) without keyboard focus and without the address-bar auto-focus (`TabsSnapshot.activeQuiet`, honoured by `shouldFocusAddressBar`; set ONLY by the `planNewTab` quiet path, never by other `focus:false` activations such as trace/settings or a promoted `activate:false` tab); a shared agent tab with focus, as it always did. The view is shown and hidden by `planEmptyViewUpdate` (`emptyView.ts`); focus goes to the placeholder only when the PERSON closed the last tab, otherwise to the chat. When a QUIET activation (the agent session tab) hides the view while it held focus, or the panel is collapsed, focus goes to the visible agent panel, else to the new active tab (`decideQuietFocus`). Cmd/Ctrl+T is File ▸ New Browser Tab.

**Reveal in Finder.** A trace tab has a folder on disk: File ▸ Reveal in Finder (Show in Explorer / Show in Folder; enabled only while the active tab is a trace tab) and the tab's right-click menu (`tabbar:tab-menu`, native `buildTabContextMenuTemplate`) call `revealInFolder` (`revealInFolder.ts`; the target is `{kind: "trace", id}`, the id validated by `isValidTraceId`; file missing → the folder is opened). Right-clicking a tab does not activate it.

## Interface language

The shell is multilingual: `en` (default), `ru`, `de`, `it`, `fr`. **The ui is the source of truth** (its Language setting); `<html lang>` is the signal (`../CONTRACT.md` "Interface language").

- **Reporting.** `preload/agentPanel.ts` (`panel:language`) and `preload/tab.ts` (`tab:language`) observe the `lang` attribute next to their theme reporters and send the bare code, only a supported one and only when it changes. The static `<html lang="en">` of the ui's index.html is NOT reported on its own (tab.ts reads at DOMContentLoaded and on mutations only). These are channels, not members of `penAgentPanel` / `penDesktop`. Senders: `i18n/languageIpc.ts` (`isPanelLanguageSender`: panel webContents + panel page; `isTabLanguageSender`: top frame of a ui tab, ui origin), unit-tested.
- **State.** `src/main/i18n/`: `languages.ts` (`LANGUAGES`, `parseLanguage`, `detectLanguage(tags)`), `locales/{en,ru,de,it,fr}.ts` (flat `{ key: string }`; `en` defines the keys, the others are `Record<MessageKey, string>` so tsc fails on a missing or extra key), `index.ts` (`t(lang, key, params?)`, `{name}` placeholders), `pages.ts` (`pagePayload(lang, page)`: the keys of a page by prefix), `languageState.ts` (process-level state: persisted `<userData>/ui-language.json`, else `SIDEFORM_LIGHT_LANGUAGE`, else the system language; `set` ignores unsupported codes and repeats, persists, notifies), `languageInstance.ts` (`getLanguageState()`, created on first call like `getBrowserSettings`). `window.ts` subscribes per window: it rebuilds the menu and re-sends `shell:i18n` to every local page.
- **Strings in main** (`menu.ts`, `browserToolsMenu.ts`, `revealMenuLabel.ts`, `agentPanelMenuLabel`, `savePromptCopy`, `minimizedAgentNotice`, the clear-history dialog) take an optional `lang` argument that defaults to `en`; role items (Edit, View, Window, app menu) keep their roles and get explicit translated labels, except `services` and `togglefullscreen` (the OS changes their label by itself). Popups and dialogs read the language when they open. Main keeps English tab titles ("New Tab", "Trace", "Settings", "Passwords", "History": the agent reads them too); the tab bar shows them translated (`displayTitle`).
- **Delivery.** One channel, `shell:i18n` (main to a local page): `{ lang, strings }`, `strings` = only the keys of that page (prefixes in `pages.ts`: `tabbar.`, `empty.`, `omnibox.` + `time.`, `passwords.`, `history.`). Sent on the page's `did-finish-load` and on every change; the preloads of the tab bar, empty start, omnibox, Passwords and History pages expose `onI18n(cb)`. Renderers compile to plain scripts and cannot import: `src/tabbar/i18nClient.ts` is a global script (`penI18n`, loaded first by every page, also from `../tabbar/`). The HTML keeps English and carries `data-i18n` / `data-i18n-title` / `data-i18n-aria-label` / `data-i18n-placeholder` (the value is the key); dynamic text uses `penI18n.tr(key, englishFallback, params)` / `tn` (plural) and re-renders in `penI18n.onChange`. `set` also sets `<html lang>`. Dates use the language as the Intl locale (`en` keeps `en-GB` / `en-US` as before).
- **Adding a string.** Add the key to `locales/en.ts` and to the four other files (tsc fails otherwise), use it with the same English text as the fallback or in the markup; `test/i18n.test.ts` pins locale key sets, placeholders, plural categories, that every `data-i18n` key and `tr` fallback equals the English locale and that each page only uses its own prefixes.
- **e2e.** `e2e/userDataIsolation.ts` sets `SIDEFORM_LIGHT_LANGUAGE=en` for every launch (the machine's locale must not change the labels the specs assert); `e2e/language.spec.ts` sets the stub agent page's `<html lang>` and checks the tab bar, the empty start, the menu and persistence.

## MCP agent bridge

An external agent (Hermes Agent, Claude Code, Codex: any MCP client on this machine) gives a task to the RUNNING app, polls it, answers the agent's questions and reads the result. It is a task giver, not a remote control: no browser tools over MCP. Spec: `../docs/superpowers/specs/2026-11-15-mcp-agent-bridge-design.md`; wire shapes: `../CONTRACT.md` "MCP agent bridge". OFF by default; switched on in Settings > MCP.

- **Code** (`src/main/mcp/`, all Electron-free and unit-tested except the wiring): `httpServer.ts` + `jsonRpc.ts` + `auth.ts` (hand-rolled MCP over HTTP POST at `/mcp` on `127.0.0.1`, fixed port 47821; loopback remote-address check, constant-time bearer, Host pinning, any `Origin` rejected, 1 MB cap, post-listen errors never crash main, GET → 405), `tools.ts` (the ten tools, six task tools and four memory tools `memory_list|add|replace|remove`, which go to the panel as ops `memory-list` / `memory-apply` and from there to `POST /api/memory/operations`: manifest + dispatcher) with `toolInputs.ts` (validation, runs BEFORE the panel is asked) and `waitTask.ts` (`get_task` + `waitSeconds`), `panelBridge.ts` (request ids, 15 s reply timeout, one live panel, last registered wins), `settingsStore.ts` (`<userData>/mcp-bridge.json`), `handshake.ts` (`~/.sideform-light/mcp.json`), `service.ts` (lifecycle, serialized), `mcpSettingsIpc.ts`, `mcpPanelIpc.ts` (sender check).
- **Wiring.** `index.ts` creates ONE `PanelBridge` and ONE `McpService` per process (`start()` after ready only when enabled; `disposeSync()` on `will-quit`) and registers `mcp-settings:*` once. `window.ts` registers the window's panel on `mcp:panel-ready`, drops it on navigation / destroy / window close, and forwards `mcp:task-reply` / `mcp:task-changed` to the bridge after `isMcpPanelSender`. No decisions live there.
- **Security.** Port busy → status `error`, no random fallback (a static client config would silently break). The token (64 hex) is shown to the Settings page only; it never appears in a log, a status text or an MCP result. Closing the window or a panel reload makes the bridge answer "Sideform Light has no open window". Tasks are ordinary panel chats; the panel marks them `source: "mcp"` in the chat meta (`chatStore.ts`), and the task tools reach only those. The four memory tools are different on purpose: they give an MCP client read/write access to the agent memory that is injected into EVERY chat, not only MCP chats (no separate consent setting; the bridge being on and the token are the consent).
- **e2e** (`e2e/mcp-bridge.spec.ts`): the stub ui's agent page registers a fake `penAgentPanel.mcp.onRequest` handler with canned replies (`stubUi.ts`); the spec enables the bridge through `mcp-bridge.json` in its own userData dir, uses `SIDEFORM_LIGHT_MCP_PORT` (a free port) and `HOME` (a temp dir), and makes real HTTP calls.

## IPC channels

Channel names are plain strings; `test/ipcContract.test.ts` scans `src/` and pins every channel with its direction (and that every `ipcMain` listener is torn down again). Keep this table and that test in sync.

| Channel | Direction | Notes |
|---|---|---|
| `tabbar:state`, `tabbar:theme`, `tabbar:tail`, `tabbar:strip-left` | main → tab bar | snapshot, resolved theme, address-row tail colour, per-frame strip offset |
| `tabbar:new-browser`, `tabbar:tools-menu`, `tabbar:tab-menu`, `tabbar:activate`, `tabbar:close`, `tabbar:reorder`, `tabbar:toggle-panel`, `tabbar:navigate` | tab bar (and the empty start for `new-browser`) → main | sender-checked (`fromOurTabbar`) |
| `tabbar:omnibox-show`, `tabbar:omnibox-hide`, `history:remove-suggestion`, `history:suggest` | tab bar → main | address-bar suggestions |
| `tabbar:omnibox-picked`, `tabbar:omnibox-refresh`, `omnibox:render` | main → tab bar / popover | |
| `omnibox:pick`, `omnibox:remove`, `omnibox:open-history` | popover → main | |
| `panel:theme` | panel → main | the panel's theme; the window chrome follows it |
| `tab:theme` | trace/settings page → main | colours that tab's own view only |
| `panel:language` | panel → main | the ui language (`<html lang>`), panel webContents and panel page only |
| `tab:language` | trace/settings page → main | same, top frame of a ui tab on the ui origin only |
| `shell:i18n` | main → tab bar, empty start, omnibox popover, Passwords, History | `{ lang, strings }`: the page's own keys; on load and on every language change |
| `browser:command`, `browser:reveal-agent-tab` | panel → main | the ONLY browser owner is the panel |
| `passwords:list\|add\|update\|remove\|never-remove`, `passwords:theme`, `passwords:changed` | Passwords tab ↔ main | attached webContents only |
| `history:list\|remove\|clear\|open`, `history:theme`, `history:changed` | History tab ↔ main | |
| `settings:open` | panel / trace / settings → main | `settings:section` goes back to an open Settings page |
| `browser-settings:get`, `browser-settings:set` | Settings page → main | top frame of the Settings tab only |
| `mcp-settings:get`, `mcp-settings:set`, `mcp-settings:regenerate-token` | Settings page → main | same sender rule (`browserSettingsIpc.isSender`) |
| `schedules:list`, `schedules:save`, `schedules:remove`, `schedules:run-now` | Settings page → main | same sender rule; scheduled chats (`src/main/schedules/`: cron, store, scheduler, IPC), fires over the MCP panel bridge (`schedule-start`). Known limitation: if the panel answers a schedule-start after the 15 s bridge timeout, the run is recorded as failed and main loses its chat id |
| `schedules:changed` | main → Settings page | after any change or run |
| `schedules:panel-list`, `schedules:panel-create`, `schedules:panel-set-enabled`, `schedules:panel-remove` | agent panel → main | `penAgentPanel.schedules` (agent tools `schedule_list` / `schedule_create` / `schedule_set_enabled` / `schedule_delete`); panel sender only, `create` / `set-enabled` / `remove` are called after the person confirms the in-chat card |
| `mcp:panel-ready`, `mcp:task-reply`, `mcp:task-changed` | panel → main | panel webContents AND panel page only (`isMcpPanelSender`, the `chats:*` check without the vanished-frame allowance) |
| `mcp:task-request` | main → panel | `{ requestId, request }`, to the one registered panel |
| `chats:list\|read\|save\|delete` | panel → main | panel page only, process-level |
| `traces:save\|read\|open\|list-tabs` | panel (and trace tab for `read`) → main | |

Removed with the cut (the contract test fails if one comes back): every `canvas:*`, `canvases:*`, `doc:*`, `docs:*`, `workflow:*`, `workflows:*`, `auth:*`, `app-icon:*`, `logins:*`, `menu:command`, `empty:*`, `editor:*`, `tabbar:new`, `tabbar:new-doc`, `tabbar:new-menu`, `traces:list`.

## Testing

- Unit tests (`test/`, Vitest, plain Node, no Electron): every pure module has one. `localProtocol.test.ts` pins traversal safety, the host check, the SPA fallback, MIME types and the CSP (connect-src has no backend origin); `config.test.ts` pins the URL resolution; `ipcContract.test.ts` pins the channel table and the browser-command list.
- e2e (`e2e/`, Playwright `_electron`): a stub http server (`e2e/stubUi.ts`) plays the ui; the shell is pointed at it with `SIDEFORM_LIGHT_UI_URL`, so no `ui/dist` and no backend are needed. `npm run test:e2e` runs them all. The big `browser-tab.spec.ts` drives the built-in browser end to end through `window.penAgentPanel.browser`.
- Live checks against the real ui (`../ui/dist` bundled) are manual: `npm start` with the backend running locally.

## Detailed notes

Read the matching file before changing that area; its rules bind like the ones here:

- Browser tab the agent drives: `docs/agents/browser-tab.md`
- `applyFixture` / `releaseFixture`: `docs/agents/page-fixture.md`
- `assert`, failed requests, emulation: `docs/agents/qa-diagnostics.md`
- Passwords tab, save prompt, `fillLogin`: `docs/agents/saved-logins.md`
- Checkpoint journal: `docs/agents/checkpoint-journal.md`
- Isolated sessions: `docs/agents/isolated-sessions.md`

## Browser history (address-bar suggestions, History tab)

The built-in browser remembers pages like a real browser: the address field suggests them, a History tab lists them.

- **Store** — `src/main/browser/historyStore.ts` (pure, fs port injected, `test/historyStore.test.ts`). File `browser-history.json` in `userData` (shared by dev and prod, like the browser partition): `{ version: 1, entries: [{ url, title, visitCount, lastVisitedAt }] }`, one entry per URL (key = the URL with its hash removed, `historyKey`), capped at 5000 (oldest `lastVisitedAt` dropped). Writes are debounced (500 ms), tmp + rename, mode 0o600; a corrupt file loads as empty and is not overwritten until the next change. ONE store, created in `index.ts` and passed to every `createMainWindow` (`HistoryServices` in `window.ts`); `load()` runs in the background: every mutation made before it resolves (visit, title, remove, clear) is also queued and replayed IN ORDER onto the file's entries after the read, and no write is scheduled or made while it runs (a slow read can never truncate the file). `flush()` (async) runs on `before-quit`; `will-quit` calls `flushSync()` (`HistoryFs.writeSync`, tmp + rename, 0o600; cancels the debounce; no-op when clean or not loaded), the guarantee that the last visit survives a quit. `history:changed` is coalesced to one per 250 ms per History tab (first send at once, one trailing send).
- **What is recorded** — `window.ts` `createView`, `kind === "browser"` WITHOUT `sessionId`: `did-navigate` and main-frame `did-navigate-in-page` -> `recordVisit(url, Date.now())` (a burst under 1 s counts as one visit), `page-title-updated` -> `setTitle(currentUrl, title)`. An in-page navigation is recorded only when its history key (hash removed) differs from the tab's last recorded key (a hash-only change is not a visit). Pages the agent opens while it drives the browser are not recorded: nothing is recorded or titled while an agent browser command is in flight for the shared scope (`commandsInFlight.active(undefined)`); a navigation the user makes in that window is lost too. Never: isolated session tabs (`qa-*` partitions), non-http(s) urls (the hidden `about:blank` placeholder, the offline `file:` page), urls with `user:pass@`, urls over 2048 chars.
- **Ranking** — `src/main/browser/historySuggest.ts` (pure): empty query = newest 8; otherwise every whitespace token must be a substring of the title or of the URL without scheme and leading `www.`; score = host prefix (+100), URL prefix (+60), title word prefix (+20 per token), plus frecency `log2(1 + visitCount) * 10 / (1 + ageDays / 7)`; ties newest first. `inlineCompletion` completes the top item's host (the whole URL once the typed text has a `/`).
- **Omnibox popup** — a separate hidden `WebContentsView` per main window (`omniboxView` in `window.ts`: `preload/omnibox.js`, page `dist/omnibox/omnibox.html`, `#00000000` background, `attachLocalOnlyPolicy`; the card draws its own radius, so no `setBorderRadius`). A popup inside the tab bar view would be clipped to its height (same reason the menus are native). It is created with the other shell views at window creation, BEFORE the empty view, so `waitForShellViews` (which also waits for `omnibox.html`) guarantees it exists before any `app.evaluate`. The tab bar renderer owns the state (query, items, selection) and all keys (`src/tabbar/omnibox.ts` pure helpers); the popup only paints and reports clicks. `tabbar:omnibox-show` -> main validates, sizes it with `omniboxBounds` (`layout.ts`), re-adds it as the top-most child and sends `omnibox:render`. It hides on `tabbar:omnibox-hide`, window resize/blur, an active tab change (`pushState`), an empty list and a non-browser active tab. A pick navigates the ACTIVE browser tab (`decideBrowserNavigation`), tells the tab bar (`tabbar:omnibox-picked`) and focuses the page. A remove deletes the entry, focuses the tab bar back and sends `tabbar:omnibox-refresh`; the tab bar cancels its 150 ms close timer, restores the typed text and caret and re-runs the query that produced the shown list (empty for Recent). The field is reset to the tab url only when that timer actually closes the popover. Inline completion applies only with the caret at the end of the field; `pushState` re-sends `omnibox:render` only when the theme changed. "Show all history" opens the History tab.
- **History tab** — `TabKind` `"history"`, a SINGLETON per window like Passwords (`TabManager.openHistoryTab({focus:true})`, `findHistoryTab`). Opened by File ▸ History… (a local action: macOS `Cmd+Y`; Windows/Linux `Ctrl+H`, because `Ctrl+Y` is Redo in the Edit menu), the Browser tools "⋮" menu ("Show History") and the popup footer. Loads the LOCAL page `dist/history/history.html` with `preload/history.js` (`window.penHistory`), not the tab preload; `attachLocalOnlyPolicy`. Title fixed "History", no address row, not a page tab. Page `src/history/` (plain script, CSP `default-src 'none'`, tokens from `../tabbar/tokens.css`): search, rows grouped by day, remove per row, "Clear history…" (native `dialog.showMessageBox` on the owning window, Cancel default). A row click opens the url in a NEW user browser tab (activated, focused). Service `src/main/historyService.ts` (pure, ports injected, like `passwordsService.ts`).
- **Tests** — `historyStore`, `historySuggest`, `historyService`, `historySuggestIpc`, `omniboxIpc`, `omnibox` (tab bar key helpers) unit tests; `tabManager.test.ts` ("history tab"), `menu.test.ts`, `browserToolsMenu.test.ts`, `ipcContract.test.ts`; `e2e/browser-history.spec.ts`.

## Ad and tracker blocking

The built-in browser filters ads and trackers, ON by default (setting `adBlock`).

- **Library** — `@ghostery/adblocker-electron` (2.x). `ElectronBlocker.fromPrebuiltAdsAndTracking(net.fetch, caching)` builds the engine from the prebuilt EasyList + EasyPrivacy based lists. The list download uses Electron's `net.fetch` (Chromium networking: system proxy/PAC and the OS certificate store), NOT Node's global `fetch`; `index.ts` wires it in, `adBlock.ts` stays Electron-free (`create` is injected). The serialized engine is cached in `adblock-engine.bin` in `userData` (a missing or corrupt cache is ignored and rewritten). A cache file older than 7 days (mtime) is not read: the engine is built from the network, and if that fails the old cache is used (`loadAdBlockEngine`, fs and clock injected). **Each build attempt is cut off after 30 s** (`ENGINE_LOAD_TIMEOUT_MS`, `withTimeout`), so a hung network settles the load (and the manager's `loading` flag) as a failure; a hung refresh of a stale cache falls back to the old cache. The package is `require()`d lazily after `ready` (`requireRestoringEnv`: importing it sets `ELECTRON_DISABLE_SECURITY_WARNINGS`, which is restored right after). The load runs in the background (`createEngineManager`), only while blocking is on; until it is loaded nothing is blocked.
- **Retry and logging** — a failed load leaves the browser unfiltered and is retried after 10 min, then 30 min, then every 60 min (`ENGINE_RETRY_DELAYS_MS`), on the next time blocking is enabled or from an unref'd timer (only while blocking is on). Only the FIRST failure of a failure streak is logged (one line, `[adblock] ...: reason`); a success ends the streak, the next failure logs again.
- **Refresh while running** — while blocking is on, every 24 h (unref'd timer, `ENGINE_REFRESH_CHECK_MS`) the manager asks `isAdBlockCacheStale` (the cache file's age: a rebuild rewrites it). Older than 7 days: the engine is rebuilt from the network in the background (`loadAdBlockEngine({refresh: true})`: no cache read, no fallback) and swapped in with `setEngine` on success; on failure the old engine stays (the failure is logged under the same once-per-streak rule) and the next check is 24 h later.
- **Network only** — only `session.webRequest.onBeforeRequest` is registered. `enableBlockingInSession` is NEVER called: it registers a preload script and IPC handlers into pages, and browser tabs must stay preload-free (the security boundary, see "Built-in browser tab"). So there are no cosmetic filters. A main-frame document request (`resourceType` `mainFrame`) is never blocked, only subresources.
- **Shared partition only** — `persist:penbrowser`. NOT the isolated QA partitions `qa-*` (a QA run must see the page as the site serves it) and NOT the default (ui) session. Electron keeps one `onBeforeRequest` listener per session; the Fetch routing for fixtures uses CDP `Fetch`, not `webRequest`, so they do not collide.
- **Setting** — `browser-settings.json` in `userData` (`browserSettings.ts`, `{adBlock: true}`; a missing/corrupt file or a wrong type falls back to the default per field; keys of removed settings in an older file are ignored). `store.set` writes the file FIRST: if the write fails it returns `null`, the in-memory value is unchanged and nobody is notified; the IPC answers `{error:"Could not save the setting."}` (the Settings page reverts the switch on `{error}`). ONE store per process, created in `index.ts`; `onChange` registers (`adBlock` on) or unregisters (`onBeforeRequest(null)`) the listener at once. Decisions in `src/main/browser/adBlock.ts` (`createAdBlockController`, Electron session injected). Changed from the Settings page over `browser-settings:*`.
- **Fixtures** — while a PageFixture is applied on the SHARED browser (any window), the request listener passes EVERY request (`shouldBypass`): a fixture may mock a URL a filter list would cancel before CDP Fetch sees it. Each window lends a probe `{fixtureSince, releasing}` to the app-level `FixtureBypassRegistry` (`createFixtureBypassRegistry`, created in `index.ts`, passed to `createMainWindow`): `fixtureSince` is when `FixtureOwners` saw the `applyFixture` start (`activeSince()`), `releasing` is true while any shared release (explicit or orphan, `releaseSharedFixture`) is in flight. **A fixture counts for at most 15 minutes since its apply started** (`FIXTURE_BYPASS_MAX_MS`, injected clock): a shared fixture that is never released must not switch blocking off for the rest of the session; a release in flight always counts. The probe is removed when the window has closed AND the releases that the close started have finished (`awaitSettled`, 30 s at most), so an in-flight orphan release is still covered. So QA asserts on the shared browser see the page filtered when no fixture is applied, and unfiltered during one; isolated `qa-*` sessions are never filtered.
- **`SIDEFORM_LIGHT_NO_ADBLOCK=1`** — skips engine loading entirely (nothing fetched, nothing cached; `isAdBlockDisabledByEnv`, `config.ts`; `1`/`true`/`on`/`yes`). `e2e/userDataIsolation.ts` sets it for every Playwright launch (all three configs), so e2e never hits the network for filter lists.
- **QA diagnostics** — a blocked request arrives as `Network.loadingFailed` with `net::ERR_BLOCKED_BY_CLIENT`; `failedRequests.ts` skips it (like `canceled`), so a blocked tracker is not a page failure.
- **Tests** — `adBlock`, `browserSettings`, `browserSettingsIpc`, `failedRequests`, `config` ("isSettingsPageOn"), `preloadTab`, `ipcContract`.
