> Moved from `app/CLAUDE.md`. A section named in quotes that is not here is in that file or in another file of this folder.

## Saved logins (Passwords tab, save prompt, `fillLogin`)

The browsing subagent can sign in to a site with a login the user saved in
the built-in browser, without the password ever reaching the model (the agent's
tool schema lives in the backend).

- **Store** — `src/main/browser/credentialStore.ts`, pure and Electron-free
  (cipher and fs injected, like `cursorSettings.ts`). File
  `browser-credentials.json` in `userData`:
  `{ version: 1, entries: [{ id, origin, username, label, password, lastUsedAt? }], never: [host] }`,
  `password` = base64 of `safeStorage.encryptString`. `origin` is normalized
  `scheme://host[:port]` (http/https, lowercase host, no leading `www.`,
  default port dropped; a bare host typed in the Passwords tab means
  https) and matched strictly on scheme + host + port: no subdomain or
  eTLD+1 matching. The `never` list stays hostname-only. The parser accepts
  only this shape (entries without a normalized `origin` are dropped; no
  migration, unreleased). A file that is not valid JSON or has another
  `version` reads as empty and is renamed to
  `browser-credentials.json.bad-<timestamp>` before the first write (kept;
  one log line without content; if the rename fails the write is refused with
  a fixed error). The same set-aside happens when the file has ANY invalid
  entry (or a malformed `never`/`entries` field): the valid entries stay
  usable in memory, the original is kept as `.bad-<ts>` before the first
  write. Only ENOENT on read means "no file"; any other read error (EACCES,
  EIO...) counts as unreadable too (nothing overwrites it). A set-aside rename
  that fails with ENOENT (the file vanished) counts as done and the write
  proceeds. ONE instance, created in `index.ts` (app
  level, like the saved logins) and passed into every `createMainWindow`
  together with the save-prompt state and the Passwords service
  (`LoginServices` in `window.ts`).
- **`browser:command` → `fillLogin`** — `src/main/browser/fillLogin.ts` (pure;
  controller `snapshot`/`perform`/`act`, store and current-URL reader
  injected). Reads the agent tab's URL (http/https only), finds the entry for
  that exact origin (scheme, host, port), takes a fresh snapshot, types into
  the top document's fields only (elements with a `frame` are skipped, so a
  login is never typed into an iframe), then optionally presses Enter via
  `act({action:"press"})`. Field picking uses only what a snapshot element
  really carries (the snapshot has no input `type` for text fields and no
  `autocomplete`; `inputType` exists for checkbox/radio only): `tag`, `ops`
  (a username field offers both `TYPE_TEXT` and `CLICK`), `role`, `options`/
  `expanded`/`checked` (not a plain field), `label`. The origin is re-checked
  before AND after every `perform`, so a mid-fill navigation to another origin
  stops the fill (no further typing, no submit; the fixed error is returned).
  **Known limit:** a cross-origin navigation that lands during the cursor
  animation inside `perform`, before its `insertText`, cannot be fully
  prevented from this layer: the keystrokes of that one call go to whatever
  page is focused then. The re-checks shrink the window to one call; closing
  it needs a check inside the controller, between the animation and the
  insert. The result is ONLY `{ ok, origin, label, filled, submitted, url?, retried?,
  sessionEstablished?, note?, stillOnSignInPage? }` or `{ ok:false, error }`
  with fixed messages; controller results/errors are never passed through.
  There is no wait before the first snapshot. After typing, a second snapshot
  checks that the fields still hold text (a field the app cleared on late
  hydration is typed again once; if the re-read fails or a picked field is
  missing, one fresh snapshot is taken, and if that fails too Enter is NOT
  pressed: `ok`, `submitted:false`). After Enter the page is watched for 3 s;
  a fallback click on the submit button follows only if nothing changed.
  At most TWO submits per call: the first (Enter, maybe the click) and ONE
  retry (retype BOTH fields + Enter only, `retried:true`). The retry runs when
  the form had a password field, the pre-submit ids were confirmed, and the
  watch saw NO reaction: no URL change, no pending load (`isLoading` dep), the
  same form fingerprint at every poll (snapshot elements' tag/label/role/
  disabled/ops plus the snapshot's visible `text`; values, focus and `hasValue`
  are excluded, so a disabled or relabelled button, a new element or a new
  error text counts as a reaction; the act's own `changed` flag does not, it also
  fires for focus moves), the page stayed readable. A cleared password with an unchanged fingerprint is a hydration
  reset, not a reaction. Accepted risks: a wrong password can be submitted twice
  per call, and an XHR response that changes nothing visible within the window
  can cause a second submit; an error message the snapshot text cannot see (shadow
  DOM, out of the viewport, past 6000 chars) is not detected as a reaction. A
  password field that appears after typing (identifier-first form) is typed once
  before Enter; a form whose password was not typed is never retried. Navigation
  and success compare origin + path only (a query or hash change is neither). `url` is origin + path only, with the
  saved username (and an email's local part of 3+ chars) redacted to "…"
  from the path AND the host labels; common names are over-redacted on purpose.
- **Save prompt** — `src/main/browser/loginCapture.ts`. On each main-frame
  `Page.frameNavigated` of a browser tab's existing CDP session, main creates
  an isolated world (`Page.createIsolatedWorld`, name `penLoginCapture`), adds
  the binding to THAT context id (`Runtime.addBinding` with
  `executionContextId`) and runs the script there (a per-tab generation counter
  makes a late result for an older document, from `install()` or an earlier
  `frameNavigated`, discard itself, so it can never overwrite the current
  context id); page scripts cannot see
  the world, the script or the binding. NO `Runtime.enable` (a known
  automation fingerprint; the console-error capture avoids CDP `Runtime` for
  the same reason). Verified on Electron 43: a binding added BY NAME
  (`executionContextName`) plus `addScriptToEvaluateOnNewDocument` yields no
  working binding without `Runtime.enable`, while an explicit-context binding
  does, and `Runtime.bindingCalled` is delivered anyway. CDP commands on a
  tab that has not navigated yet are only answered after its first commit, so
  never `await` them before `loadURL()` (deadlock); `install()` covers the
  first document, `frameNavigated` every later one. The script runs in the
  top frame only, reacts to trusted clicks/Enter and to `submit` with a user
  activation, de-duplicates within 2 s, never captures a form with two or
  more password fields (change-password / sign-up), and is idempotent per
  world. It sends `{ username, password, origin: location.origin }` read at
  submit time. Per tab (`loginCapture.forTab()`), main accepts a binding event
  only if its `executionContextId` equals the isolated-world context it
  created for the tab's current document (the id is cleared on every
  main-frame navigation), and files the login under the payload origin, not
  the tab's later URL. It does not ask at once (a typo is "submitted" too):
  the capture is held in memory and the prompt appears only if a main-frame
  (`Page.frameNavigated`) or same-document (`Page.navigatedWithinDocument`,
  counted for the TOP frame only: its `frameId` must equal the tracked top
  frame id) navigation follows within `HOLD_MS` (5 s); otherwise it is dropped.
  A navigation alone is not success (a wrong password POSTs and reloads the
  login page): once the new document is ready (the check waits for
  `DOMContentLoaded`, bounded by `SETTLE_MS` = 3 s, then asks anyway) the
  isolated world is asked for a visible `input[type=password]` in the top
  document; if one is visible the capture is dropped with no prompt
  (`decideAfterNavigation`, pure); an unanswerable check prompts. For an
  existing entry with another password ("Update password?") the default and
  cancel button is "Not Now". `decideSavePrompt` (pure) skips on never-list,
  identical entry, no encryption, or a prompt already open (one flag for the
  whole app). If the debugger attach
  failed, the feature is off for that tab. `e2e/saved-logins.spec.ts` drives
  it end to end with the native dialog stubbed.
- **Doc pages and logins** — the `@` mention picker of the Markdown pages uses `logins:list` / `logins:add` (see "IPC channels"; rule 4 below states the exception). They are separate from `passwords:*`, which stay Passwords-tab only. Code: `loginsIpc.ts` (pure, `test/loginsIpc.test.ts`), `passwordsApi.listSummaries` / `precheckAdd`, `TabManager.isDocViewer`, wiring in `passwordsService.ts` and `window.ts`.
- **Passwords tab** — `TabKind` `"passwords"`, a SINGLETON per window opened by File ▸ Passwords… (a local action; `TabManager.openPasswordsTab({focus:true})`, like the Settings tab). The tab loads the LOCAL page `dist/passwords/passwords.html` (`loadFile` in `window.ts` `createView`; `TabManager` never calls `loadURL` for it) with `preload/passwords.js` only (NOT `preload/tab.ts`, never a ui URL), `contextIsolation`/`sandbox`, `attachLocalOnlyPolicy`. Title fixed "Passwords", tab icon pen "Key" (like every tab icon), no address row. It is not a page tab (`isPageTab` is false: `settings:open` refuses it), and gets no browser wiring (it shows the window's resolved theme). Tabs are not persisted, so there is no restore path. Service `src/main/passwordsService.ts` (pure, Electron ports injected, `test/passwordsService.test.ts`), `src/passwords/` (plain-script renderer like the tab bar; CSP `default-src 'none'`), `src/preload/passwords.ts`,
  request handling in `browser/passwordsApi.ts`. Site icons are neutral (a
  globe, or the site's icon through `<img>`; CSP adds `img-src data:` only).
  Icons never come from the Passwords tab: `window.ts` listens to
  `page-favicon-updated` on browser tabs and `browser/faviconCache.ts` (pure,
  fs and fetch injected) downloads the FIRST favicon through the
  `persist:penbrowser` session (http/https, image types only, 64 KB, 3 s) for
  origins that have a saved login, keeping data URLs per origin in
  `browser-favicons.json` (200 entries). Each icon is stored with the favicon URL it came from: a page that later
  reports another URL is refetched, a failed fetch of a URL is retried after
  10 minutes (not for the whole run). The icon of an origin goes when its last
  login is removed (`passwordsApi.remove`) and icons of origins without a login
  are filtered out on load. `passwords:list` adds an optional `icon` per entry;
  an icon seen before the login was saved is fetched in the background on the
  next `list`, and every stored icon (that one or one from
  `page-favicon-updated` while the tab is open) sends `passwords:changed`,
  so the row icons update without a manual refresh. The data-URL pattern for icons
  is a single copy, `isIconDataUrl` in `src/passwords/helpers.ts` (main
  `require`s it; the renderer, a plain script, uses it as a global).
  `passwords:add` answers `{ ok:false, exists:true, id }` when a login for the
  same normalized origin + username exists, and replaces its password only
  when the payload carries `replace: true` (the New login form shows an inline
  warning and a "Replace" button first). A save reply that arrives after its
  form was discarded or replaced only refreshes the list data. Copy on encryption is platform-specific (`api.isMac`). 
  In `window.ts`'s debugger `message` handler the login binding
  (`isLoginBindingCall`) is consumed FIRST and returns, before the
  `cdpEventListeners` fan-out: the password-bearing payload reaches nothing
  else (`test/loginBindingRouting.test.ts` pins the order).

Security rules (breaking one is a bug even when the feature works):
1. A password exists as plaintext only in the main process and inside the
   `text` of one `perform` call. Never in a tool result, error, log line,
   IPC reply, window title, dialog text or analytics event. Captured
   passwords live in memory until the user answers the prompt.
   The checkpoint journal records typed text, so `fillLogin` registers the
   password (never the username) via `registerTypedSecret` and
   `captureCheckpoint` is scrubbed in main (see "Checkpoint journal").
   The same hook calls `controller.addSecretValues([password], { origin })`
   for the tab's exact origin and its www / bare-domain twin:
   the controller then replaces the value with `[secret]` in every result and
   error, hides any field of that origin holding it (snapshot, screenshots,
   capture, assert) and marks a typed step with it secret in the trace.
   `teardownSession` calls `clearSecretValues()` after the tabs are gone; the
   window's shared controller clears them when the agent panel reloads or
   crashes (`releasePanelOrphans`). The controller ignores values under 4
   characters: such a password is not hidden.
2. `passwords:list` returns origin, username, label — never a password. The
   renderer sends a password in (`passwords:add` and `passwords:update`) and never gets it back; both answer `{ ok: true, id }` with the saved entry id only.
3. Fill only into a page whose normalized origin (scheme, host, port)
   equals the entry's, top frame only.
4. A page must not trigger the save flow by itself or read the store: the
   binding exists in the isolated world only, and the script needs trusted
   input or a user activation. The renderer-side store is not reachable
   from any page (no preload on browser tabs). **No exception:** no ui page can list or add logins; only the
   Passwords tab (its own preload and `passwords:*` channels, attached
   webContents only) reaches the store.
5. `fillLogin` returns fixed error strings; do not forward controller text.
