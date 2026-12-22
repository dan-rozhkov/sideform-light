> Moved from `app/CLAUDE.md`. A section named in quotes that is not here is in that file or in another file of this folder.

## Isolated sessions (`browser.isolated(id)` / `browser.closeSession(id)`)

A private browser per QA run so several run at once
without sharing cookies, tabs, fixtures or mocks. The shared browser
(`browser.*` without `isolated`) is unchanged.

- **API** (`src/preload/agentPanel.ts`): `browser.isolated(id)` returns the same methods
  as `browser`, each call adding `session: id` to the `browser:command` payload
  (contextBridge proxies the returned object, e2e-verified). `isolated(undefined)`
  still sends the key, so main rejects it: a lost id never falls back to the
  shared browser. `browser.closeSession(id)` sends `{command: "closeSession", session}`.
- **Every decision is pure** in `src/main/browserSessions.ts` (`window.ts` only
  adapts Electron): id pattern `^[A-Za-z0-9_-]{1,64}$` (key present with a bad
  value is an error, key absent is shared); `planSessionCommand` (what a command
  gets given the session's state: unknown command, foreign, missing, closed,
  live); `PartitionPool`; `BrowserSessions` (ownership, in-flight tracking,
  tombstones, orphan lookup); `ScopeCounter`.
- **Which commands create.** Only `open`, `tabs` with `action: "new"`,
  `applyFixture`, `startJournal`. Any other command on a missing session →
  `{error: "no such browser session"}`; `releaseFixture`/`clearActEmulation`/`stopJournal`/
  `captureCheckpoint` answer naturally (`{ok:true}`, `{ok:true}`, `false`, `{ok:false,error}`
  with the shared `ERR_NO_JOURNAL`). Unknown commands never create. Validation
  happens before any partition is taken.
- **Tombstones.** `closeSession` (also for an id that never existed or is still
  waiting for a slot) remembers the id (tombstones are keyed by (owner panel, id), so one
  owner's close never blocks another owner's id, and are dropped when the owner is
  destroyed, not on reload; cap 10 000, oldest evicted;
  a creation still waiting for a slot is cancelled by the close): every later command →
  `{error: "browser session closed"}` (cleanup commands keep their natural
  answers). A closed id is never recreated; run ids are unique per run.
- **Partition pool (app-global, all windows).** 6 slots `qa-0`..`qa-5`, memory
  only (no `persist:`); `denyAllPermissions` once per slot. A session takes a free
  slot; on close the partition is wiped (`clearStorageData` + `clearCache`) and
  only then the slot returns. Cap = pool size. With no free slot the creating
  command waits FIFO up to 60 s (`SIDEFORM_LIGHT_SESSION_SLOT_WAIT_MS` overrides, for
  tests), then `{error: ERR_TOO_MANY_SESSIONS} ("too many parallel browser sessions: all browser slots stayed busy for 60 s; ...", readable by the model; the call never hangs past SLOT_WAIT_MS)`.
- **Cookie seeding (regular agent runs only).** `browser.isolated(id, { seedCookies: true })` (the ui passes it
  for a `browse_agent` call that is not QA and has no `resume`; absent/false = a clean session, QA's default;
  `parseSeedCookies` rejects a non-boolean) makes the session start with a COPY of the shared profile's
  (`persist:penbrowser`) cookies, so a user logged in in a normal tab is logged in for the agent. Only cookies
  (memory only; localStorage/IndexedDB are not copied; wiped with the slot at the end; nothing flows back).
  `src/main/browser/cookieCopy.ts` (pure `toSetDetails`: host-only stays host-only, `domain` only for domain cookies, `__Host-`/`__Secure-`
  handled, expired skipped; `copyCookies`: allSettled, bounded 3 s, logs counts never values). It runs as the `ready`
  step of `BrowserSessions.acquire` after the slot is prepared: while it runs the session counts as `pending`
  (every command, including the creator's own `open`, waits), so the first navigation already carries the cookies.
  Teardown awaits a still-running copy before the wipe. Electron 43 `Cookie` has no `partitionKey`: partitioned
  (CHIPS) cookies are not exposed by `cookies.get`, so they are not copied. A `fresh` fixture still clears the
  session's own copy. Tests: `test/cookieCopy.test.ts`, `e2e/browser-sessions.spec.ts`.
- **MCP tasks and schedules are seeded too (intended).** Seeding applies to EVERY non-QA run, including chats started over the MCP bridge and scheduled chats: an MCP task or a schedule run can act with the user's browser logins. Do not gate it.
- **Late copy is harmless.** `startCookieCopy` returns `{ done, wait, cancel }`: the creator waits at most 3 s (`wait`), and `acquire` bounds the whole `ready` step at 5 s (`READY_TIMEOUT_MS`), but the work is not abandoned: teardown calls `cancel()` (no further `set` starts) and awaits `done` BEFORE the wipe, so no write lands after it. The seed/no-seed choice is `planSessionReady` (pure). A checkpoint of a seeded run holds the user's real cookies, so it is flagged `seeded` and can never be resumed (ui).
- **Per-session state:** its own `BrowserController` (built by the same
  `makeController` factory as the shared one), `BrowserTarget`, `FetchRouter`
  (a mock never touches another session or the shared tabs) and `JournalOwners`
  (the shared journal guard is skipped). `fresh` clears only that partition.
- **Pending creation counts as existing.** A command arriving while the session is
  still being created waits for it (`stateOf` → `pending`). A throwing create
  releases the slot and gives the creator and every waiter `{error: "could not
  create browser session"}`.
- **One command list.** `src/main/browserCommands.ts` (`BROWSER_COMMANDS`,
  `PAGE_DRIVING_COMMANDS`) feeds the session planner and the agent-activity icon;
  `test/ipcContract.test.ts` pins the `window.ts` dispatch switch and the preload
  to it.
- **Tab scoping.** `TabEntry.session` + a `scope` argument on every browser-tab
  lookup in `TabManager` (undefined = shared). A scope never sees another
  scope's tabs and the agent pin is per scope, so the shared agent cannot drive a
  session tab and vice versa. A popup of a session tab opens in the same session and is loaded through ITS OWN
  handle (it is a background tab, so the active tab is the user's own). `tabs switch` in a session only repoints that session's agent tab (no
  activate/focus). A user click or tab-cycle on a session tab does not repoint the
  session's agent tab (only shared tabs follow the user's focus). Closing the active
  tab never auto-activates a session tab: with only session tabs left the window
  stays at zero active tabs (the empty start shows). Exception: a session tab the agent
  creates while there is NO active tab (the empty start shows) becomes the active tab
  (`planNewTab`; see "Background tabs"); it is pinned and scoped like any session tab, and closing it falls back as usual.
- **Background tabs.** A session tab does not become active while ANOTHER tab is active
  and never gets address-bar focus; the active view keeps focus. It opens `setVisible(false)`.
  Exception (decided): when the window has NO active tab (the empty start is showing), the
  session tab the agent creates becomes the active tab: `shown`, laid out, address row, but with no
  keyboard focus (the agent panel keeps it; if the empty view or a collapsed panel held it, see "Empty start") and no address-bar auto-focus. A SHARED agent tab activates with focus
  as it always did (a page without focus leaves a native `<select>` popup hanging the next command). Later session tabs
  stay background while one is active; a person's click on another tab works as before. While the agent
  drives it, it is awake: visible but under the active tab (see "Awake agent tabs"),
  so it renders and screenshots. After the 60 s hold it hides again. The user clicks
  it to watch. Shared tabs behave as before.
  Limit: on Linux a never-shown view MAY not paint, so `screenshot` of a
  session tab may answer `Screenshot capture failed (empty image).` (`capturePage`
  `stayHidden` does not help). It depends on the Chromium build / compositor, so
  e2e accepts either that exact error or a JPEG on Linux (it flipped on CI on
  2026-10-18 with no change in the screenshot path). macOS always captures it
  and e2e requires the image there.
- **Saved logins work (fill only):** `fillLogin` runs in a session against that
  session's agent tab (`tabs.browserHandle(sessionId)`), so parallel runs can sign
  in under different saved accounts of one site: `label` picks the account by
  label, else by username (case-insensitive; the "unknown label" reply lists
  labels only, never usernames). Save-password capture and the favicon cache are
  still not installed on session tabs. (Changed 2026-10-17; it used to answer
  `saved logins are not available in an isolated session`.)
- **Ownership:** a session belongs to the sender that created it (the agent panel); any other
  sender gets `{error}`.
- **Close** (idempotent; a second `closeSession` returns the SAME promise, resolved
  when teardown finished; `BrowserSessions.close`): the owner is checked first (a
  non-owner closes and tombstones nothing), then tombstone → wait for in-flight
  commands (30 s) → if still running, close the session's tabs FIRST (unblocks stuck
  commands) and wait once more (30 s) → release fixture, stop journal, close tabs and
  wait until every session webContents is really destroyed → `closeAllConnections`,
  `clearStorageData`, `clearCache`, `clearAuthCache`, `clearHostResolverCache`, then
  verify `ses.cookies.get({})` is empty → return the slot. Commands still stuck after
  the second wait, a failed wipe step, a leftover cookie or a failed destroy
  **quarantine the slot** for the rest of the app run (logged); the session itself is
  dropped from the registry (controller and router freed) and does not count in `size`.
  A quarantined partition name is never handed out again, but the pool keeps its capacity:
  `PartitionPool.retire` puts a NEVER-USED in-memory partition (`qa-6`, `qa-7`, …) in its
  place (at most `MAX_SLOT_REPLACEMENTS` = 64 per app run, then the pool shrinks, logged).
  Without this, six "cookies left after the wipe" quarantines over two days emptied the pool
  (2026-11-28: every new run waited 60 s, then `ERR_TOO_MANY_SESSIONS`). The pool tracks leased
  slots, so a slot is released or retired at most once.
  A slot whose deny-all permission policy threw (`SlotUnusableError`) is quarantined
  too: the policy is marked only after it worked. Once closing, a command or popup can
  no longer open a tab for the session (`requireLiveSession`). Orphans (owner
  committed main-frame navigation, `render-process-gone`, destroy) close all the owner's
  sessions, including ones still waiting for a slot (the waiter leaves the pool queue
  and the creating command gets `browser session closed`), next to `releaseFixture`.
- Tests: `test/browserSessions.test.ts`, the scope/background blocks in
  `test/tabManager.test.ts`, `createTabAgentActivity` in `test/agentActivity.test.ts`,
  the `isolated` block in `test/preloadTab.test.ts`, the command check in
  `test/ipcContract.test.ts`, and `e2e/browser-sessions.spec.ts`.

**e2e launch helper.** The window starts with zero tabs and the agent panel loads `/agent` from the stub ui (`e2e/stubUi.ts`, an http server standing in for `ui/dist`; the specs point `SIDEFORM_LIGHT_UI_URL` at it, so no `ui/dist` is needed). Specs that drive the browser launch with `launchShell` (`e2e/launch.ts`: waits for the shell views and the panel page, returns it as `shell.agentPage`); they call `agentPage.evaluate(() => window.penAgentPanel.browser…)`. Specs about the empty start use `electron.launch` directly. `npm run test:e2e` builds with `SIDEFORM_LIGHT_SKIP_UI=1` (see `copy-static`).

**Do not run main-process code (`app.evaluate`) while main may be creating views.** Node's inspector runs an evaluate as a V8 interrupt, in the middle of synchronous main code. If it lands while main constructs a `WebContentsView` (the shell views at launch, or a tab just requested), Electron 43 dies with SIGSEGV, and Playwright reports only "Target page, context or browser has been closed" at the next call. That was the "random test fails at launch" CI flake (2026-10-20, Linux container under load: 10 SIGSEGV in 270 browser-tab tests, every one inside the tab bar's `new WebContentsView`; 0 in 540 after the fix, and 3 full suites green). Rules:
  - After `electron.launch`, call `waitForShellViews(app)` (`e2e/launch.ts`) before any `app.evaluate`. It waits on Playwright's page list and "window" events (CDP, no main-process code) for the tab bar, the empty start and the omnibox popover, returns the tab bar page, and rejects at once if the app exits. `launchShell` does this.
  - Drive the UI from the renderer where you can (`tabbar.evaluate(() => penTabbar.newTab())`), and wait for the new page's "window" event before the next `app.evaluate`.
  - `reportCrashes(app)` prints `Electron pid=… crashed with SIGSEGV`; `launchShell` calls it.
  - Reproduce Linux-only issues in `mcr.microsoft.com/playwright:v1.64.1-noble` with `xvfb-run -a` (run three containers at once: the load makes timing flakes show up).
