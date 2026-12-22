> Moved from `app/CLAUDE.md`. A section named in quotes that is not here is in that file or in another file of this folder.

## Built-in browser tab

> **Controller moved to a package.** `BrowserController`, the injected page
> scripts, key parsing, `decideBrowserNavigation` and `BrowserTabInfo` come from
> `@sideform/browser-agent/controller` (runtime dependency, pinned in `package.json`). Minor bumps are breaking in 0.x. Their design notes and fix history
> are in the package: `browser-agent/docs/controller-notes.md` (path mapping in
> its header). This repo keeps the Electron side, described below: `window.ts`
> (`BrowserTarget`/`BrowserPageHandle` over `WebContentsView`), `navigation.ts`,
> `browser/permissions.ts`, `tabManager.ts`, IPC and e2e. The package is
> ESM-only; the CommonJS main process loads it with `require()` (Electron 43 /
> Node 24), types via its `typesVersions`.

The `"browser"` `TabKind` (`tabManager.ts`) — a real browser tab the agent can drive on the open web.

**Agent-activity icon.** While the agent drives a browser tab, the tab strip
shows the agent's cursor arrow before that tab's title (blue on the active
tab, pale grey on an inactive one, no animation; page tabs never). Only
page-driving `browser:command`s count (`isAgentPageCommand` in
`src/main/agentActivity.ts`: not journal/checkpoint/`releaseFixture`, not
`tabs` `list`, not unknown commands). `window.ts` calls `begin(tabId)`/`end(tabId)` on the
pure per-tab tracker (`createTabAgentActivity`) with the tab the command
started on, and `pulse(tabId)` on the tab it landed on if that differs
(`tabs new`/`switch`, popups). Each tab has its own in-flight count and holds
"working" for `AGENT_ACTIVITY_IDLE_MS` (4s) so the icon does not flicker while
the LLM thinks between steps, so parallel isolated sessions light their own
tabs and one finishing never clears another's; a session with no tab yet marks
nothing. `TabManager.setAgentTabWorking` turns this into
`TabsSnapshot.agentTabIds`: the marked tabs that are still live browser tabs.
There is no fallback: closing a tab clears its icon, and user tab switches
do not move it until the next agent command. It rides on `tabbar:state` (no
extra IPC channel). The renderer draws the same arrow geometry as the in-page
cursor from `@sideform/browser-agent`, plus a visually hidden "Agent is
working" label.

**Awake agent tabs.** A `WebContentsView` with `setVisible(false)` gets
`document.visibilityState = "hidden"`: `requestAnimationFrame` never fires,
timers run at 1/s and `capturePage` returns an empty image. Sites that hydrate
on rAF then hang and agent screenshots fail. So `TabManager` gives each tab a
view mode (`resolveViewMode`): `shown` (the active tab), `awake` (a browser tab
the agent drove, not active) or `hidden`. An awake view stays visible but sits at
the BOTTOM of the window's view z-order (`setViewMode` in `window.ts`'s handle,
`addChildView(view, 0)`), under the active tab with the same bounds and radius,
so it is fully covered and never shows. It renders at full speed. Going back to
`shown` re-adds it on top. A tab that was never awake is never reordered.
`layoutActive` moves awake tabs too. A second `createTabAgentActivity` in
`window.ts` (`AGENT_AWAKE_HOLD_MS` = 60 s, called in the same places as the icon
tracker) feeds `TabManager.setAgentTabAwake`; the 60 s hold covers the LLM
thinking between steps. Awake is not tab-bar state: no snapshot is emitted.
`index.ts` also sets the Chromium switch `disable-backgrounding-occluded-windows`
(before ready), so a window covered by another app's window keeps rendering. Cost:
the ui pages also render while covered; they are static, so the idle
cost is small. A MINIMIZED window cannot be fixed: Chromium always hides it. On
`minimize`, if a tab is awake, the main window shows one Notification ("The
agent's browser tab is paused") telling the person to open the window. Awake
also lasts through the 60 s hold after the agent finished, so the text never
claims the agent is running. A handle without `setViewMode` (test fakes) cannot
go under the active tab, so there an awake tab stays hidden.

A browser tab's `WebContentsView` is constructed with
`partition: "persist:penbrowser"` — its own session, separate from the ui
pages' (the default session) — and **no preload at all**: `contextIsolation`/`sandbox` are
on as usual, but there is nothing exposing a bridge to it. That
dedicated partition is the whole security boundary: the ui's storage is
never in it, and whatever the user logs into inside the browser tab is
exactly what the agent can reach, nothing more.
The partition also has no chrome to ever reveal or revoke a granted
permission, so `index.ts` calls `denyAllPermissions` (`browser/permissions.ts`)
on it exactly once, at startup, after `app.whenReady()` — deny-by-default
`setPermissionRequestHandler`/`setPermissionCheckHandler`, since Electron
grants permission requests by default and would otherwise silently hand any
browsed page geolocation, notifications, clipboard-read, or media devices.
(The default session, which the ui pages use, is locked down the same way
by `restrictPermissions` with one exception, `clipboard-sanitized-write`.)
A browser tab's title/url/back-forward state comes from real
navigation events (`did-navigate`, `did-navigate-in-page`,
`page-title-updated`) that `window.ts` wires into
`TabViewHandle.onNavigationStateChanged` — wired by `TabManager.newTab()`
only for `kind: "browser"`.

The `browser:command` `ipcMain.handle` in `window.ts` checks the sender
against `isBrowserOwner` (`orphanRelease.ts`): the agent panel's
webContents id is the only owner (its preload, `preload/agentPanel.ts`, carries the
one browser bridge; `test/preloadBrowserBridge.test.ts` pins its shape). The trace/settings pages
(`preload/tab.ts`) have no browser bridge at all.

Ownership of the SHARED browser's fixture is per sender, like the journal:
`src/main/fixtureOwners.ts` records which webContents (the panel)
applied it and its token. The owner is recorded when `applyFixture` STARTS (pending): a sender that reloads, crashes or closes mid-apply marks the in-flight fixture, and `finishApply` hands back the release (also when the sender is no longer a live browser owner). The panel's reload/crash/window close releases only a
fixture it owns.
The panel's orphans (fixture, journals, isolated sessions) are released on
`render-process-gone` and on a COMMITTED main-frame navigation (`did-frame-navigate`, `isMainFrame` passed to `isOrphaningEvent`),
never on `did-start-navigation`, which also fires for navigations the panel policy
denies, 204s and downloads (`isOrphaningEvent`, `orphanRelease.ts`).

Popups (`target="_blank"`, `window.open`) inside a browser tab open as a new
browser tab, rather than escaping to the system browser via `shell.openExternal`
(unlike the ui pages' `attachNavigationPolicy`: origin clamp, everything else external).
They are real child windows: `navigation.ts`'s `attachBrowserTabPolicy` returns
`{ action: "allow", createWindow, outlivesOpener: true, overrideBrowserWindowOptions }`
(NOT `deny` + a separate `loadURL`: an unrelated WebContents has no `window.opener`, so
"Sign in with Google" / OAuth popups, which answer through `opener.postMessage` and poll
`popup.closed`, never reached the page, and a `null` from `window.open` made them retry
= two tabs). `createWindow` hands Electron's own child contents (`options.webContents`)
to `window.ts` (`BrowserPopupHost.open`), which adopts it as a normal browser tab:
`TabManager.newTab("browser", session, { adopt })` -> `createView(kind, session, adopt)` ->
`new WebContentsView({ webContents })`, with all the usual browser-tab wiring (history,
ad block, CDP, titles, session rules; the placeholder document is NOT loaded, Chromium
loads the popup's URL). Security: the child inherits the opener's session (so a session
tab's popup stays in that session) and `overrideBrowserWindowOptions` forces
`secureWebPreferences()` (no preload, sandbox, contextIsolation, no Node); never widen it.
`decideBrowserPopup` allows http(s) plus the exact `about:blank` (`window.open()` before
the script navigates it); every other scheme is denied. `canOpen()` drops a popup of a
closing session. `window.close()` in the popup destroys its contents; `window.ts` listens
for `destroyed` and calls `tabs.closePopupTab(popupId, openerTabId)`: like `closeTab`, but the agent's
pin (if it was the popup) and the shown tab (if the popup was active; never a session tab) go back to the
opener instead of the left neighbour (the handle's `destroy` skips `close()` on already-destroyed contents).
A throw inside `createWindow` is caught (the guest contents is closed). An `about:blank` popup counts as committed for the commit gate. The popup outlives its closed opener, like Chrome.
`e2e/browser-popup-opener.spec.ts` pins one tab per call, `opener.postMessage`,
`popup.closed`, close and hardening.
**`open` resolves at DOM-ready, not at full load.** `webContents.loadURL()`'s
own promise only resolves at `did-finish-load` — every subresource,
including ads/trackers/video on a heavy commercial page, which routinely
exceeds `BROWSER_COMMAND_TIMEOUT_MS` (20s) even though the page has been
usable for most of that wait. `BrowserPageHandle.onceDomReady()`
(`TabViewHandle.onceDomReady()` in `window.ts`, a one-shot listener on
`webContents`'s `dom-ready` event) is armed **before** `loadURL()` is
called — arming it after risks missing an event that can fire while
`loadURL()` is still synchronously setting up the navigation — and raced
against the `loadURL()` promise. If the full load settles first (a fast
page, or a genuine navigation error before the DOM ever became ready), that
result is trusted outright, a rejection surfacing as `{ error }` exactly as
before this fix. If DOM-ready wins, the page gets a short, bounded grace
period (`OPEN_LOAD_GRACE_MS`, 1500ms — well under the command timeout) to
finish the full load too, so the common fast page still reports
`loaded: true`; if the grace period expires first, the command returns with
`loaded: false` instead. The result's new `loaded: boolean` field is the
only way a caller can tell which case happened — `get_screenshot` or
`browse_find_images` immediately after a `loaded: false` open should expect
a page that's still filling in. `loadURL()`'s own promise is *always*
awaited internally (via a `.then` that converts a rejection into a resolved
value) regardless of which branch is taken, so a load failure or success
that settles after `open` has already returned can never surface as an
unhandled rejection — it's simply too late to change the `loaded` value
already reported.

Page scripts and a load that never ends. Electron's own
`webContents.executeJavaScript` (and `executeJavaScriptInIsolatedWorld`) defer
running until the page *stops* loading (electron/electron#5183): normally a
feature (no script runs on the outgoing or the not yet committed document while
a navigation is pending, and the result serialization is the one every command
was built on), but on a page with one subresource that never completes (seen on
avito.ru behind its anti-bot check) every `snapshot`/`read`/`act` would time out.
So the default route stays `webContents.executeJavaScript`, and only a "stuck"
tab takes another one. The decision is the pure `src/main/scriptRoute.ts`
(`pickScriptRoute`): a browser tab showing a real document (not the placeholder),
whose main-frame navigation is finished (`tabLoading.ts` idle: committed AND
dom-ready, or failed/stopped), while `webContents.isLoading()` is still true.
`window.ts` only wires it (`runPageScript`; the handle's `executeJavaScript`, the
tail-colour sample and `getUaBrands` go through it):
- stuck: `webContents.mainFrame.executeJavaScript` (no gate) raced against
  `STUCK_SCRIPT_TIMEOUT_MS` (10 s, "Frame script timed out after ..."); no live
  frame rejects with "Frame no longer exists.".
- isolated world, stuck: CDP (`isolatedEval.ts`: `Page.createIsolatedWorld` +
  `Runtime.evaluate` with that context id, no `Runtime.enable`, the `CdpSend` type of
  `loginCapture.ts`), frame id and context id cached per main-frame document and
  dropped on a main-frame `Page.frameNavigated`. It sends on the tab's debugger
  directly, not through `sendGated`: the document is committed by definition there.
- everything else: unchanged Electron calls. The agent panel's own flush script
  (`pagePort`) keeps `webContents.executeJavaScript` too.

Accepted trade-off of the stuck route: `WebFrameMain.executeJavaScript`
serializes differently from `webContents.executeJavaScript` (an `undefined`-valued
key, `NaN` and `Infinity` are dropped, `Date` arrives as a number, a typed array
as `{}`, `undefined` inside an array becomes `null`). The controller's scripts
return plain JSON, so this is the price of not timing out after 20 s on every
command. `e2e/browser-hanging-load.spec.ts` pins it (`<img src="/hang">`: open,
snapshot, read, perform by index, annotated screenshot all answer in well under
5 s while `isLoading()` is still true).
The address row (a second, 32px-tall row inside the *existing* tab-bar
`WebContentsView` — no new view, no new preload) is shown only while the
active tab is a browser tab; `window.ts`'s `layout()` re-runs on every
`tabbar:state` push (not just on window resize) since the active tab's kind
can change without one. Its back/forward/reload/url controls send
`tabbar:navigate` (sender-checked against the tab-bar view, like
`tabbar:new`/`tabbar:activate`/`tabbar:close`). Typed input is normalized by
`normalizeTypedUrl` in `src/tabbar/urlNormalization.ts` — its own file
(loaded as a second plain `<script src>` before `renderer.js`, same
no-import/export global-script constraint as `renderer.ts`, so its
functions are testable in isolation) — into a navigable URL: whitespace in
the input always means a search query (routed to a Pinterest search),
otherwise it is parsed as a URL (`https://` prepended if there's no
scheme) and falls back to search if that fails or the parsed host has no
dot. A submission that still can't be normalized into an `http(s)` URL
(`isNavigableUrl`, also in that file) leaves the input showing its prior
value with a `.invalid` CSS class instead of silently doing nothing. The
input also resyncs to the tab's latest known url on blur — while focused,
incoming `tabbar:state` pushes don't overwrite it (so as not to clobber
mid-typing), but nothing used to catch it up afterwards, leaving it stale
indefinitely if a state change (e.g. an agent-driven `browse_open`) landed
while the user had the address bar focused. When the active tab's url goes from empty to non-empty and the user has not typed
(`userEditingUrl` false), `renderer.ts` also blurs the input (`shouldBlurAddressBar`, `urlNormalization.ts`, unit-tested), so a tab
that was auto-focused and then navigated by the agent does not stay focused and grey.

**A fresh, empty-URL browser tab becoming active auto-focuses the address
bar**, the way every real browser does on a new tab — File ▸ New Browser Tab
used to produce a tab titled "New Tab" with a visible but unfocused,
completely empty address row and a blank content area, with nothing at all
inviting input (the placeholder "Search or enter address" only helps once
the field is actually focused). The decision lives in `tabManager.ts`'s pure,
exported, unit-tested `shouldFocusAddressBar(previous, next)` — true only
when the *newly* active tab is a browser tab with an empty url (keyed off
"the active tab id changed since the previous push", not just "kind browser,
url empty", so the frequent non-activation pushes — title changes,
navigation-state changes, resizes — never steal focus
from whatever the user is doing). `window.ts`'s `pushState` tracks the prior
snapshot itself, calls the predicate, and folds the result into the existing
`tabbar:state` snapshot as `focusAddressBar` rather than adding a new IPC
channel. Two halves, both required, since the tab bar is its own
`WebContentsView`: `window.ts` focuses `tabbarView.webContents` itself
(OS-level — without this, focusing an input inside the tab bar's own DOM
does nothing for where keystrokes actually go), and `renderer.ts` focuses
and selects `#url-input` when it sees `focusAddressBar` on the pushed state.

This auto-focus interacts with the blur-resync anti-clobber guard above in a
way worth knowing: being merely *focused* is no longer by itself enough to
suppress `onState`'s writes into `#url-input` — only an actual `input` event
(`userEditingUrl` in `renderer.ts`) does. The auto-focus on a brand-new blank
tab fires with no keystroke at all, and if focus alone suppressed syncing, a
subsequent agent-driven `browse_open` navigating that same tab would never
un-suppress it (nothing ever blurs the field in that flow), permanently
wedging the address bar on `""` even once the tab had actually navigated.

**`SIDEFORM_LIGHT_USER_DATA_DIR`** overrides Electron's `userData` directory
(`config.ts`'s `resolveUserDataDir`, applied in `index.ts` via
`app.setPath("userData", …)` before `app.ready`; empty = unset).
`e2e/userDataIsolation.ts` (called from all three Playwright configs) sets it to
a temp dir that is fresh per Playwright RUN and shared by that run's launches
(every spec spreads `process.env` into its `electron.launch` env) — enough to
keep a developer's saved cursor settings out of e2e. `e2e/globalTeardown.ts`
deletes the dir afterwards (only one the helper created; an explicitly set
`SIDEFORM_LIGHT_USER_DATA_DIR` is left alone).
**Storage identity.** The app name is `Sideform Light` (`DISPLAY_APP_NAME`, `config.ts`), set with `app.setName` BEFORE ready in `index.ts`: Chromium takes the safeStorage Keychain item name (`"Sideform Light Safe Storage"`) from the name at ready and ignores later `setName` calls. `userData` is `<appData>/Sideform Light` (explicit `app.setPath`), so Light never shares a directory, a Keychain item or a saved-logins file with Sideform Desktop. `index.ts` also takes `app.requestSingleInstanceLock()` (a second launch quits and focuses the existing window). If the key ever does not match, the credentials file is kept untouched: `list()` still shows the entries, `findForOrigin` returns `undecryptable`, and re-saving a login re-encrypts just that entry.
**`tabs({ action, tabId?, url? })`.** `list` returns every open browser tab
(`{ tabId, url, title, current }[]`) plus which one is current; `switch`
makes a given tab the agent's current tab (and activates it in the strip);
`close` closes a *browser* tab only — a non-browser tab id, or an id that isn't
currently open, is a clean error, never a wrong-kind-of-tab close; `new`
opens a fresh browser tab, optionally loading a URL with `open`'s http(s)-only
semantics. Backed by four **optional** `BrowserTarget` methods
(`listPages`/`selectPage`/`closePage`/`newPage`) — `tabs()` reports "not
supported" up front if any is missing (window.ts always implements all four
together, over `TabManager.listBrowserTabs()`/`activate()`/`closeTab()`/
`newTab()`), rather than failing action-by-action.

**`TabManager.agentBrowserTabId`.** Which browser tab (by `TabManager`'s own
sequential id) the agent is currently driving. `browserHandle()` prefers this
tab while it's still a live browser tab, falling back to the pre-existing
"active if browser, else most-recently-created browser tab" rule otherwise.
Fixes upstream jev-ultrafast #61 ("the agent sticks to the old tab"): a popup
opened from a browser tab (`window.ts`'s `attachBrowserTabPolicy` `open` host callback)
sets this to the new tab, so the very next browser command targets it even
before the user has looked at the strip; `tabs({action:"switch"|"new"})`
also set it. Cleared when
the tab it points at closes — `browserHandle()`'s own fallback rule already
covers "no explicit agent tab."

Review finding 4: `TabManager.activate(id)` — the path a user-initiated
tab-strip click goes through (`window.ts`'s `tabbar:activate` IPC handler) —
now also repoints `agentBrowserTabId` to `id` when the newly-activated tab is
a browser tab: **the agent follows the user's focus.** Before this,
`browserHandle()` kept preferring a stale `agentBrowserTabId` even after the
user had switched the tab strip to a different browser tab, so the next
browser command silently acted on the tab the user had left, not the one
they were looking at. Deliberately *not* folded into the private `setActive`
helper every *automatic* activation already routes through (a fresh tab, the
active tab closing, a popup's own activation via `newTab`) — see finding 7
immediately below, which needs a popup's activation to *not* by itself
repoint the agent.

Review finding 7: a popup's target now matters. `window.ts`'s
`attachBrowserTabPolicy` host `open` callback fires per browser tab (one closure per
`createView` call), so before this fix *any* browser tab's popup — even one
the agent wasn't driving — repointed `agentBrowserTabId` to the new tab,
letting a tab the user had open on the side steal the agent from whatever it
was doing. The callback now compares `tabs.browserHandle()?.getWebContentsId()`
against its own tab's id first: only a popup opened by the tab the agent is
*currently* driving sets `agentBrowserTabId` to the new tab (fixing #61, as
before); a popup from any other browser tab still opens (and, unchanged,
still becomes the *active* tab in the strip via `newTab`'s own `setActive`
call) but the agent does not follow it. This is what makes finding 4's
`activate()` change safe to add: a popup's automatic activation goes through
the private `setActive` path, not the public `activate()`, so it never
triggers "the agent follows the user's focus" on its own — only an explicit,
genuinely user-driven tab-strip click does.
**CDP session per browser tab.** `window.ts` attaches
`webContents.debugger` (protocol version `"1.3"`) once, at tab creation, only
for `kind === "browser"` — never for page tabs, which have no reason to
need trusted input events or dialog interception. `Page.enable` is sent
immediately after a successful attach. Attach failure (most commonly: real
DevTools already attached to this tab) degrades gracefully and locally:
`sendCdp`/`drainDialogs` are left `undefined` on that tab's handle, so
`press`/`hover` report a clear `{ error: "…requires a CDP session…" }` and
dialogs on that tab simply aren't auto-handled — nothing else in this bridge
depends on the session existing. `sendCdp`/`drainDialogs` are
**optional** members of both `BrowserPageHandle` (`controller.ts`, the
Electron-free interface `BrowserController` is tested against) and
`TabViewHandle` (`tabManager.ts`) — structurally identical on both sides, the
same pattern `isVisible?`/`onceDomReady` already established. The debugger is
detached in the tab's own `destroy()`, guarded by whether attach actually
succeeded.

`press`'s `Input.dispatchKeyEvent` and `hover`'s `Input.dispatchMouseEvent`
are **trusted, OS-level input events** — unlike a page-script
`el.dispatchEvent(...)`, which a real app's `keydown` handler can (and
routinely does) ignore via `event.isTrusted`, and which never triggers the
browser's own `:hover` CSS pseudo-class at all. This is the whole reason
`press`/`hover` exist as CDP-backed actions instead of two more page scripts
like `CLICK_JS`/`TYPE_JS`.

**Dialog policy.** `Page.javascriptDialogOpening` (received via the same
`webContents.debugger.on("message", …)` listener) is auto-handled per the
design doc's policy — `alert`/`beforeunload` → `Page.handleJavaScriptDialog`
with `accept: true` (there is no meaningful "no" to either), `confirm`/
`prompt` → `accept: false` (never agree to something on the user's behalf).
Every **auto-handled** dialog is pushed onto a per-tab queue (`{ type,
message }`, message trimmed to 200 chars, capped at `DIALOG_QUEUE_CAP` (10)
— oldest dropped first, so a crashed/stuck agent loop that never drains it
can't grow this unboundedly) that `drainDialogs()` empties.

Review finding 3: auto-handling only ever applies **while an agent browser
command is actually in flight.** `window.ts` keeps a window-scoped `ScopeCounter`
(`commandsInFlight`, per scope: the shared browser or one isolated session),
incremented/decremented around the whole command dispatch (`try`/
`finally` so a throwing command can't leave it stuck above zero);
`Page.javascriptDialogOpening`'s handler checks `commandsInFlight.active(<the
tab's own scope>)` — a session command never auto-answers a dialog in a tab the
user browses — and, outside a command, returns without calling
`Page.handleJavaScriptDialog` or queuing anything at all — the user sees and
answers that dialog themselves, the same as in any other browser. Before
this fix, *any* JS dialog on a browser tab — including one the user
triggered themselves by typing a URL or clicking a link with no agent
command running — was silently accepted/dismissed on their behalf, with no
way to ever see or answer it.
**Third-pass review findings.** (a) The address row's back/forward/reload/
URL entry drives `TabManager.activeBrowserHandle()` — the tab it is showing —
never `browserHandle()`, which prefers the agent's pinned (possibly hidden)
tab. (b) The pre-command dialog sweep touches only the agent's current tab
(`currentBrowserTabId()`); a dialog in a tab the user is browsing by hand is
theirs to answer, and auto-accepting a "Leave site?" would lose their input.
This refines second-pass item 1 below. (c) A command that TIMES OUT keeps
running (a promise can't be cancelled), so `BrowserController` records it as
`overrun` and the next queued command waits for that work to settle, bounded
by `OVERRUN_GRACE_MS` (10 s) — otherwise a late click or a late
`REMOVE_MARKS_JS` lands inside the next command's before/after captures.
**Unit vs. e2e split.** The unit suite (`test/browserController.test.ts`)
stubs `executeJavaScript` and a fake `sendCdp` that records every `Input.*`
call, covering the trusted/fallback branch selection, the hidden-target
error, and scroll-container argument plumbing — it cannot prove a click is
*genuinely* trusted, that a synthetic click never fires `pointerdown`, or
that `Input.insertText` fires a real `beforeinput` (React's own signal that
a change came from a real input event, not a scripted one). Those three —
plus a real inner-scroll container — are e2e-only, against a real DOM served
by `e2e/browser-tab.spec.ts`'s own stub HTTP server (`/wave2` fixture).
A child frame's own `executeJavaScript` is not gated on the load ending (the
gate of electron/electron#5183 is on `webContents`, see "Built-in browser tab"),
but a frame that never answers must not hang a
whole `snapshot`/`read`/`findImages` call — every per-frame script call
(`executeScriptInFrame`) is raced against `FRAME_SCRIPT_TIMEOUT_MS` (1.5s,
enforced both in `window.ts`'s own `executeJavaScriptInFrame` and again in
`controller.ts`'s wrapper), and a timed-out or rejecting frame is simply
skipped — the command still succeeds with whatever it already had. This bit
concretely with `checkBotWall` below (a *top-document* script, not a frame
one) before it got its own short, independent timeout — see that section.
