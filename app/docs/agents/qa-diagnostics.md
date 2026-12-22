> Moved from `app/CLAUDE.md`. A section named in quotes that is not here is in that file or in another file of this folder.

## QA diagnostics (`assert`, failed requests, emulation bookkeeping)

- `browser:command` `assert` calls `BrowserController.assert(args)` (read-only
  checks; `@sideform/browser-agent` v0.2.22). It is page-driving, so isolated
  sessions get it through `BROWSER_COMMANDS`.
- Failed requests: `src/main/failedRequests.ts` (pure) records
  `Network.responseReceived` status >= 400 and `Network.loadingFailed` (not
  canceled) from the tab's debugger messages as `<METHOD> <status|error>
  <origin><pathname>` (no query/hash, ring of 50). The handle's
  `drainFailedRequests` is a getter that is `undefined` while the debugger is
  detached, so a check never passes on a tab that cannot see the network.
- `clearDiagnostics()` empties the console-error and failed-request buffers at
  `applyFixture` and at a run boundary (`src/main/runBoundary.ts`: the first
  command of a scope, or the first after 5 minutes idle), so failures from
  before a run do not count in it.
- `src/main/agentEmulation.ts` (pure) tracks which tabs an agent fixture
  emulated (device metrics or UA, seen through the agent's `sendCdp` during
  apply) per `fixtureToken`. A matching release resets the Browser tools
  Viewport radio of those tabs only. The menu itself sends through
  `sendCdpDirect`, so the user's own viewport is never taken for a fixture's.
- **`Emulation.*` before the first commit crashes Electron 43** (main process
  SIGSEGV, EXC_BAD_ACCESS at 0x0). A browser tab that never committed a
  document must not receive it. `src/main/commitGate.ts` (pure, unit-tested)
  plus `sendGated` in `window.ts`. Rules, each learned from a race:
  - `ensure()` ONLY WAITS (for a navigation EVENT, never a CDP reply:
    deadlock). It never loads anything; loading on demand cancelled a
    navigation its caller had just started. The hidden `about:blank`
    placeholder is loaded in two places only: at creation of a browser tab
    (`startPlaceholderIfIdle`, ~100 ms after creation and only if the tab has not started a navigation by then: an immediate load raced `open`'s loadURL, and a committed about:blank makes Playwright report the page early; not awaited; `handle.loadURL` waits out an in-flight placeholder because Electron resolves a superseding `loadURL` at the placeholder's finish-load) and by the gate itself when the first
    navigation was aborted with no commit (204/download: only
    `did-stop-loading`, nothing loading, capped at 3).
  - A commit is `did-navigate` OR `dom-ready` (a refused connection commits an
    error page with no `did-navigate`). The placeholder also waits for its own
    `dom-ready`, so a late one cannot satisfy a following `open`'s
    `onceDomReady`. The 10 s timeout is quiet-time: start/redirect/loading
    events re-arm it (hard cap 60 s while still loading). `render-process-gone`
    resets the commit.
  - Gated: the agent's `sendCdp`, the menu's `sendCdpDirect`, `getUaBrands`,
    and FetchRouter's awaited enable in `routeRequests` on an EXISTING tab
    (`RoutedTab.whenReady`). NOT gated: Page.enable/Network.enable at attach,
    `registerTab`'s fire-and-forget Fetch.enable (a popup's first request must
    still be mocked), the dialog handler and the login capture (both imply a
    document; gating could deadlock).
  - `getURL/getTitle/reportNavState` mask the placeholder through the gate's
    exact `isPlaceholderShown()` flag, not a URL compare: an `about:blank`
    opened on purpose is reported as such. The placeholder's history entry is
    removed once a real page commits (also on the dom-ready-only error path),
    then `reportNavState` refreshes `canGoBack`; a failed removal keeps the flag
    and retries on the next navigation event.
  Regression: `e2e/browser-emulate-first-command.spec.ts`.
- DevTools opened from the Browser tools menu coexist with the automation
  debugger on Electron 43 (verified by `e2e/browser-qa-tools.spec.ts`): the
  debugger stays attached and `press`/`hover`/`screenshot`/`assert` keep working.
