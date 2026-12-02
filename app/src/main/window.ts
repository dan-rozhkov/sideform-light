import { createIsolatedEvaluator } from "./isolatedEval";
import { pickScriptRoute, STUCK_SCRIPT_TIMEOUT_MS, withScriptTimeout } from "./scriptRoute";
import { captureWithRetry } from "./captureRetry";
import { normalizePageColor, PAGE_BG_FALLBACK, SAMPLE_PAGE_BG_SCRIPT } from "./pageBackground";
import path from "node:path";
import { access } from "node:fs/promises";
import type { WebContents } from "electron";
import { app, BaseWindow, View, WebContentsView, Menu, Notification, dialog, ipcMain, nativeTheme, session, shell, systemPreferences, webContents } from "electron";
import {
  TabManager,
  shouldFocusAddressBar,
  parseReorderPayload,
  type TabKind,
  type TabViewHandle,
  type TabsSnapshot,
  type UITheme,
} from "./tabManager";
import { buildMenuTemplate, buildTabContextMenuTemplate, REVEAL_MENU_ITEM_ID } from "./menu";
import { parseTabMenuPayload, revealInFolder, revealMenuLabel, type RevealDirs, type RevealTarget } from "./revealInFolder";
import {
  buildBrowserToolsMenuTemplate,
  planClearCommands,
  planViewportCommands,
  viewportNeedsReload,
  type ViewportPresetId,
} from "./browserToolsMenu";
import {
  PANEL_ANIMATION_FRAME_MS,
  createPanelAnimator,
  panelAnimationFrame,
  shellMotionEnabled,
  type PanelFrame,
} from "./panelAnimation";
import { createFailedRequestRecorder } from "./failedRequests";
import { createClosedRequestBuffer, createRequestLog, type ClosedRequestBuffer } from "./requestLog";
import { createAgentEmulationTracker } from "./agentEmulation";
import { createRunBoundary } from "./runBoundary";
import {
  attachNavigationPolicy,
  attachPanelNavigationPolicy,
  attachLocalOnlyPolicy,
  attachBrowserTabPolicy,
  shouldForwardNavigationEvent,
} from "./navigation";
import {
  BrowserController,
  decideBrowserNavigation,
  type BrowserTarget,
  type BrowserPageHandle,
  isFetchableStylesheetUrl,
} from "@sideform/browser-agent/controller";
import { resolveAgentPanelUrl, resolveUiOrigin } from "./config";
import { secureWebPreferences } from "./webPreferences";
import { ADDRESS_ROW_HEIGHT, ISLAND_GAP, ISLAND_RADIUS, TAB_ROW_HEIGHT, agentPanelWidthFor, computeWindowLayout, omniboxBounds, type WindowLayout } from "./layout";
import { isShownUrl, parseOmniboxShow, parseUrlPayload } from "./omniboxIpc";
import type { SuggestItem } from "./browser/historySuggest";
import { historyKey, type HistoryStore } from "./browser/historyStore";
import type { HistoryService } from "./historyService";
import type { BrowserSettingsIpc } from "./browserSettingsIpc";
import type { PanelBridge } from "./mcp/panelBridge";
import { isMcpPanelSender } from "./mcp/mcpPanelIpc";
import { awaitSettled, type FixtureBypassRegistry } from "./browser/adBlock";
import { startCookieCopy, type CookieCopy } from "./browser/cookieCopy";

const FIXTURE_RELEASE_DRAIN_MS = 30_000;
import { AGENT_PANEL_SETTINGS_FILE, readAgentPanelSettings, writeAgentPanelSettings } from "./agentPanelSettings";
import { isRecord, parseJournalOrigins, parseToken, rawToken } from "./checkpointArgs";
import { JournalOwners } from "./journalOwners";
import { createCheckpointSecrets, scrubCheckpointSecrets } from "./browser/checkpointSecrets";
import { FixtureOwners } from "./fixtureOwners";
import { isBrowserOwner as isBrowserOwnerId, isOrphaningEvent } from "./orphanRelease";
import { PANEL_SENDER_GRACE_MS, flushThenClose, panelSenders, pendingCloseFlushes } from "./panelSenders";
import { chatDirForUiOrigin, createChatStore, type ChatStore } from "./chatStore";
import { handleChatDelete, handleChatList, handleChatRead, handleChatSave, type ChatIpcDeps } from "./chatIpc";
import { CHATS_FLUSH_SCRIPT, flushPanelChats, flushQuitWork, hasQuitWork } from "./chatFlush";
import { openTraceTab } from "./traceOpen";
import { openSettings } from "./settingsOpen";
import { handleTraceListTabs, handleTraceRead, handleTraceSave, type TraceIpcDeps } from "./traceIpc";
import { createTraceStore, nodeTraceFs, TRACE_DIR } from "./traceStore";
import { FetchRouter } from "./fetchRouting";
import { BLANK_DOCUMENT_URL, createCommitGate } from "./commitGate";
import { createTabLoading } from "./tabLoading";
import * as fixtureSession from "./fixtureSession";
import { CURSOR_SETTINGS_FILE, type CursorSettings, readCursorSettings, resolveCursorSettings, writeCursorSettings } from "./cursorSettings";
import { fillLogin } from "./browser/fillLogin";
import { releaseAnswer } from "./releaseAnswer";
import { isLoginBindingCall, promptChoiceFromButton, savePromptCopy, type LoginCapture } from "./browser/loginCapture";
import { normalizeOrigin, type CredentialStore } from "./browser/credentialStore";
import type { FaviconCache } from "./browser/faviconCache";
import type { PasswordsService } from "./passwordsService";
import { AGENT_AWAKE_HOLD_MS, createTabAgentActivity, isAgentPageCommand, minimizedAgentNotice } from "./agentActivity";
import { t } from "./i18n";
import { getLanguageState } from "./i18n/languageInstance";
import { isPanelLanguageSender, isTabLanguageSender } from "./i18n/languageIpc";
import { pagePayload, type ShellPage } from "./i18n/pages";
import { decideCloseTarget } from "./closeTarget";
import { focusAfterCollapse, isTabCreationSender, planEmptyViewUpdate, resolveFocusTarget, type EmptyViewState } from "./emptyView";
import { GLASS_SOLID, contentBackground, FALLBACK_THEME, glassTint, isPanelDocument, resolveWindowTheme } from "./windowTheme";
import { denyAllPermissions } from "./browser/permissions";
import {
  BrowserSessions,
  ERR_INVALID_SESSION_ID,
  ERR_SESSION_CLOSED,
  ERR_SESSION_NOT_OWNED,
  PartitionPool,
  SlotUnusableError,
  ScopeCounter,
  planSessionCommand,
  parseSessionId,
  parseSeedCookies,
  planSessionReady,
} from "./browserSessions";

// One chat store per PROCESS (the agent panel's chats, chatStore.ts).
let processChatStore: ChatStore | null = null;
function getChatStore(): ChatStore {
  processChatStore ??= createChatStore({
    rootDir: path.join(app.getPath("userData"), chatDirForUiOrigin(resolveUiOrigin(process.env))),
  });
  return processChatStore;
}

/** Where traces live on disk (same root as the store). */
function revealDirs(): RevealDirs {
  return { traces: path.join(app.getPath("userData"), TRACE_DIR) };
}

/** "Reveal in Finder" for one stored file; rules in revealInFolder.ts. Never throws. */
function revealStoredFile(target: RevealTarget): Promise<void> {
  return revealInFolder(target, revealDirs(), {
    exists: (p) => access(p).then(() => true, () => false),
    showItemInFolder: (p) => shell.showItemInFolder(p),
    openPath: (p) => shell.openPath(p),
    warn: (msg) => console.warn(msg),
  });
}

/** Agent panel webContents of the open windows (their chats are flushed on quit). */
const livePanels = new Set<Electron.WebContents>();

/** Page URL of each agent panel by webContents id; an entry is honoured only while `panelSenders` still knows the panel (10 s grace after destroy). */
const chatPanelUrls = new Map<number, string>();

/** Flush port of a webContents (the agent panel). */
function pagePort(wc: Electron.WebContents) {
  return { isDestroyed: () => wc.isDestroyed(), runInPage: (script: string) => wc.executeJavaScript(script, true), close: () => wc.close() };
}

/** True when the quit has to be held: an agent panel exists or a panel close is still flushing. */
export function hasQuitFlushWork(): boolean {
  return hasQuitWork({ hasPendingCloses: () => pendingCloseFlushes().length > 0, panelCount: () => livePanels.size });
}

/** Flushes the chats of every agent panel and waits for panel closes already flushing (bounded per page). */
export function flushAllForQuit(): Promise<void> {
  return flushQuitWork({
    flushPendingCloses: () => Promise.allSettled(pendingCloseFlushes()),
    flushPanels: () => Promise.allSettled([...livePanels].map((wc) => flushPanelChats(pagePort(wc)))),
  });
}

/** The page URL of a live agent panel by webContents id (`chats:*` and `mcp:*` sender checks); forgets an id the registry no longer knows. */
function panelUrlOfId(id: number): string | undefined {
  if (!panelSenders.isPanel(id)) {
    chatPanelUrls.delete(id);
    return undefined;
  }
  return chatPanelUrls.get(id);
}

/** True for the agent panel's own webContents and (live) page of any window: the `schedules:panel-*` sender rule. */
export function isAgentPanelSender(event: { sender: { id: number }; senderFrame?: { url?: string } | null }): boolean {
  return isMcpPanelSender({ panelUrlOf: panelUrlOfId }, { id: event.sender.id, frameUrl: event.senderFrame?.url ?? null });
}

let chatIpcRegistered = false;
/** `chats:*` handlers: registered ONCE per process (a closing panel flushes its last save late). Removed on `will-quit`. */
function ensureChatIpc(): void {
  if (chatIpcRegistered) return;
  chatIpcRegistered = true;
  const deps: ChatIpcDeps = {
    store: getChatStore(),
    panelUrlOf: panelUrlOfId,
  };
  const from = (event: Electron.IpcMainInvokeEvent) => ({ id: event.sender.id, frameUrl: event.senderFrame?.url ?? null });
  ipcMain.handle("chats:list", (event) => handleChatList(deps, from(event)));
  ipcMain.handle("chats:read", (event, id: unknown) => handleChatRead(deps, from(event), id));
  ipcMain.handle("chats:save", (event, chat: unknown) => handleChatSave(deps, from(event), chat));
  ipcMain.handle("chats:delete", (event, id: unknown) => handleChatDelete(deps, from(event), id));
  app.once("will-quit", () => {
    ipcMain.removeHandler("chats:list");
    ipcMain.removeHandler("chats:read");
    ipcMain.removeHandler("chats:save");
    ipcMain.removeHandler("chats:delete");
  });
}

/** A JournalOwners that scrubs typed saved-login secrets from captured checkpoints (one registry per controller). */
const makeJournalOwners = (controller: BrowserController): JournalOwners =>
  new JournalOwners(controller, Date.now, createCheckpointSecrets(), scrubCheckpointSecrets);

const partitionPool = new PartitionPool(undefined, Number(process.env.SIDEFORM_LIGHT_SESSION_SLOT_WAIT_MS) || undefined);

/** Per-session state of an isolated browser session (see browserSessions.ts). */
interface SessionCtx {
  ses: Electron.Session;
  router: FetchRouter;
  controller: BrowserController;
  journal: JournalOwners;
  /** Set when the drain timed out and the tabs were closed early. */
  tabsClosed?: Promise<boolean>;
  /** The shared-profile cookie copy; teardown waits for it before wiping. Never rejects. */
  cookieCopy?: CookieCopy;
}

/** App-scoped saved-logins services (created once in index.ts, like mcpService). */
export interface LoginServices {
  credentialStore: CredentialStore;
  faviconCache: FaviconCache;
  loginCapture: LoginCapture;
  passwords: PasswordsService;
}

/** App-scoped browsing history (created once in index.ts, like the saved-logins services). */
export interface HistoryServices {
  store: HistoryStore;
  service: HistoryService;
}

/** The tab bar views of the live main windows: the only senders `history:suggest` answers. */
const liveTabbarIds = new Set<number>();
export function isLiveTabbar(senderId: number): boolean {
  return liveTabbarIds.has(senderId);
}

/**
 * Runs a page script in the main frame, in the page's own world, with a timeout: the route of a
 * "stuck" tab only (scriptRoute.ts). `WebFrameMain.executeJavaScript` is not gated on the load
 * ending. A tab with no live main frame rejects at once with the error callers expect.
 */
function runInMainFrame(wc: Electron.WebContents, code: string): Promise<unknown> {
  try {
    if (wc.isDestroyed()) return Promise.reject(new Error("Frame no longer exists."));
    const frame = wc.mainFrame as Electron.WebFrameMain | null;
    if (!frame || frame.isDestroyed()) return Promise.reject(new Error("Frame no longer exists."));
    return withScriptTimeout(frame.executeJavaScript(code), STUCK_SCRIPT_TIMEOUT_MS);
  } catch (err) {
    return Promise.reject(err instanceof Error ? err : new Error(String(err)));
  }
}

/** Isolated JS world id for executeJavaScriptIsolated (arbitrary, fixed). */
const ISOLATED_WORLD_ID = 1999;
/** Name of the isolated world of the CDP route (stuck tabs only; scriptRoute.ts). */
const ISOLATED_WORLD_NAME = "sideform-isolated";

/** A child frame's own `executeJavaScript` is not gated on the page's load ending, but a frame that
 * never answers (a slow/broken ad iframe, a swapped RenderFrameHost) must not hang a whole
 * `snapshot`/`read`/`findImages` call: every per-frame script call is raced against this short,
 * frame-scoped timeout — see `FRAME_SCRIPT_TIMEOUT_MS` in @sideform/browser-agent/controller,
 * which this mirrors. */
function withFrameTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Frame script timed out after ${ms}ms.`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

/**
 * One app window: a tab-bar WebContentsView on top, one WebContentsView per
 * editor tab below. All policy/tab logic lives in tabManager/menu/navigation;
 * this file only wires Electron objects together.
 *
 * `mcpService` is app-scoped (see mcp/service.ts's header) — created once in
 * index.ts and passed in here, not created per window, since a macOS window
 * close/reopen must not tear down or duplicate the MCP HTTP server or its
 * ipcMain listeners. This function only *reports* tab create/destroy/active
 * and the app-level MCP menu status into it.
 */
export function createMainWindow(
  uiOrigin: string,
  loginServices: LoginServices,
  history: HistoryServices,
  browserSettingsIpc: BrowserSettingsIpc,
  fixtureBypass: FixtureBypassRegistry,
  mcpPanel: PanelBridge,
): BaseWindow {
  const win = new BaseWindow({
    width: 1440,
    height: 900,
    title: "Sideform Light",
    // Put the tab strip in the native title-bar row on macOS while keeping
    // the standard traffic-light controls. Other platforms retain their
    // normal system frame.
    ...(process.platform === "darwin"
      ? {
          titleBarStyle: "hiddenInset" as const,
          trafficLightPosition: { x: 14, y: 12 },
          // macOS glass tab bar (like the Codex desktop app), 2026-09-25:
          // a native frosted-glass blur of whatever is behind the window,
          // showing through the tab bar's translucent CSS background below.
          // "under-window" (not "sidebar" or "content") reads as a bar
          // sitting *above* the desktop/other windows rather than a
          // content-adjacent panel, which is the Codex look, and is the
          // material Electron recommends when the vibrant view sits at the
          // very top of the window rather than beside real window content.
          // `visualEffectState: "active"` keeps it glassy even when the
          // window loses focus — the default ("followWindow") would grey it
          // out, which is not what Codex does. A vibrant window is
          // non-opaque, so macOS edges it with a dark 1px line (it comes
          // with the shadow, which we keep); the tab
          // CONTENT views (browser and page tabs) are kept opaque so no glass ever
          // bleeds through page content.
          vibrancy: "under-window" as const,
          visualEffectState: "active" as const,
        }
      : {}),
  });

  const themeKey = Symbol("main-window-theme");
  // Interface language (src/main/i18n): ONE state per process, the ui is its source of truth (`panel:language` /
  // `tab:language`, below). Every local shell page of this window (tab bar, empty start, suggestion popover, Passwords,
  // History) gets its dictionary on `shell:i18n` when it finishes loading and again on every change.
  const language = getLanguageState();
  const shellPages = new Map<number, { wc: Electron.WebContents; page: ShellPage }>();
  const sendShellI18n = (wc: Electron.WebContents, page: ShellPage) => {
    if (!wc.isDestroyed()) wc.send("shell:i18n", pagePayload(language.get(), page));
  };
  const registerShellPage = (wc: Electron.WebContents, page: ShellPage) => {
    const id = wc.id;
    shellPages.set(id, { wc, page });
    wc.on("did-finish-load", () => sendShellI18n(wc, page));
    wc.once("destroyed", () => void shellPages.delete(id));
  };
  // The OS appearance (vibrancy) is never changed; the glass is tinted
  // instead (`glassTintView`, windowTheme.ts `glassTint`). Fallback theme and colours: windowTheme.ts.

  // --- tab bar view ---
  const tabbarView = new WebContentsView({
    webPreferences: secureWebPreferences(path.join(__dirname, "../preload/tabbar.js")),
  });
  // Glass + islands (layout.ts): no rim, the window glass shows between the
  // islands. On macOS a plain View at the very bottom paints the glass tint
  // (translucent theme colour) over the vibrancy; no page, no IPC.
  const glassTintView = process.platform === "darwin" ? new View() : null;
  if (glassTintView) win.contentView.addChildView(glassTintView);
  win.contentView.addChildView(tabbarView);
  registerShellPage(tabbarView.webContents, "tabbar");
  attachLocalOnlyPolicy(tabbarView.webContents);
  liveTabbarIds.add(tabbarView.webContents.id);

  // Tab bar sits directly on the glass.
  tabbarView.setBackgroundColor("#00000000");
  // Not macOS: no vibrancy, so a solid neutral reads as the "glass" colour
  // (updated per theme in pushState).
  if (process.platform !== "darwin") win.setBackgroundColor(GLASS_SOLID[FALLBACK_THEME]);
  void tabbarView.webContents.loadFile(path.join(__dirname, "../tabbar/tabbar.html"));

  // Tab CONTENT views (browser/page) must stay opaque no matter what the
  // glass tab bar above is doing — otherwise the desktop behind the window
  // would show through actual page content. A WebContentsView defaults to a
  // white background, which is a visible flash on a dark-theme tab before
  // its real content paints; this picks the theme-appropriate opaque color
  // instead, used both at view creation (best guess: system theme) and
  // whenever a more accurate theme becomes known (an editor tab's own
  // reported theme, or the resolved theme once a browser tab is active —
  // see setBackgroundColor usages below).
  const backgroundColorForTheme = (theme: UITheme): string => contentBackground(theme);

  // --- agent panel ---
  // Not a tab: never given to TabManager. Its preload exposes the browser bridge (browser:command,
  // owner-checked by isBrowserOwner below), chat/trace storage and the Settings opener. It sits below the
  // tab bar (see layout.ts); an opaque, theme-matched background like the tab content views, updated in pushState.
  const panelUrl = resolveAgentPanelUrl(uiOrigin);
  const agentPanelView = new WebContentsView({
    webPreferences: secureWebPreferences(path.join(__dirname, "../preload/agentPanel.js")),
  });
  win.contentView.addChildView(agentPanelView);
  ensureChatIpc();
  {
    const panelId = agentPanelView.webContents.id;
    panelSenders.addPanel(panelId);
    chatPanelUrls.set(panelId, panelUrl);
    livePanels.add(agentPanelView.webContents);
    agentPanelView.webContents.once("destroyed", () => {
      panelSenders.release(panelId);
      // Same grace as the registry (set after its timer, so it fires after the id is forgotten): a last save still finds the URL, then the entry goes.
      setTimeout(() => chatPanelUrls.delete(panelId), PANEL_SENDER_GRACE_MS).unref();
    });
  }
  // --- MCP agent bridge (mcp/panelBridge.ts): this window's panel is THE panel the MCP tools talk to once its page
  // registers (`mcp:panel-ready`, sent by `penAgentPanel.mcp.onRequest`). Replies and change pushes are accepted only
  // from this panel's own webContents and page. A navigation or the panel's destruction unregisters it.
  let unregisterMcpPanel: (() => void) | null = null;
  const mcpFromPanel = (e: Electron.IpcMainEvent): boolean =>
    e.sender.id === agentPanelView.webContents.id &&
    isMcpPanelSender({ panelUrlOf: panelUrlOfId }, { id: e.sender.id, frameUrl: e.senderFrame?.url ?? null });
  const onMcpPanelReady = (e: Electron.IpcMainEvent) => {
    if (!mcpFromPanel(e)) return;
    const wc = agentPanelView.webContents;
    unregisterMcpPanel?.();
    unregisterMcpPanel = mcpPanel.registerPanel({
      id: wc.id,
      deliver: (message) => {
        if (wc.isDestroyed()) throw new Error("panel destroyed");
        wc.send("mcp:task-request", message);
      },
    });
  };
  const onMcpTaskReply = (e: Electron.IpcMainEvent, payload: unknown) => {
    if (mcpFromPanel(e)) mcpPanel.handleReply(e.sender.id, payload);
  };
  const onMcpTaskChanged = (e: Electron.IpcMainEvent, payload: unknown) => {
    if (mcpFromPanel(e)) mcpPanel.handleChanged(e.sender.id, payload);
  };
  ipcMain.on("mcp:panel-ready", onMcpPanelReady);
  ipcMain.on("mcp:task-reply", onMcpTaskReply);
  ipcMain.on("mcp:task-changed", onMcpTaskChanged);
  agentPanelView.webContents.on("did-start-navigation", (details) => {
    if (details.isMainFrame && !details.isSameDocument) {
      unregisterMcpPanel?.();
      unregisterMcpPanel = null;
    }
  });
  agentPanelView.webContents.once("destroyed", () => {
    unregisterMcpPanel?.();
    unregisterMcpPanel = null;
  });
  agentPanelView.setBackgroundColor(backgroundColorForTheme(FALLBACK_THEME));
  agentPanelView.setBorderRadius(ISLAND_RADIUS);
  // Anything but the panel's own page is not for the panel: foreign origins go to the system browser,
  // everything else is denied.
  attachPanelNavigationPolicy(agentPanelView.webContents, panelUrl, (url) => void shell.openExternal(url));
  void agentPanelView.webContents.loadURL(panelUrl);
  const panelWc = () => (!agentPanelView.webContents.isDestroyed() ? agentPanelView.webContents : null);
  // The panel page paints the stored ui theme (`ui-theme`, `.dark` on <html>); its preload
  // observes that class and sends `panel:theme` (handler `onPanelTheme`, below). adoptPanelTheme
  // (windowTheme.ts) decides whether main follows it.
  // --- empty state: shown in the tab area while the window has no tab ---
  // The window starts with zero tabs and returns to zero when the last tab
  // closes. A local page (no remote content) with its OWN minimal preload
  // (preload/empty.ts): its button sends the same event as the "+" button.
  // Added after the panel, hidden until pushState sees no active tab.
  let emptyState: EmptyViewState = { visible: false, theme: FALLBACK_THEME, sessionTabs: 0 };
  // The placeholder's one state message: it carries the theme and the count of
  // background session tabs (the page shows a note when the count is above 0).
  const sendEmptyState = (wc: Electron.WebContents) =>
    wc.send("tabbar:theme", { theme: emptyState.theme, sessionTabs: emptyState.sessionTabs });
  // True only while a tab the PERSON closed (close button, Cmd/Ctrl+W, menu)
  // is being closed: it decides where focus goes when the placeholder appears.
  let userClosingTab = false;
  const closeTabByUser = (id: number) => {
    userClosingTab = true;
    try {
      tabs.closeTab(id);
    } finally {
      userClosingTab = false;
    }
  };
  // The theme the agent panel page last reported (`panel:theme`): the window chrome follows it, also at zero tabs.
  let panelTheme: UITheme | null = null;
  let lastResolvedForTint: UITheme = FALLBACK_THEME;
  let lastOmniboxActiveId: number | null = null;
  // The address-bar suggestion popover: its own view, so it is not clipped to the tab bar's height. Created
  // hidden next to the other shell views (before the empty view, the last one), re-added on top when shown.
  const omniboxView = new WebContentsView({
    webPreferences: secureWebPreferences(path.join(__dirname, "../preload/omnibox.js")),
  });
  win.contentView.addChildView(omniboxView);
  registerShellPage(omniboxView.webContents, "omnibox");
  attachLocalOnlyPolicy(omniboxView.webContents);
  omniboxView.setBackgroundColor("#00000000");
  omniboxView.setVisible(false);
  void omniboxView.webContents.loadFile(path.join(__dirname, "../omnibox/omnibox.html"));
  let omniboxItems: SuggestItem[] = [];
  let omniboxRender: { items: SuggestItem[]; selected: number; query: string } | null = null;
  let lastOmniboxRenderTheme: string | null = null;
  const sendOmniboxRender = () => {
    if (!omniboxRender || omniboxView.webContents.isDestroyed()) return;
    lastOmniboxRenderTheme = lastResolvedForTint;
    omniboxView.webContents.send("omnibox:render", { ...omniboxRender, theme: lastResolvedForTint, isMac: process.platform === "darwin" });
  };
  const hideOmnibox = () => {
    omniboxItems = [];
    omniboxRender = null;
    if (!omniboxView.webContents.isDestroyed()) omniboxView.setVisible(false);
  };
  // A page that finishes loading while the popover is already showing needs the latest render.
  omniboxView.webContents.on("did-finish-load", sendOmniboxRender);
  const emptyView = new WebContentsView({
    webPreferences: secureWebPreferences(path.join(__dirname, "../preload/empty.js")),
  });
  win.contentView.addChildView(emptyView);
  registerShellPage(emptyView.webContents, "empty");
  attachLocalOnlyPolicy(emptyView.webContents);
  emptyView.setBackgroundColor(backgroundColorForTheme(FALLBACK_THEME));
  emptyView.setBorderRadius(ISLAND_RADIUS);
  emptyView.setVisible(false);
  void emptyView.webContents.loadFile(path.join(__dirname, "../tabbar/empty.html"));
  // The page may finish loading after the first pushState: hand it the latest theme.
  emptyView.webContents.on("did-finish-load", () => sendEmptyState(emptyView.webContents));
  // A crashed placeholder renderer would leave the tab area blank: reload the local page.
  emptyView.webContents.on("render-process-gone", () => {
    if (!emptyView.webContents.isDestroyed()) void emptyView.webContents.loadFile(path.join(__dirname, "../tabbar/empty.html"));
  });
  // The last snapshot actually pushed — kept only so shouldFocusAddressBar
  // (tabManager.ts) has a "previous" to compare against. window.ts owns
  // this bit of bookkeeping so the pure predicate itself stays stateless;
  // it does not make the focus decision, only feeds and acts on it.
  let previousSnapshot: TabsSnapshot | null = null;
  // Tab strip's left offset inside the tab bar (= panel's right edge); set by `layout`.
  let tabStripLeft = 0;
  // Agent panel collapsed (persisted in userData). Only the user's toggle changes it.
  const agentPanelSettingsPath = path.join(app.getPath("userData"), AGENT_PANEL_SETTINGS_FILE);
  let panelCollapsed = readAgentPanelSettings(agentPanelSettingsPath).collapsed;
  // Panel slide animation (panelAnimation.ts owns the state and the maths; this only owns the timer
  // and applies what it returns). While `panelAnimator.running`, applyLayout follows the interpolated
  // frame whatever the target layout is, so a mid-flight pushState never snaps it.
  const panelAnimator = createPanelAnimator(panelCollapsed);
  let panelTimer: ReturnType<typeof setInterval> | null = null;
  // Expanded/collapsed layouts, computed once per animation (and again only if the active tab's kind
  // changes mid-flight: the address row appears or goes away).
  let animLayouts: { kind: TabsSnapshot["activeKind"]; expanded: WindowLayout; collapsed: WindowLayout } | null = null;
  const shellMotion = (): boolean => {
    let reduced = false;
    try {
      const getSettings = (systemPreferences as { getAnimationSettings?: () => { prefersReducedMotion?: boolean } })
        .getAnimationSettings;
      if (typeof getSettings === "function") reduced = getSettings.call(systemPreferences)?.prefersReducedMotion === true;
    } catch {
      /* unsupported platform: animate */
    }
    return shellMotionEnabled(process.env.SIDEFORM_LIGHT_NO_ANIMATIONS, reduced);
  };
  const currentActiveKind = (): TabsSnapshot["activeKind"] =>
    previousSnapshot ? previousSnapshot.activeKind : tabs.getSnapshot().activeKind;
  /** The interpolated frame while a slide runs, else null. */
  const animationFrame = (): PanelFrame | null => {
    if (!panelAnimator.running) return null;
    const kind = currentActiveKind();
    if (!animLayouts || animLayouts.kind !== kind) {
      animLayouts = { kind, expanded: computeLayout(kind, false), collapsed: computeLayout(kind, true) };
    }
    return panelAnimationFrame(animLayouts.expanded, animLayouts.collapsed, panelAnimator.progress);
  };
  const sendStripLeft = (x: number) => {
    try {
      if (!tabbarView.webContents.isDestroyed()) tabbarView.webContents.send("tabbar:strip-left", x);
    } catch {
      // cosmetic
    }
  };
  const stopPanelTimer = () => {
    if (panelTimer) clearInterval(panelTimer);
    panelTimer = null;
    animLayouts = null;
  };
  /** Jump to the rest state of `panelCollapsed`. The caller applies the plain layout. */
  const finishPanelAnimation = () => {
    stopPanelTimer();
    panelAnimator.stop(panelCollapsed);
  };
  const startPanelAnimation = (collapsed: boolean) => {
    panelAnimator.start(performance.now(), collapsed); // retargets from the CURRENT progress
    if (panelTimer) return;
    panelTimer = setInterval(() => {
      if (win.isDestroyed()) return stopPanelTimer();
      const tick = panelAnimator.tick(performance.now());
      if (!tick.done) {
        const frame = animationFrame();
        if (frame && animLayouts) applyLayout(animLayouts.expanded, frame); // tab bar rect: same in both
        return;
      }
      // Finished: the animator is at rest, so pushState applies the plain layout (every tab view,
      // once) and carries the final strip offset on tabbar:state.
      stopPanelTimer();
      pushState(tabs.getSnapshot());
    }, PANEL_ANIMATION_FRAME_MS);
  };
  const setPanelCollapsed = (collapsed: boolean) => {
    if (collapsed === panelCollapsed) return;
    const panelHadFocus = !agentPanelView.webContents.isDestroyed() && agentPanelView.webContents.isFocused();
    panelCollapsed = collapsed;
    writeAgentPanelSettings(agentPanelSettingsPath, { collapsed });
    // Animate the slide (main-process timer, see panelAnimation.ts) or jump when motion is off.
    if (shellMotion()) startPanelAnimation(collapsed);
    else finishPanelAnimation();
    pushState(tabs.getSnapshot());
    rebuildMenu();
    // A collapsed panel cannot hold the keyboard: hand it to the placeholder or the active tab.
    if (collapsed && panelHadFocus) {
      if (focusAfterCollapse(emptyState.visible) === "empty") emptyView.webContents.focus();
      else tabs.activeHandle()?.focus?.();
    }
  };
  // Page background per browser tab (webContents id) for the address-row tail; absent = blank tab.
  const tailColors = new Map<number, string>();
  const pushTail = () => {
    try {
      if (tabbarView.webContents.isDestroyed()) return;
      const h = tabs.activeHandle();
      const color = h && tabs.getSnapshot().activeKind === "browser" ? (tailColors.get(h.getWebContentsId()) ?? null) : null;
      tabbarView.webContents.send("tabbar:tail", color);
    } catch {
      // Never let a cosmetic colour break a state push.
    }
  };
  // File > Reveal is enabled while the active tab has a stored file (a trace). Toggled in place on the installed menu
  // (no rebuild), on every state push and on every navigation of a tab.
  let lastRevealable = false;
  const refreshRevealMenuItem = () => {
    if (win.isDestroyed()) return;
    const activeId = tabs.getSnapshot().activeId;
    lastRevealable = activeId !== null && tabs.fileTargetOf(activeId) !== null;
    const item = Menu.getApplicationMenu()?.getMenuItemById(REVEAL_MENU_ITEM_ID);
    if (item) item.enabled = lastRevealable;
  };
  const pushState = (s: TabsSnapshot) => {
    refreshRevealMenuItem();
    // A fresh, empty-URL browser tab (File ▸ New Browser Tab, or switching
    // to one that was never navigated) becoming active must put the caret
    // in the address bar, the way every real browser does on a new tab —
    // otherwise the tab is a void with no cue where to type (its content
    // area loads nothing on purpose; the input's placeholder is the only
    // explanation, and it only helps once focused). Two halves, both
    // required: focusing `tabbarView`'s own WebContentsView here (OS-level
    // — the tab bar is its own view, so focusing an input inside its DOM
    // from the renderer alone would not move where keystrokes actually go),
    // and the renderer itself focusing/selecting `#url-input` once it sees
    // `focusAddressBar` on the pushed snapshot (src/tabbar/renderer.ts).
    // shouldFocusAddressBar is deliberately keyed off "the active tab
    // changed since the previous push" so this never fires on the title/
    // navigation-state/MCP-status/resize-driven pushes that also flow
    // through here — those must never yank focus away from whatever the
    // user is doing.
    const focusAddressBar = shouldFocusAddressBar(previousSnapshot, s);
    previousSnapshot = s;
    const geometry = computeLayout(s.activeKind);
    // Mid-slide the tab bar gets the CURRENT strip offset (tabbar:strip-left then moves it every frame).
    tabStripLeft = animationFrame()?.tabArea.x ?? geometry.tabStripLeft;
    tabbarView.webContents.send("tabbar:state", {
      ...s,
      focusAddressBar,
      tabStripLeft,
      panelCollapsed,
      motion: shellMotion(),
      // Island numbers from layout.ts (CSS --island-gap / --island-radius).
      islandGap: geometry.gap,
      islandRadius: geometry.radius,
      addressRowHeight: geometry.addressRowHeight,
      tabRowHeight: TAB_ROW_HEIGHT,
    });
    const resolvedTheme = resolveWindowTheme(panelTheme, FALLBACK_THEME);
    if (process.platform !== "darwin") win.setBackgroundColor(GLASS_SOLID[resolvedTheme]);
    lastResolvedForTint = resolvedTheme;
    glassTintView?.setBackgroundColor(glassTint(resolvedTheme, nativeTheme.shouldUseDarkColors).color);
    tabbarView.webContents.send("tabbar:theme", resolvedTheme);
    pushTail();
    agentPanelView.setBackgroundColor(backgroundColorForTheme(resolvedTheme));
    if (!emptyView.webContents.isDestroyed()) {
      // No active tab: every tab left is a background session tab (never auto-activated).
      const noActiveTab = s.activeId === null;
      const nextEmpty: EmptyViewState = { visible: noActiveTab, theme: resolvedTheme, sessionTabs: noActiveTab ? s.tabs.length : 0 };
      const plan = planEmptyViewUpdate(emptyState, nextEmpty, userClosingTab, {
        quiet: s.activeQuiet === true,
        emptyHadFocus: emptyView.webContents.isFocused(),
        panelCollapsed,
      });
      emptyState = nextEmpty;
      if (plan.theme) emptyView.setBackgroundColor(backgroundColorForTheme(plan.theme));
      if (plan.theme || plan.sessionTabs !== undefined) sendEmptyState(emptyView.webContents);
      if (plan.visible !== undefined) emptyView.setVisible(plan.visible);
      // The user closed the last tab: the keyboard reaches the placeholder's
      // buttons. Otherwise (agent close, window startup) the chat keeps it.
      // Never focus the hidden (collapsed) panel (emptyView.ts resolveFocusTarget).
      const focusTarget = resolveFocusTarget(plan.focus, panelCollapsed, nextEmpty.visible);
      if (focusTarget === "empty") emptyView.webContents.focus();
      else if (focusTarget === "panel" && !agentPanelView.webContents.isDestroyed()) agentPanelView.webContents.focus();
      else if (focusTarget === "tab") tabs.activeHandle()?.focus?.();
    }
    loginServices.passwords.setTheme(themeKey, resolvedTheme);
    history.service.setTheme(themeKey, resolvedTheme);
    // Only a theme change repaints the popover: a re-render rebuilds its DOM (hover flicker) on every push.
    if (omniboxRender && omniboxRender.items.length > 0 && lastOmniboxRenderTheme !== lastResolvedForTint) sendOmniboxRender();
    if (s.activeId !== lastOmniboxActiveId) {
      lastOmniboxActiveId = s.activeId;
      hideOmnibox(); // the popover belongs to the address field of the tab that was active
    }
    if (focusAddressBar) tabbarView.webContents.focus();
    // Keep a visible browser tab's own blank-canvas background matching the
    // theme the bar is now showing — most relevant right after
    // tabs.newTab("browser") creates one (its initial guess at creation time
    // may be wrong) and whenever the panel's theme changes while a browser tab
    // is active. Page tabs correct their own background off their own theme
    // report (see `tab:theme` below) and don't need this.
    if (s.activeKind === "browser") {
      tabs.activeBrowserHandle()?.setBackgroundColor?.(backgroundColorForTheme(resolvedTheme));
    }
    // The active tab's kind can change (activating a browser tab, or a
    // page tab) without a window resize — re-run layout every time the
    // snapshot changes so the address row's height tracks activeKind
    // (design doc §2). `layout` is defined below `tabs`, but this closure is
    // never invoked until TabManager itself calls onStateChanged, which
    // happens no earlier than the first tabs.newTab() call at the bottom of
    // this function — by then `layout` is already assigned.
    applyLayout(geometry);
  };
  // Review finding 3: JS dialogs (`alert`/`confirm`/`prompt`/`beforeunload`)
  // are auto-handled (see createView's debugger "message" listener below)
  // only while an agent browser command is actually running against that
  // tab — never on a dialog the user's own browsing raised. Before this, any
  // dialog on a browser tab's CDP session was auto-handled unconditionally,
  // so a dialog the *user* triggered themselves (typing a URL, clicking a
  // link) got silently accepted/dismissed on their behalf, with no way to
  // ever see or answer it — the opposite of the point of a JS dialog.
  // `browserCommandsInFlight` is a plain counter (not per-tab) incremented
  // and decremented around every `browser:command` dispatch in
  // `onBrowserCommand` below; a command against tab A leaves auto-handling
  // enabled for the whole window for its duration, which is deliberately
  // coarse — the agent only ever drives one tab at a time in practice, and a
  // per-tab flag would need to be threaded through every command's target
  // resolution for no real benefit.
  //
  // Second-pass review finding 1: gating on `isAgentCommandInFlight()` alone
  // left a real gap — a dialog that opens *between* commands (a page's
  // `load` handler `alert()`, or a `setTimeout`-delayed one) was never
  // handled at all, since nothing was in flight at the moment it opened, and
  // it then sat open indefinitely: every subsequent `executeJavaScript`
  // against that tab hangs until the dialog is dismissed, so every later
  // command on it silently ran out the full 20s command timeout with no
  // indication why. The policy ("the user answers dialogs raised while the
  // agent is idle") is unchanged — a dialog opening with no command in
  // flight is still left alone in the moment — but each tab's *currently
  // open* dialog (if any) is now tracked (`Page.javascriptDialogOpening`
  // sets it, `Page.javascriptDialogClosed` clears it — see createView
  // below), and `onBrowserCommand` sweeps every browser tab's tracked-open
  // dialog and applies the policy to it before dispatching the next command
  // at all — so a dialog that opened while the agent was idle gets resolved
  // (and queued for reporting) the moment the agent's next command starts,
  // rather than hanging that command's own `executeJavaScript` call.
  // Per scope (shared browser / one session): a dialog is auto-handled only
  // while a command of ITS OWN scope runs, so a session command never answers
  // a dialog in a tab the user is browsing.
  const commandsInFlight = new ScopeCounter();
  // Finished request entries of tabs that closed or lost their debugger, per scope ("" = shared),
  // until the controller drains them (BrowserTarget.drainClosedRequests).
  const closedRequests = new Map<string, ClosedRequestBuffer>();
  const closedRequestsOf = (scope: string | undefined): ClosedRequestBuffer => {
    let b = closedRequests.get(scope ?? "");
    if (!b) closedRequests.set(scope ?? "", (b = createClosedRequestBuffer()));
    return b;
  };
  // Drives the tab strip's agent-cursor icons, one tracker per tab; the
  // hold/flicker rules live in agentActivity.ts.
  const agentActivity = createTabAgentActivity({ onChange: (tabId, working) => tabs.setAgentTabWorking(tabId, working) });
  // Same calls, longer hold: keeps the tab rendering (see TabManager view modes) while the LLM thinks.
  const agentAwake = createTabAgentActivity({ idleMs: AGENT_AWAKE_HOLD_MS, onChange: (tabId, awake) => tabs.setAgentTabAwake(tabId, awake) });
  // Review finding 3: each tab's own dialog queue is capped — an agent loop
  // that never drains it (a crashed/stuck agent, or a page that spams
  // dialogs) must not grow this without bound; the oldest entries are
  // dropped first since the newest ones are the most likely to still be
  // relevant to whatever the agent is doing next.
  const DIALOG_QUEUE_CAP = 10;

  // Page tabs (trace, Settings) report the theme their page paints; it only colours that tab's own view.
  const themeCallbacks = new Map<number, (theme: UITheme) => void>();
  const titleCallbacks = new Map<number, (title: string) => void>();
  const onTabTheme = (event: Electron.IpcMainEvent, theme: unknown) => {
    if (theme !== "light" && theme !== "dark") return;
    themeCallbacks.get(event.sender.id)?.(theme);
  };
  ipcMain.on("tab:theme", onTabTheme);

  // --- tabs ---
  const fetchRouter = new FetchRouter();
  const sessions = new BrowserSessions<SessionCtx>(partitionPool, undefined, (what, err) => console.error(`browser sessions: ${what}`, err));
  // A session tab is created only for a live session: a late command or popup
  // of a closing one must not open a tab nobody will close.
  const requireLiveSession = (id: string) => {
    const s = sessions.peek(id);
    if (!s || !sessions.isLive(id)) throw new Error(ERR_SESSION_CLOSED);
    return s;
  };
  // Assigned once the session helpers exist; createView's handlers call it.
  /** Popups opened as `window.open()` (about:blank): their initial document counts as committed. */
  const blankPopups = new WeakSet<WebContents>();
  let closeSessionsOwnedBy: (owner: number, gone?: boolean) => void = () => {};
  const tabs = new TabManager({
    uiOrigin,
    onStateChanged: pushState,
    createView: (kind: TabKind, sessionId?: string, adopt?: WebContents): TabViewHandle => {
      // An isolated session's tab: its own in-memory partition, its own router.
      const sessionCtx = sessionId ? sessions.peek(sessionId)?.ctx : undefined;
      const view = new WebContentsView(
        adopt
          ? // A popup (`window.open`): Electron already created its contents as a child of the opener, with the
            // opener's session and the browser-tab hardening forced by `attachBrowserTabPolicy`.
            { webContents: adopt }
          : kind === "browser"
          ? {
              webPreferences: secureWebPreferences(undefined, {
                // Dedicated session partition — the security boundary for
                // the built-in browser (design doc §1): the ui's
                // cookies are never in it, and whatever the user logs into
                // here is all the agent can ever reach. Deliberately no
                // preload: a browser tab must never see `penDesktop`.
                // An isolated session gets a pool slot `qa-0`..`qa-5` (no `persist:`): memory only.
                partition: sessionId ? requireLiveSession(sessionId).partition : "persist:penbrowser",
              }),
            }
          : kind === "passwords"
            ? // The Passwords tab is a local page with its own preload (never the tab preload, never the frontend).
              { webPreferences: secureWebPreferences(path.join(__dirname, "../preload/passwords.js")) }
            : kind === "history"
            ? // The History tab: same shape, its own local page and preload.
              { webPreferences: secureWebPreferences(path.join(__dirname, "../preload/history.js")) }
            : {
                // trace and settings: pages of the bundled ui, with the page tab bridge.
                webPreferences: secureWebPreferences(path.join(__dirname, "../preload/tab.js")),
              },
      );
      win.contentView.addChildView(view);
      let atBack = false; // see setViewMode in the handle below
      // The tab content is an island with rounded corners (radius set once, here).
      view.setBorderRadius(ISLAND_RADIUS);
      const viewId = view.webContents.id;
      // Opaque by default for every kind — see backgroundColorForTheme's doc
      // comment above. Best guess (system theme) until something more
      // accurate is known: a page tab corrects this itself the moment it
      // reports its own theme (`tab:theme`, below); a blank browser
      // tab is corrected by pushState once the resolved theme is known.
      view.setBackgroundColor(backgroundColorForTheme(FALLBACK_THEME));
      // A view's background colour is the base behind every page it shows,
      // not just a pre-paint placeholder — a site that sets no background of
      // its own relies on Chromium's default white, and would render its
      // default black text over #1a1a1a. So a browser tab is only themed
      // while blank: its first main-frame navigation drops it back to white
      // for good.
      let browserTabBlank = kind === "browser" && !adopt;
      if (adopt) view.setBackgroundColor("#ffffff"); // a popup is a page, not a blank tab
      if (kind === "browser") {
        view.webContents.on("did-start-navigation", (details) => {
          // The placeholder document (ensureDocument below) keeps the tab blank.
          if (!browserTabBlank || !details.isMainFrame || details.url === BLANK_DOCUMENT_URL) return;
          browserTabBlank = false;
          view.setBackgroundColor("#ffffff");
        });
      }

      // Full browser use (design doc `2026-09-23-full-browser-use-design.md`):
      // a CDP session attached once per browser tab, backing `act`'s
      // press/hover (trusted Input.* events a page script can't produce) and
      // the JS-dialog auto-handle policy (CLAUDE.md's "Dialog policy").
      // Attach failure (e.g. real DevTools already attached to this tab)
      // degrades gracefully: `sendCdp`/`drainDialogs` below are left
      // undefined, so @sideform/browser-agent/controller's own `if (!page.sendCdp)`
      // checks report a clear error for press/hover, and dialogs simply
      // aren't auto-handled — nothing else in this bridge depends on it.
      let debuggerAttached = false;
      // Commit gate (commitGate.ts): `Emulation.*` CDP on a browser tab that has
      // not committed a document crashes the Electron 43 main process (SIGSEGV;
      // found with `applyFixture({ emulate })` as a scope's first command and
      // with the Browser tools menu on a new empty tab), and most other CDP
      // commands are only answered after the first commit. `sendGated` waits for
      // a navigation EVENT first (never for a CDP reply: that would deadlock).
      // It ONLY WAITS: the hidden about:blank placeholder is loaded here at tab
      // creation (a blank tab, shortly after, not awaited) and by the gate when the first
      // navigation was aborted with no commit, never on demand.
      // Gated: the agent's `sendCdp`, the menu's `sendCdpDirect`, getUaBrands
      // and FetchRouter's awaited enable on an existing tab. NOT gated:
      // Page.enable / Network.enable at attach, the router's fire-and-forget
      // enable for a new tab (a popup's first request must still be mocked),
      // the dialog handler and the login capture (both imply a document).
      const commitGate = createCommitGate({
        isDestroyed: () => view.webContents.isDestroyed(),
        isLoading: () => view.webContents.isLoading(),
        loadPlaceholder: () => {
          // Kept so handle.loadURL can wait it out: Electron resolves a loadURL() issued while
          // about:blank is still loading at the PLACEHOLDER's finish-load, so `open` would come
          // back "loaded" on about:blank with the real page still to come.
          const p = view.webContents.loadURL(BLANK_DOCUMENT_URL);
          const settled = p.then(() => undefined, () => undefined);
          placeholderLoad = settled;
          void settled.then(() => {
            if (placeholderLoad === settled) {
              placeholderLoad = null;
            }
          });
          return p;
        },
      });
      let placeholderLoad: Promise<void> | null = null;
      // Defensive: Electron normally commits the initial about:blank itself (did-navigate / dom-ready), this only
      // guarantees the gate never waits 10 s on a popup whose initial document the opener's script owns.
      if (adopt && blankPopups.has(adopt)) commitGate.onNavigated(BLANK_DOCUMENT_URL);
      const ensureDocument = (timeoutMs?: number): Promise<void> =>
        kind === "browser" ? commitGate.ensure(timeoutMs === undefined ? undefined : { timeoutMs }) : Promise.resolve();
      const sendGated = async (method: string, params?: Record<string, unknown>, gateTimeoutMs?: number): Promise<unknown> => {
        await ensureDocument(gateTimeoutMs);
        return view.webContents.debugger.sendCommand(method, params);
      };
      // Page-script routing (scriptRoute.ts): the default is webContents.executeJavaScript; a tab
      // whose main-frame navigation finished but whose load never ends goes through the frame.
      let loadingCb: ((loading: boolean) => void) | null = null;
      const loadFeed = createTabLoading((l) => loadingCb?.(l));
      const scriptRoute = () =>
        pickScriptRoute({
          isBrowserTab: kind === "browser",
          placeholderShown: kind === "browser" && commitGate.isPlaceholderShown(),
          navigationPending: loadFeed.loading(),
          chromiumLoading: !view.webContents.isDestroyed() && view.webContents.isLoading(),
        });
      const runPageScript = (code: string): Promise<unknown> =>
        scriptRoute() === "frame" ? runInMainFrame(view.webContents, code) : view.webContents.executeJavaScript(code);
      const isolatedEval = createIsolatedEvaluator((m, p) => view.webContents.debugger.sendCommand(m, p), ISOLATED_WORLD_NAME);
      // The Browser tools menu runs in the tab's serial queue: an uncommitted tab must
      // fail fast there, not wedge the queue for the gate's full 10 s.
      const MENU_GATE_TIMEOUT_MS = 2_000;
      // Exact: the gate knows whether the document on screen is its own placeholder.
      const isPlaceholderShown = () => kind === "browser" && commitGate.isPlaceholderShown();
      if (kind === "browser") {
        const wc = view.webContents;
        // The placeholder history entry must not become a Back target behind the first real page.
        const dropPlaceholderEntry = () => {
          if (!commitGate.hasStalePlaceholderEntry()) return;
          const history = wc.navigationHistory;
          if (history.getEntryAtIndex(0)?.url === BLANK_DOCUMENT_URL) {
            // The new entry is not active yet: try again on the next navigation event.
            if (history.getActiveIndex() <= 0) return;
            try {
              history.removeEntryAtIndex(0);
            } catch (err) {
              console.error("browser tab: could not remove the placeholder history entry", err);
              return; // flag kept: retried on the next navigation event
            }
          }
          commitGate.placeholderEntryRemoved();
          reportNavState(); // canGoBack is stale until now
        };
        wc.on("did-start-navigation", (details) => {
          if (details.isMainFrame && !details.isSameDocument) commitGate.onStartNavigation(details.url);
        });
        wc.on("did-redirect-navigation", (details) => {
          if (details.isMainFrame) commitGate.onProgress();
        });
        wc.on("did-start-loading", () => commitGate.onProgress());
        wc.on("did-navigate", (_e, url) => {
          commitGate.onNavigated(url);
          dropPlaceholderEntry();
        });
        wc.on("dom-ready", () => {
          commitGate.onDomReady();
          dropPlaceholderEntry();
        });
        wc.on("did-stop-loading", () => commitGate.onStopLoading());
        wc.on("render-process-gone", () => commitGate.onRendererGone());
        wc.once("destroyed", () => commitGate.onDestroyed());
        // A blank tab gets a document of its own, so CDP never meets a document-less tab. A
        // moment after creation, not in this tick: `open` creates a tab and loads its URL
        // straight away (the placeholder would only race it), and a committed about:blank
        // makes Playwright report the page before its real URL is known.
        // Not for a popup: its opener's script owns the document (`window.open()` + document.write).
        const placeholderTimer = adopt ? undefined : setTimeout(() => commitGate.startPlaceholderIfIdle(), 100);
        wc.once("destroyed", () => clearTimeout(placeholderTimer));
      }
      const loadWc = view.webContents;
      // Tab-strip loading fill and the script route's "navigation pending" (tabLoading.ts).
      // The decision lives there; this only feeds it events. Registered after the commit
      // gate's own listeners above, so `isPlaceholderNavigation()` already knows whether a
      // start is its placeholder's.
      loadWc.on("did-start-navigation", (details) =>
        loadFeed({
          type: "navigation-start",
          url: details.url,
          isMainFrame: details.isMainFrame,
          isSameDocument: details.isSameDocument,
          placeholder: kind === "browser" && commitGate.isPlaceholderNavigation(),
        }),
      );
      loadWc.on("did-redirect-navigation", (details) => loadFeed({ type: "redirect", url: details.url, isMainFrame: details.isMainFrame }));
      loadWc.on("did-navigate", () => loadFeed({ type: "navigated" }));
      loadWc.on("dom-ready", () => loadFeed({ type: "dom-ready" }));
      // A stopped load that a newer one superseded (the placeholder) reports its stop late:
      // only an idle view is done loading.
      loadWc.on("did-stop-loading", () => loadFeed({ type: "stop", idle: !loadWc.isLoading() }));
      loadWc.on("did-fail-load", (_e, errorCode, _desc, validatedURL, isMainFrame) => loadFeed({ type: "fail-load", isMainFrame, errorCode, url: validatedURL }));
      // A crash mid-load may never send did-stop-loading.
      loadWc.on("render-process-gone", () => loadFeed({ type: "render-process-gone" }));
      // Subscribers to this tab's CDP events (FetchRouter) — one listener on
      // the debugger, fanned out here, so applies never leak listeners.
      const cdpEventListeners = new Set<(method: string, params: unknown) => void>();
      let unregisterFromFetchRouter: (() => void) | null = null;
      const dialogQueue: { type: string; message: string }[] = [];
      // Wave 1 speed (`2026-09-24-browse-speed-contract.md`): CDP
      // network-quiet settle. `Network.enable`d alongside `Page.enable`
      // below (browser tabs only) — `pendingNetworkRequests` tracks every
      // still-in-flight request by CDP `requestId`, and `networkGeneration`
      // increments once per *new* relevant request, so
      // `@sideform/browser-agent/controller`'s `waitForNetworkQuiet` can tell "something
      // started since I last checked" without needing to keep dead history
      // around for completed requests (which are deleted from the map the
      // moment they finish — see the "message" listener below). WebSocket/
      // EventSource/Ping (Chromium's own type for both a `navigator.
      // sendBeacon()` call and a `<link rel=ping>`/ping-attribute request)
      // are never counted at all: none of them are the kind of
      // request-then-render a settle should wait on, and a WebSocket/
      // EventSource connection in particular never "finishes" while the page
      // is open, so counting it would make the page permanently non-quiet.
      //
      // Code review finding 2: each entry also carries the `networkGeneration`
      // value *at the moment that request started* — `networkStats`'s
      // optional `sinceGeneration` filters `pending` down to only requests
      // whose own generation is greater than it, so a request already in
      // flight before an action ran (a lazy-loading image grid still
      // fetching from an earlier scroll, say) doesn't make a no-network
      // action wait for it.
      const pendingNetworkRequests = new Map<string, { startedAt: number; generation: number }>();
      let networkGeneration = 0;
      const isIgnoredNetworkType = (type: string) => type === "WebSocket" || type === "EventSource" || type === "Ping";
      // Second-pass review finding 1: the dialog currently open on this tab,
      // if any — set by `Page.javascriptDialogOpening`, cleared by
      // `Page.javascriptDialogClosed` (which fires however the dialog ends
      // up closed: our own `Page.handleJavaScriptDialog` call below, or a
      // real DevTools window if one is attached instead). `applyDialogPolicy`
      // (exposed on the returned handle) is what `onBrowserCommand` calls,
      // for every browser tab, right before dispatching each new command.
      let openDialog: { type: string; message: string } | null = null;
      // Wave 3 reliability, item 3 (revised per code review finding 3): a
      // ring buffer of console errors observed on this tab since the last
      // drain. This used to be sourced from the CDP `Runtime` domain
      // (`Runtime.enable` + `Runtime.exceptionThrown`/`Runtime.
      // consoleAPICalled`) over the same debugger session `sendCdp`/
      // `drainDialogs` use — but `Runtime.enable` is a well-known automation
      // fingerprint (it's one of the first things anti-bot scripts check
      // for, since a real user's tab never has it on), and this is the
      // user's own real, logged-in browsing session, not a disposable
      // scraping target. It's sourced instead from Electron's own
      // `webContents.on("console-message", ...)` — no CDP `Runtime` domain
      // involved at all, undetectable the same way viewing DevTools console
      // output is. It fires for both an explicit `console.error(...)` call
      // and an uncaught JS exception (Chromium reports both to the same
      // console sink), with `details.level === "error"` covering either
      // case — confirmed in `e2e/browser-tab.spec.ts`. Capped at 50 (oldest
      // dropped first) so a page that spams errors between drains can't grow
      // this unboundedly; each entry is truncated to 200 chars at capture
      // time — "keep simple: truncate" per the design doc, rather than
      // trying to redact anything that looks like a token/email.
      // `drainConsoleErrors` (below) empties it, the same "drain on demand"
      // shape as `drainDialogs`.
      const CONSOLE_ERROR_BUFFER_CAP = 50;
      const consoleErrorBuffer: string[] = [];
      const pushConsoleError = (message: string) => {
        consoleErrorBuffer.push(message.slice(0, 200));
        if (consoleErrorBuffer.length > CONSOLE_ERROR_BUFFER_CAP) consoleErrorBuffer.shift();
      };
      // QA diagnostics: failed requests (HTTP >= 400, network errors) fed from
      // the same debugger `message` listener as the settle bookkeeping below.
      // See failedRequests.ts; only drained when the debugger is attached.
      const failedRequests = createFailedRequestRecorder();
      // Full request log (drainRequests); fed from the same listener. See requestLog.ts.
      const requestLog = createRequestLog();
      const applyDialogPolicy = () => {
        if (!openDialog) return;
        const { type, message } = openDialog;
        openDialog = null;
        // Never agree to something on the user's behalf: alert/
        // beforeunload have no meaningful "no", so they're accepted;
        // confirm/prompt are dismissed.
        const accept = type === "alert" || type === "beforeunload";
        // Only a dialog the agent actually auto-handled is queued — never
        // one left for the user, since nothing here handled it.
        dialogQueue.push({ type, message });
        if (dialogQueue.length > DIALOG_QUEUE_CAP) dialogQueue.shift();
        // Raw, not gated: a dialog implies a document, and waiting here could deadlock.
        view.webContents.debugger
          .sendCommand("Page.handleJavaScriptDialog", { accept, promptText: "" })
          .catch((err) => console.error("browser tab: failed to auto-handle JS dialog", err));
      };
      // Per-tab save-password state (isolated-world context id, held capture).
      const tabLoginCapture = loginServices.loginCapture.forTab();
      if (kind === "browser") {
        if (!sessionId) view.webContents.on("page-favicon-updated", (_e, favicons) => {
          const origin = normalizeOrigin(view.webContents.getURL());
          if (origin) void loginServices.faviconCache.seen(origin, favicons).catch(() => undefined);
        });
        try {
          view.webContents.debugger.attach("1.3");
          debuggerAttached = true;
          // A detached tab (DevTools took over, target closed) can no longer be
          // mocked: leave the router, so it never reports mocks it cannot deliver.
          view.webContents.debugger.on("detach", () => {
            unregisterFromFetchRouter?.();
            unregisterFromFetchRouter = null;
            debuggerAttached = false;
            // The log can no longer be drained through the handle: hand its entries (no bodies) over.
            closedRequestsOf(sessionId).add(requestLog.takeFinished());
          });
          view.webContents.once("destroyed", () => closedRequestsOf(sessionId).add(requestLog.takeFinished()));
          view.webContents.debugger.on("message", (_event, method, params) => {
            // Save-password prompt (browser/loginCapture.ts). `params` holds the
            // captured password: it goes straight into the handler and nowhere
            // else. The site comes from the payload's own `location.origin`.
            // Off in an isolated session: the store holds the user's real logins.
            const captureLogin = () =>
              sessionId ? undefined : void tabLoginCapture
                .handleCdpEvent(method, params, {
                  send: (m, p) => view.webContents.debugger.sendCommand(m, p),
                  ask: async (req) => {
                    const copy = savePromptCopy(req, language.get());
                    const { response } = await dialog.showMessageBox(win, {
                      type: "question",
                      message: copy.message,
                      detail: copy.detail,
                      buttons: copy.buttons,
                      defaultId: copy.defaultId,
                      cancelId: copy.cancelId,
                      noLink: true,
                    });
                    return promptChoiceFromButton(response);
                  },
                })
                .catch(() => console.error("browser tab: save-password handling failed"));
            // The login binding carries the password. It is consumed FIRST and
            // returns: it must never reach the cdpEventListeners fan-out (the
            // fetch router and any future listener) or the branches below.
            // test/loginBindingRouting.test.ts pins this order.
            if (isLoginBindingCall(method, params)) {
              captureLogin();
              return;
            }
            isolatedEval.onCdpEvent(method, params);
            for (const l of [...cdpEventListeners]) l(method, params);
            if (method === "Page.frameNavigated" || method === "Page.navigatedWithinDocument") {
              captureLogin();
              return;
            }
            if (method === "Page.javascriptDialogClosed") {
              openDialog = null;
              return;
            }
            if (method === "Page.javascriptDialogOpening") {
              const p = params as { type?: string; message?: string };
              openDialog = { type: p.type ?? "alert", message: (p.message ?? "").slice(0, 200) };
              // Review finding 3: only auto-handle immediately while an agent
              // command is actually in flight — outside of one, the dialog is
              // left open (but tracked in `openDialog`) for the user to see
              // and answer themselves, the same as in any other browser.
              // Second-pass review finding 1: if it's still open by the time
              // the agent's *next* command starts, `onBrowserCommand`'s
              // pre-dispatch sweep (via `applyDialogPolicy`) resolves it then
              // instead — see this tab's own `applyDialogPolicy` above.
              if (commandsInFlight.active(sessionId)) applyDialogPolicy();
              return;
            }
            if (method.startsWith("Network.")) {
              failedRequests.onEvent(method, params);
              requestLog.onEvent(method, params);
            }
            // Wave 1 speed: network-quiet settle bookkeeping — see
            // pendingNetworkRequests's doc comment above.
            if (method === "Network.requestWillBeSent") {
              const p = params as { requestId?: string; type?: string };
              if (p.requestId && !isIgnoredNetworkType(p.type ?? "")) {
                networkGeneration += 1;
                pendingNetworkRequests.set(p.requestId, { startedAt: Date.now(), generation: networkGeneration });
              }
              return;
            }
            if (method === "Network.loadingFinished" || method === "Network.loadingFailed") {
              const p = params as { requestId?: string };
              if (p.requestId) pendingNetworkRequests.delete(p.requestId);
            }
          });
          view.webContents.debugger
            .sendCommand("Page.enable")
            .catch((err) => console.error("browser tab: Page.enable failed", err));
          view.webContents.debugger
            .sendCommand("Network.enable")
            .catch((err) => console.error("browser tab: Network.enable failed", err));
          // No Runtime.enable (an automation fingerprint): see loginCapture.ts.
          // A failure here only turns the save prompt off for this tab.
          // Not awaited by anyone: on a tab that has not navigated yet, CDP
          // commands are only answered once the first navigation commits, so
          // waiting for them before loadURL() would deadlock. install() covers
          // that first document; Page.frameNavigated covers every later one.
          if (!sessionId) {
            tabLoginCapture
              .install((method, params) => view.webContents.debugger.sendCommand(method, params))
              .catch(() => console.error("browser tab: save-password capture unavailable for this tab"));
          }
        } catch (err) {
          debuggerAttached = false;
          console.error("browser tab: debugger attach failed — press/hover/dialogs unavailable for this tab", err);
        }
        // Code review finding 3: console error capture no longer goes
        // through CDP's `Runtime` domain (see consoleErrorBuffer's doc
        // comment above) — wired unconditionally for a browser tab,
        // independent of whether the debugger attach above succeeded, since
        // it needs no debugger session at all.
        // Network mocks (PageFixture `network`): a browser tab with a debugger
        // joins the router, which enables Fetch on it while routing is active.
        // Page tabs never get here.
        const router = sessionId ? sessionCtx?.router : fetchRouter;
        if (debuggerAttached && router) {
          unregisterFromFetchRouter = router.registerTab(
            {
              // Raw: the router's fire-and-forget enable on a new tab/popup must not wait for a
              // commit (the popup's first request has to be mocked). `whenReady` gates only
              // the awaited enable of `routeRequests` on an existing tab.
              sendCommand: (method, params) => view.webContents.debugger.sendCommand(method, params),
              whenReady: (boundMs) => ensureDocument(boundMs),
              onEvent: (cb) => {
                cdpEventListeners.add(cb);
                return () => cdpEventListeners.delete(cb);
              },
            },
            viewId,
          );
        }
        view.webContents.on("console-message", (details) => {
          if (details.level !== "error") return;
          pushConsoleError(details.message);
        });
      }

      if (kind === "trace" || kind === "settings") {
        // A trace tab (`/trace/<id>`) and the Settings tab (`/settings`, default session: its localStorage is
        // shared with the panel) are plain pages of the bundled ui, clamped to its origin. The title follows
        // the page title (the page sets document.title), so main listens to the event. The tab's own view
        // background follows the theme its page reports (`tab:theme`).
        attachNavigationPolicy(view.webContents, uiOrigin, (url) => void shell.openExternal(url));
        view.webContents.on("page-title-updated", (_e, title) => {
          titleCallbacks.get(viewId)?.(title.trim().slice(0, 200) || (kind === "trace" ? "Trace" : "Settings"));
        });
        themeCallbacks.set(viewId, (theme) => view.setBackgroundColor(backgroundColorForTheme(theme)));
      }

      if (kind === "passwords") {
        // A local page: no origin clamp to the frontend, every navigation and popup is denied.
        attachLocalOnlyPolicy(view.webContents);
        const contents = view.webContents;
        registerShellPage(contents, "passwords");
        loginServices.passwords.attach(
          {
            id: contents.id,
            isDestroyed: () => contents.isDestroyed(),
            sendTheme: (payload) => contents.send("passwords:theme", payload),
            setBackground: (theme) => view.setBackgroundColor(backgroundColorForTheme(theme)),
            sendChanged: () => contents.send("passwords:changed"),
            onLoaded: (cb) => contents.on("did-finish-load", cb),
            onDestroyed: (cb) => contents.once("destroyed", cb),
          },
          themeKey,
          () => lastResolvedForTint,
        );
        // The window's current theme, not the fallback (a dark window must not flash white).
        view.setBackgroundColor(backgroundColorForTheme(lastResolvedForTint));
        void contents.loadFile(path.join(__dirname, "../passwords/passwords.html"));
      }

      if (kind === "history") {
        attachLocalOnlyPolicy(view.webContents);
        const contents = view.webContents;
        registerShellPage(contents, "history");
        history.service.attach(
          {
            id: contents.id,
            isDestroyed: () => contents.isDestroyed(),
            sendTheme: (payload) => contents.send("history:theme", payload),
            setBackground: (theme) => view.setBackgroundColor(backgroundColorForTheme(theme)),
            sendChanged: () => contents.send("history:changed"),
            onLoaded: (cb) => contents.on("did-finish-load", cb),
            onDestroyed: (cb) => contents.once("destroyed", cb),
          },
          themeKey,
          () => lastResolvedForTint,
          {
            confirmClear: async () => {
              const { response } = await dialog.showMessageBox(win, {
                type: "warning",
                message: t(language.get(), "dialog.clearHistory.message"),
                detail: t(language.get(), "dialog.clearHistory.detail"),
                buttons: [t(language.get(), "dialog.clearHistory.confirm"), t(language.get(), "dialog.cancel")],
                defaultId: 1,
                cancelId: 1,
              });
              return response === 0;
            },
            openUrl: (url) => {
              const id = tabs.newTab("browser");
              tabs.setAgentBrowserTabId(id); // a user-driven open, like newUserBrowserTab
              const handle = tabs.activeBrowserHandle();
              if (!handle || tabs.getSnapshot().activeId !== id) return;
              void handle.loadURL(url).catch(() => {});
              handle.focus();
            },
          },
        );
        view.setBackgroundColor(backgroundColorForTheme(lastResolvedForTint));
        void contents.loadFile(path.join(__dirname, "../history/history.html"));
      }

      if (kind === "browser") {
        // Browser tabs: no preload and no IPC callbacks. Popups open as a new
        // browser tab instead of escaping to the system browser.
        attachBrowserTabPolicy(view.webContents, {
          // A popup of a session that is closing is dropped.
          canOpen: () => !win.isDestroyed() && (!sessionId || sessions.isLive(sessionId)),
          open: (options, url) => {
            const popup = (options as { webContents?: WebContents }).webContents;
            try {
              // Electron passes the child's contents in `options.webContents`; without it there is nothing to host.
              if (!popup) throw new Error("browser tab: popup created without webContents");
              return adoptPopup(popup, url);
            } catch (err) {
              // Never let a throw escape into Electron's handler: drop the guest contents instead.
              console.error("browser tab: popup could not be opened", err);
              if (!popup) throw err;
              try {
                if (!popup.isDestroyed()) popup.close();
              } catch {
                // already gone
              }
              return popup;
            }
          },
        });
      }
      // Hosts Electron's child contents `popup` (a `window.open` of THIS tab) as a browser tab.
      function adoptPopup(popup: WebContents, url: string): WebContents {
            // Review finding 7: only repoint the agent when *this* tab (the
            // one whose popup policy just fired) is the tab the agent is
            // currently driving. Before this check, a popup from *any* browser
            // tab repointed the agent — so a tab the user had open on the side,
            // unrelated to whatever the agent was doing, could silently steal
            // it. `browserHandle()` already embodies "agentBrowserTabId, or
            // today's fallback rule if unset", so comparing against it (rather
            // than agentBrowserTabId directly) covers both cases the same way
            // the rest of this bridge does.
            const openedByAgentTab = tabs.browserHandle(sessionId)?.getWebContentsId() === viewId;
            if (!openedByAgentTab) {
              // Second-pass review finding 2: pin the agent's CURRENT tab id
              // before `newTab` below runs its own `setActive` — which would
              // otherwise make the popup the *active* tab in the strip.
              // `agentBrowserTabId` was commonly left `null` up to this point
              // (see finding 2's other half, in `ensurePage` below), which let
              // `browserHandle()`'s "active tab if it's a browser tab" fallback
              // silently follow this popup even though its opener has nothing
              // to do with the agent at all.
              const currentAgentTabId = tabs.currentBrowserTabId(sessionId);
              if (currentAgentTabId !== null) tabs.setAgentBrowserTabId(currentAgentTabId, sessionId);
            }
            // A popup of a session tab stays in that session (same partition). The tab hosts Electron's own
            // child contents (the opener link stays); Chromium loads the popup's URL itself.
            // `window.open()` with no URL: the opener's script fills the initial document (never committed
            // by a navigation), so the commit gate treats it as committed (createView).
            if (url === BLANK_DOCUMENT_URL) blankPopups.add(popup);
            const openerTabId = tabs.tabIdForWebContents(viewId);
            const popupId = tabs.newTab("browser", sessionId, { adopt: popup });
            // `window.close()` in the popup destroys its contents: the strip must not keep a dead tab
            // (a no-op for a tab that is already gone, e.g. closed by the user). Like Chrome, the agent
            // and the user's view go back to the opener.
            popup.once("destroyed", () => tabs.closePopupTab(popupId, openerTabId));
            if (openedByAgentTab) {
              // Fixes upstream jev-ultrafast #61: a popup opened from the tab
              // the agent is driving becomes the agent's new current tab, so
              // the very next browser command targets it instead of the tab
              // that spawned it.
              tabs.setAgentBrowserTabId(popupId, sessionId);
            }
            // The popup still becomes the *active* tab in the strip either
            // way (newTab's own setActive call) — only whether the agent
            // follows it is conditional. newTab's internal setActive (not the
            // public activate()) deliberately does not itself touch
            // agentBrowserTabId — see activate()'s doc comment (finding 4) —
            // so a non-agent popup opens without stealing the agent even
            // though it's now the visibly active tab.
            return popup;
      }

      let navListener: ((s: { url: string; title: string; canGoBack: boolean; canGoForward: boolean }) => void) | null =
        null;
      const reportNavState = () => {
        if (!navListener) return;
        // The placeholder document is not something the user navigated to: the tab still reads as new.
        const blank = isPlaceholderShown();
        navListener({
          url: blank ? "" : view.webContents.getURL(),
          title: blank ? "" : view.webContents.getTitle(),
          canGoBack: view.webContents.navigationHistory.canGoBack(),
          canGoForward: view.webContents.navigationHistory.canGoForward(),
        });
      };
      view.webContents.on("did-navigate", reportNavState);
      view.webContents.on("did-navigate-in-page", reportNavState);
      view.webContents.on("did-navigate", refreshRevealMenuItem);
      view.webContents.on("did-navigate-in-page", refreshRevealMenuItem);
      if (kind === "browser" && !sessionId) {
        // Browsing history (browser/historyStore.ts): the user's own tabs only. Isolated session tabs run in
        // throwaway partitions and never write; the hidden about:blank placeholder and non-http(s) urls are
        // refused by historyKey.
        const wc = view.webContents;
        // Pages the agent opens while it drives the shared browser are not the user's history: skipped while
        // an agent command is in flight for the shared scope (a navigation the user makes meanwhile is lost too).
        const agentDriving = () => commandsInFlight.active(undefined);
        // Last history key seen on this tab: an in-page change that keeps it (a hash-only change) is not a visit.
        let lastHistoryKey: string | null = null;
        wc.on("did-navigate", (_e, url) => {
          lastHistoryKey = historyKey(url);
          if (!agentDriving()) history.store.recordVisit(url, Date.now());
        });
        wc.on("did-navigate-in-page", (_e, url, isMainFrame) => {
          if (!isMainFrame) return;
          const key = historyKey(url);
          if (key === lastHistoryKey) return;
          lastHistoryKey = key;
          if (!agentDriving()) history.store.recordVisit(url, Date.now());
        });
        wc.on("page-title-updated", (_e, title) => {
          if (!agentDriving()) history.store.setTitle(wc.getURL(), title);
        });
      }
      if (kind === "browser") {
        // Tail colour under the page's rounded top corners (pageBackground.ts): sample the page background.
        const wc = view.webContents;
        const sampleTail = async () => {
          try {
            if (wc.isDestroyed() || browserTabBlank || isPlaceholderShown()) return;
            const raw: unknown = await runPageScript(SAMPLE_PAGE_BG_SCRIPT);
            if (wc.isDestroyed()) return;
            tailColors.set(viewId, normalizePageColor(raw));
          } catch {
            // Navigation race or destroyed contents: the page is painted white by Chromium.
            if (!wc.isDestroyed() && !browserTabBlank) tailColors.set(viewId, PAGE_BG_FALLBACK);
          }
          pushTail();
        };
        wc.on("dom-ready", () => void sampleTail());
        // No sample on did-navigate: it fires with the still-empty new document, so the old colour stays until dom-ready.
        wc.on("did-finish-load", () => void sampleTail());
        wc.on("did-navigate-in-page", () => void sampleTail());
        wc.once("destroyed", () => tailColors.delete(viewId));
      }
      view.webContents.on("page-title-updated", reportNavState);

      // Wave 1 speed: event-driven navigation detection
      // (`@sideform/browser-agent/controller`'s `armNavigationWatcher`), replacing a
      // fixed-probe poll of `getURL()`/`isLoading()` with a subscription to
      // this tab's actual navigation lifecycle. All four events are wired to
      // the same broadcast — the caller only ever needs "did *something*
      // just start", never which event fired (`did-start-loading` is what
      // actually flips `isLoading()` true essentially synchronously with the
      // triggering click, same signal `waitForNavigationStart`'s polling
      // fallback already relies on; the other three cover same-document/
      // already-committed navigations that never toggle `isLoading()` at
      // all). Available for both tab kinds — cheap, and no reason to gate it
      // to "browser" the way the CDP-only features are.
      // Code review finding 1: `did-start-navigation`/`did-navigate-in-page`
      // fire for ANY frame, not just the main one (both carry `isMainFrame`
      // on their `details`/args) — an unfiltered forward meant a subframe
      // navigation (an ad/embed iframe reloading itself, say) during the
      // 80ms `NAV_START_GRACE_MS` grace window made an ordinary,
      // non-navigating click wait for the full `CLICK_LOAD_SETTLE_TIMEOUT_MS`
      // (8s) `isLoading()` settle — `isLoading()` reflects the whole tab,
      // including subframes, so it looked exactly like a real main-frame
      // navigation to `settleAfterClick`. `did-navigate` is always
      // main-frame-only per Electron's own doc ("Emitted when a main frame
      // navigation is done"), so it needs no filter. `did-start-loading`
      // carries no frame info at all and reflects the tab's overall loading
      // state (which *does* flip for a subframe load) — with nothing to
      // filter on, it's dropped from this broadcast entirely rather than
      // risk the same false-positive; `did-start-navigation` alone already
      // covers "a main-frame navigation is about to start" essentially
      // synchronously, and `did-navigate`/`did-navigate-in-page` cover
      // "one just finished/happened in-page".
      const navEventListeners = new Set<() => void>();
      const broadcastNavEvent = () => {
        for (const cb of navEventListeners) cb();
      };
      view.webContents.on("did-start-navigation", (details) => {
        if (shouldForwardNavigationEvent(details)) broadcastNavEvent();
      });
      view.webContents.on("did-navigate", broadcastNavEvent);
      view.webContents.on("did-navigate-in-page", (_event, _url, isMainFrame) => {
        if (shouldForwardNavigationEvent({ isMainFrame })) broadcastNavEvent();
      });

      // The URL policy for the controller's stylesheet fetches: public
      // http(s), plus the page's own origin even when it is local (a dev
      // server on localhost), which is no more than the page already reads.
      const stylesheetFetchAllowed = (u: string): boolean => {
        try {
          const pageOrigin = new URL(view.webContents.getURL()).origin;
          if (pageOrigin !== "null" && new URL(u).origin === pageOrigin) return true;
        } catch {
          // fall through to the strict check
        }
        return isFetchableStylesheetUrl(u);
      };
      return {
        loadURL: (url) => {
          // Electron resolves a loadURL() issued while about:blank is still loading at the
          // PLACEHOLDER's finish-load, so `open` would come back "loaded" on about:blank with
          // the real page still to come. Stop the in-flight placeholder first (the gate is told,
          // so the stop is not mistaken for an aborted first navigation) and load the real URL.
          if (placeholderLoad && kind === "browser") {
            commitGate.cancelPlaceholder();
            placeholderLoad = null;
            view.webContents.stop();
          }
          return view.webContents.loadURL(url);
        },
        setBounds: (b) => view.setBounds(b),
        setVisible: (v) => view.setVisible(v),
        // "awake": visible but at the BOTTOM of the z-order, fully under the active tab (or the
        // empty view), so Chromium keeps rendering it (a hidden view gets rAF 0, 1/s timers and
        // empty captures). Index 0 is below glassTintView too: harmless, nothing shows through
        // because the covering tab has the same bounds and radius. Tab views are created after the
        // tab bar, agent panel and empty view and so already sit above them; re-adding to the top
        // restores exactly that order. A tab never awake is never reordered.
        setViewMode: (mode) => {
          if (mode === "hidden") {
            view.setVisible(false);
            return;
          }
          view.setVisible(true);
          if (mode === "awake" && !atBack) {
            win.contentView.addChildView(view, 0);
            atBack = true;
          } else if (mode === "shown" && atBack) {
            win.contentView.addChildView(view);
            atBack = false;
          }
        },
        destroy: () => {
          themeCallbacks.delete(viewId);
          titleCallbacks.delete(viewId);
          viewportByTab.forget(viewId);
          navEventListeners.clear();
          unregisterFromFetchRouter?.();
          cdpEventListeners.clear();
          const gone = view.webContents.isDestroyed(); // a popup that closed itself (`window.close()`)
          if (debuggerAttached && !gone) {
            try {
              view.webContents.debugger.detach();
            } catch (err) {
              // Already detached (e.g. Electron itself detaches on
              // webContents destruction in some paths) — not an error.
              console.error("browser tab: debugger detach failed", err);
            }
          }
          win.contentView.removeChildView(view);
          if (!gone) view.webContents.close();
        },
        sendSettingsSection: (section) => view.webContents.send("settings:section", section),
        focus: () => view.webContents.focus(),
        onDocumentTitleChanged: (cb) => titleCallbacks.set(viewId, cb),
        // A no-op on a browser tab that has navigated — see browserTabBlank.
        setBackgroundColor: (color) => {
          if (kind === "browser" && !browserTabBlank) return;
          view.setBackgroundColor(color);
        },
        getWebContentsId: () => viewId,
        // Tab-strip loading fill. The hidden about:blank placeholder (browser tabs) is not
        // something the person waits for.
        onLoadingChanged: (cb) => {
          loadingCb = cb;
          if (loadFeed.loading()) cb(true);
        },
        onNavigationStateChanged: (cb) => {
          navListener = cb;
        },
        // The placeholder document is not something the user or agent navigated to: it reads as empty.
        getURL: () => (isPlaceholderShown() ? "" : view.webContents.getURL()),
        getTitle: () => (isPlaceholderShown() ? "" : view.webContents.getTitle()),
        goBack: () => view.webContents.navigationHistory.goBack(),
        goForward: () => view.webContents.navigationHistory.goForward(),
        reload: () => view.webContents.reload(),
        canGoBack: () => view.webContents.navigationHistory.canGoBack(),
        canGoForward: () => view.webContents.navigationHistory.canGoForward(),
        executeJavaScript: (code) => runPageScript(code),
        // Own JS world (fixed id): the page's scripts cannot patch its globals
        // or read the cross-origin pixels it decodes. Used by mark compose.
        // Stuck tab (scriptRoute.ts): CDP, with this tab's debugger session directly (not
        // sendGated: the document is committed by definition, a gate wait could only hurt).
        executeJavaScriptIsolated: (code) =>
          debuggerAttached && scriptRoute() === "frame"
            ? withScriptTimeout(isolatedEval.evaluate(code), STUCK_SCRIPT_TIMEOUT_MS)
            : view.webContents.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD_ID, [{ code }]),
        // browse_capture v2: the controller reads cross-origin stylesheets
        // itself (the page's CORS blocks a script from reading them). Goes
        // through this tab's own session, so the browser partition's cookies
        // apply and the editor's never do.
        isFetchAllowed: (u) => stylesheetFetchAllowed(u),
        // Redirects are followed by hand so every hop passes the same policy;
        // the referer is the page origin only, as a browser sends it cross-origin.
        fetchText: async (url, opts) => {
          const signal = opts.signal
            ? AbortSignal.any([opts.signal, AbortSignal.timeout(opts.timeoutMs)])
            : AbortSignal.timeout(opts.timeoutMs);
          let referer = "";
          try {
            const origin = new URL(view.webContents.getURL()).origin;
            if (origin !== "null") referer = `${origin}/`;
          } catch {
            referer = "";
          }
          const allowed = stylesheetFetchAllowed;
          let target = url;
          let res: Response | undefined;
          for (let hop = 0; hop <= 3; hop++) {
            if (!allowed(target)) throw new Error("blocked stylesheet URL");
            res = await view.webContents.session.fetch(target, {
              signal,
              redirect: "manual",
              headers: referer ? { referer } : {},
            });
            const location = res.headers.get("location");
            if (res.status < 300 || res.status >= 400 || !location) break;
            if (hop === 3) throw new Error("too many redirects");
            target = new URL(location, target).toString();
          }
          if (!res) throw new Error("no response");
          const declared = Number(res.headers.get("content-length"));
          if (Number.isFinite(declared) && declared > opts.maxBytes) throw new Error("response too large");
          const body = Buffer.from(await res.arrayBuffer());
          if (body.length > opts.maxBytes) throw new Error("response too large");
          return {
            status: res.status,
            text: body.toString("utf8"),
            contentType: res.headers.get("content-type") ?? undefined,
          };
        },
        // Wave 3 reliability, item 2: WebFrameMain-based iframe support.
        // `.frames` (not `.framesInSubtree`) is deliberately the DIRECT
        // children of the main frame only — one level deep. Same-origin AND
        // cross-origin/OOPIF child frames both show up here identically;
        // Electron's WebFrameMain abstracts over the process boundary, and
        // `executeJavaScript`/coordinates work the same way for either.
        // `frameTreeNodeId` (not the deprecated `routingId`) is the stable
        // per-frame id used as `frameId` throughout this bridge — fixed for
        // the frame's lifetime, browser-global.
        listFrames: () =>
          view.webContents.mainFrame.frames.map((f) => ({
            frameId: f.frameTreeNodeId,
            url: f.url,
            name: f.name,
          })),
        executeJavaScriptInFrame: async (frameId, code, timeoutMs) => {
          const frame = view.webContents.mainFrame.frames.find((f) => f.frameTreeNodeId === frameId);
          if (!frame || frame.isDestroyed()) {
            throw new Error("Frame no longer exists.");
          }
          return await withFrameTimeout(frame.executeJavaScript(code), timeoutMs);
        },
        isLoading: () => view.webContents.isLoading(),
        isLoadingMainFrame: () => view.webContents.isLoadingMainFrame(),
        // View#getVisible() — "whether the view should be drawn", per
        // Electron's own doc comment for it (electron.d.ts) — is a real,
        // shipped API on the WebContentsView/View base class in this repo's
        // pinned Electron version (43.1.1), tracking exactly what
        // TabManager.setActive's `view.setVisible(...)` calls above set, so
        // this needs no separate visibility bookkeeping of its own.
        isVisible: () => view.getVisible(),
        // Skips the placeholder's own dom-ready (commitGate.lastDomReadyWasPlaceholder):
        // the placeholder loads at tab creation, and `open` arms this right before loadURL.
        onceDomReady: () =>
          new Promise<void>((resolve) => {
            const onReady = () => {
              if (kind === "browser" && commitGate.lastDomReadyWasPlaceholder()) return;
              view.webContents.removeListener("dom-ready", onReady);
              resolve();
            };
            view.webContents.on("dom-ready", onReady);
          }),
        // Full browser use's `screenshot` command (@sideform/browser-agent/controller).
        // capturePage() needs no preload and works regardless — even though
        // only a browser tab is ever screenshotted through this bridge.
        capture: async () => {
          try {
            // A never-shown view (an isolated-session tab) captures fine on
            // macOS; on Linux it returns an empty image (stayHidden does not
            // help), which the controller reports as an { error }.
            // An empty image usually means no frame was painted yet (a Linux
            // never-shown view may paint late): ask for one and retry once.
            const image = await captureWithRetry(
              () => view.webContents.capturePage(),
              () => {
                view.webContents.invalidate();
                return new Promise<void>((r) => setTimeout(r, 150));
              },
            );
            if (image.isEmpty()) return null;
            const size = image.getSize();
            const SCREENSHOT_MAX_WIDTH = 1280;
            const resized =
              size.width > SCREENSHOT_MAX_WIDTH
                ? image.resize({
                    width: SCREENSHOT_MAX_WIDTH,
                    height: Math.round(size.height * (SCREENSHOT_MAX_WIDTH / size.width)),
                  })
                : image;
            const outSize = resized.getSize();
            const jpeg = resized.toJPEG(70);
            return {
              imageData: `data:image/jpeg;base64,${jpeg.toString("base64")}`,
              width: outSize.width,
              height: outSize.height,
            };
          } catch (err) {
            console.error("browser tab: screenshot capture failed", err);
            return null;
          }
        },
        // Only meaningful for kind "browser" (debuggerAttached is always
        // false for kind "editor", since the attach attempt above is
        // itself gated on kind === "browser") — see this method's own doc
        // comment above for the attach-failure degrade path.
        // The agent's path. In the shared scope it reports the viewport-owning
        // Emulation.* calls to the tracker (agentEmulation.ts); the Browser tools
        // menu uses `sendCdpDirect` so a user's own viewport is never mistaken
        // for a fixture's.
        sendCdp: debuggerAttached
          ? (method, params) => {
              if (!sessionId) agentEmulation.note(viewId, method, params);
              return sendGated(method, params);
            }
          : undefined,
        sendCdpDirect: debuggerAttached
          ? (method, params) => sendGated(method, params, MENU_GATE_TIMEOUT_MS)
          : undefined,
        drainDialogs: () => dialogQueue.splice(0, dialogQueue.length),
        // Browser tools menu. DevTools vs the automation debugger: Electron
        // lets DevTools open next to an attached debugger session. If a given
        // Electron build evicts the session instead, the "detach" listener
        // above fires and the tab degrades exactly like a failed attach
        // (mocks unregistered, viewport emulation no-ops) — nothing throws.
        // hasDebugger is evaluated per call: `debuggerAttached` flips to false
        // on a later detach, while `sendCdp` above is fixed at creation.
        hasDebugger: () => debuggerAttached,
        hasDocument: () => kind !== "browser" || commitGate.hasDocument(),
        getViewSize: () => {
          const b = view.getBounds();
          return { width: b.width, height: b.height };
        },
        getUaBrands: async () => {
          try {
            // executeJavaScript on a tab with no document never answers until
            // the tab's first load: commit the placeholder first (new empty tab).
            await ensureDocument(MENU_GATE_TIMEOUT_MS);
            const r: unknown = await runPageScript(
              "navigator.userAgentData ? navigator.userAgentData.brands.map(b => ({ brand: b.brand, version: b.version })) : null",
            );
            return Array.isArray(r) ? (r as { brand: string; version: string }[]) : null;
          } catch {
            return null;
          }
        },
        getChromeVersion: () => process.versions.chrome,
        isDevToolsOpened: () => view.webContents.isDevToolsOpened(),
        toggleDevTools: () => {
          if (view.webContents.isDevToolsOpened()) view.webContents.closeDevTools();
          else view.webContents.openDevTools({ mode: "detach" });
        },
        getZoomFactor: () => view.webContents.getZoomFactor(),
        setZoomFactor: (f) => view.webContents.setZoomFactor(f),
        getZoomLevel: () => view.webContents.getZoomLevel(),
        setZoomLevel: (l) => view.webContents.setZoomLevel(l),
        // Code review finding 3: console-error capture is wired off the
        // `console-message` webContents event (see consoleErrorBuffer's doc
        // comment above), not the CDP debugger session — so this is gated on
        // `kind === "browser"` directly rather than `debuggerAttached`; it
        // stays available even on a browser tab whose debugger attach
        // failed (e.g. real DevTools already attached).
        drainConsoleErrors:
          kind === "browser" ? () => consoleErrorBuffer.splice(0, consoleErrorBuffer.length) : undefined,
        // QA diagnostics: only available while the debugger is attached (the
        // events come from it). A getter, because the controller reads
        // `page.drainFailedRequests` on every drain (`drainDiagnostics`) and
        // skips the list when it is absent: after a detach the method
        // disappears, so the controller reports nothing instead of a false
        // "no failed requests" (which would make a no_failed_requests assert pass).
        get drainFailedRequests() {
          return debuggerAttached ? () => failedRequests.drain() : undefined;
        },
        // Same gate as drainFailedRequests. Bodies are fetched lazily in requestLog.ts
        // (per-body and whole-phase time limits live there).
        get drainRequests() {
          if (!debuggerAttached) return undefined;
          return () =>
            requestLog.drain(async (requestId) => {
              const res = (await view.webContents.debugger.sendCommand("Network.getResponseBody", { requestId })) as
                | { body?: string; base64Encoded?: boolean }
                | undefined;
              if (!res || typeof res.body !== "string") return undefined;
              return { body: res.body, base64Encoded: res.base64Encoded === true };
            });
        },
        get droppedRequests() {
          return debuggerAttached ? () => requestLog.droppedRequests() : undefined;
        },
        // Forgets what happened before an agent run starts (see runBoundary.ts).
        clearDiagnostics: () => {
          consoleErrorBuffer.length = 0;
          failedRequests.drain();
        },
        // A run starts (the run boundary, not every applyFixture): pre-run browsing never lands in a trace.
        clearRequestLog: () => requestLog.clear(),
        // Second-pass review finding 1: only meaningful for kind "browser"
        // (openDialog can only ever be set there) — harmless no-op call for
        // kind "editor" either way (`applyDialogPolicy` itself is a no-op
        // when `openDialog` is null, which it always is for an editor tab).
        applyDialogPolicy,
        // Wave 1 speed: see navEventListeners's doc comment above.
        onNavigationEvent: (cb: () => void) => {
          navEventListeners.add(cb);
          return () => navEventListeners.delete(cb);
        },
        // Only meaningful for kind "browser" (debuggerAttached is always
        // false for kind "editor", same gate as sendCdp above).
        networkStats: debuggerAttached
          ? (dropAfterMs: number, sinceGeneration?: number) => {
              const now = Date.now();
              let pending = 0;
              for (const [id, req] of pendingNetworkRequests) {
                if (now - req.startedAt > dropAfterMs) {
                  pendingNetworkRequests.delete(id);
                  continue;
                }
                // Code review finding 2: when scoped, only count requests
                // that started AFTER the caller's baseline generation — a
                // request already in flight before that baseline was
                // captured must not count as "pending" for it.
                if (sinceGeneration === undefined || req.generation > sinceGeneration) pending += 1;
              }
              return { pending, generation: networkGeneration };
            }
          : undefined,
      };
    },
  });

  // --- built-in browser (design doc §3/§4, full browser use §"tabs") ---
  // One target per scope: the shared browser (`scope` undefined, partition
  // persist:penbrowser) or one isolated session (a pool slot partition `qa-0`..`qa-5`). A target
  // sees only the tabs of its own scope (TabManager's `scope` argument), its
  // own cookie jar and its own network-mock router.
  const makeBrowserTarget = (scope: string | undefined, ses: Electron.Session, router: FetchRouter): BrowserTarget => ({
    ensurePage: async (): Promise<BrowserPageHandle> => {
      // Second-pass review finding 2: pin agentBrowserTabId even when
      // returning an *existing* tab, not only when creating one — before
      // this, agentBrowserTabId stayed null in the common case of a second
      // (or later) call to ensurePage() against an already-open browser
      // tab, and a null agentBrowserTabId is exactly what let a non-agent
      // popup's fallback-tab rule silently steal the agent (see the popup
      // callback above).
      const existingId = tabs.currentBrowserTabId(scope);
      if (existingId !== null) {
        tabs.setAgentBrowserTabId(existingId, scope);
        const existing = tabs.browserHandle(scope);
        if (existing) return existing;
      }
      if (scope !== undefined) requireLiveSession(scope);
      const id = tabs.newTab("browser", scope, { forAgent: true });
      // A freshly created tab becomes the agent's tab outright — there is
      // no other candidate for browserHandle()'s fallback rule to prefer
      // anyway, but this keeps agentBrowserTabId meaningful from the start
      // rather than only ever being set by a popup or an explicit
      // tabs({action:"switch"|"new"}) call.
      tabs.setAgentBrowserTabId(id, scope);
      const created = tabs.browserHandle(scope);
      if (!created) throw new Error("Failed to create a browser tab.");
      return created;
    },
    currentPage: (): BrowserPageHandle | null => tabs.browserHandle(scope),
    listPages: async () => tabs.listBrowserTabs(scope),
    selectPage: async (tabId: number) => {
      const found = tabs.listBrowserTabs(scope).some((t) => t.tabId === tabId);
      if (!found) return false;
      // Second-pass review finding 10: `activate()` already sets
      // agentBrowserTabId for a browser tab (see its own doc comment) — the
      // explicit `setAgentBrowserTabId` call that used to follow it here was
      // redundant (tabId is already confirmed to be a browser tab's id, via
      // the `found` check above).
      // A session only repoints its own agent tab: never activate or focus
      // (the active tab keeps the foreground). The shared browser follows the user's focus.
      if (scope !== undefined) tabs.setAgentBrowserTabId(tabId, scope);
      else tabs.activate(tabId);
      return true;
    },
    closePage: async (tabId: number) => {
      // "close only closes browser tabs" — a non-browser tab id, a tab of another
      // scope, or any id not currently open, is rejected rather than silently
      // closing the wrong tab.
      const found = tabs.listBrowserTabs(scope).some((t) => t.tabId === tabId);
      if (!found) return false;
      tabs.closeTab(tabId);
      return true;
    },
    // Review finding 9: no longer loads a url itself — `@sideform/browser-agent/controller`'s
    // `tabs({action:"new", url})` now does that through `open()` (the same
    // DOM-ready-plus-grace-period wait every other navigation gets), so this
    // only ever has to create the tab and make it current. The `url`
    // parameter stays on the `BrowserTarget` interface for shape parity with
    // the other three tab-management methods, but is unused here now.
    newPage: async () => {
      if (scope !== undefined) requireLiveSession(scope);
      const id = tabs.newTab("browser", scope, { forAgent: true });
      tabs.setAgentBrowserTabId(id, scope);
      const created = tabs.listBrowserTabs(scope).find((t) => t.tabId === id);
      return created ?? { tabId: id, url: "", title: "New Tab", current: true };
    },
    // PageFixture `network`: CDP Fetch on this scope's browser tabs only (see fetchRouting.ts).
    // With no browser tab yet it still returns a remover; tabs opened while
    // routing is active are enabled on creation.
    routeRequests: (handler) => {
      // A tab whose debugger attach failed is never registered: refuse rather
      // than report mocks active that this tab would ignore.
      router.assertCurrentTabInterceptable(tabs.browserHandle(scope)?.getWebContentsId() ?? null);
      return router.routeRequests(handler, tabs.browserHandle(scope)?.getWebContentsId() ?? null);
    },
    // PageFixture cookies / `fresh`: this scope's partition only — never the
    // default session (see fixtureSession.ts).
    getCookies: (urls) => fixtureSession.getCookies(ses, urls),
    setCookies: (cookies) => fixtureSession.setCookies(ses, cookies),
    resetSession: (origins) =>
      fixtureSession.resetSession(
        ses,
        {
          listBrowserTabIds: () => tabs.listBrowserTabs(scope).map((t) => t.tabId),
          closeTab: async (id) => {
            tabs.closeTab(id);
          },
          openBlankTab: async () => {
            if (scope !== undefined) requireLiveSession(scope);
            tabs.setAgentBrowserTabId(tabs.newTab("browser", scope, { forAgent: true }), scope);
          },
        },
        origins,
      ),
    // Review finding 6: every open browser tab's own handle, tagged with
    // its id — lets BrowserController.mergeDialogs drain dialogs from every
    // tab, not just whichever one browserHandle() currently prefers.
    drainClosedRequests: () => closedRequestsOf(scope).drain(),
    pageHandles: async () => {
      const entries: { tabId: number; page: BrowserPageHandle }[] = [];
      for (const t of tabs.listBrowserTabs(scope)) {
        const page = tabs.browserTabHandleById(t.tabId, scope);
        if (page) entries.push({ tabId: t.tabId, page });
      }
      return entries;
    },
  });
  const browserTarget = makeBrowserTarget(undefined, session.fromPartition("persist:penbrowser"), fetchRouter);
  // Agent cursor on/off: the View menu's saved choice, with the env var
  // SIDEFORM_LIGHT_BROWSER_CURSOR winning when set. The controller reads the
  // getter once per command, so a menu change applies from the next command
  // with no restart.
  const cursorSettingsPath = path.join(app.getPath("userData"), CURSOR_SETTINGS_FILE);
  let cursorSettings = readCursorSettings(cursorSettingsPath);
  const effectiveCursor = () => resolveCursorSettings(process.env, cursorSettings);
  const updateCursorSettings = (patch: Partial<CursorSettings>) => {
    cursorSettings = { ...cursorSettings, ...patch };
    writeCursorSettings(cursorSettingsPath, cursorSettings);
    rebuildMenu();
  };
  // One options factory for the shared controller and every session's.
  const makeController = (target: BrowserTarget) =>
    new BrowserController(target, {
      cursor: () => effectiveCursor().enabled,
    });
  const browserController = makeController(browserTarget);

  const journalOwners = makeJournalOwners(browserController);

  // Browser tools menu honesty. A fixture's `emulate` and the user's Viewport
  // menu both drive Emulation.* on the same tab; releasing the fixture clears
  // those overrides, including a viewport the user picked, so the menu forgets
  // its record for exactly the tabs the agent's fixture overrode (metrics / UA
  // only), and only when that very fixture was released. See agentEmulation.ts.
  // The SHARED controller only: isolated sessions drive their own partition's
  // tabs, which are closed on teardown.
  const agentEmulation = createAgentEmulationTracker();
  const resetViewportRecords = (tabIds: number[]) => {
    for (const id of tabIds) viewportByTab.forget(id);
  };
  // Releases the shared controller's fixture (token = that fixture only; none =
  // whatever is active), then forgets the menu records of the tabs it overrode.
  // Who applied the shared fixture: an orphaned owner releases only its own.
  const fixtureOwners = new FixtureOwners();
  const releaseOwnedFixture = (owner: number) => {
    const owned = fixtureOwners.takeOwnedBy(owner);
    if (owned) void releaseSharedFixture(owned.token);
  };
  // releaseFixture is typed Promise<void> in the installed browser-agent; newer
  // versions resolve to { mockHits }. Read it as unknown so this compiles on both.
  // Ad blocking passes every request while a fixture is applied on the shared browser (see
  // "Ad and tracker blocking"): from apply start until its release has finished.
  // A fixture that is never released counts for at most FIXTURE_BYPASS_MAX_MS since its apply started.
  const sharedReleasesInFlight = new Set<Promise<unknown>>();
  const unregisterFixtureBypass = fixtureBypass.register(() => ({
    fixtureSince: fixtureOwners.activeSince(),
    releasing: sharedReleasesInFlight.size > 0,
  }));
  const releaseSharedFixture = (token?: string): Promise<unknown> => {
    const release: Promise<unknown> = (browserController.releaseFixture(token) as Promise<unknown>)
      .catch((err) => {
        console.error("shared browser: releaseFixture failed", err);
        return undefined;
      })
      .then((released) => {
        resetViewportRecords(agentEmulation.release(token));
        return released;
      })
      .finally(() => {
        sharedReleasesInFlight.delete(release);
      });
    sharedReleasesInFlight.add(release);
    return release;
  };

  // Agent run start (runBoundary.ts): empties every tab's diagnostics buffers in
  // the scope so earlier failures are not reported inside the new run.
  const runBoundary = createRunBoundary();
  const clearScopeDiagnostics = (scope: string | undefined) => {
    for (const t of tabs.listBrowserTabs(scope)) tabs.browserTabHandleById(t.tabId, scope)?.clearDiagnostics?.();
  };
  // A new run: also forget the request logs (live tabs and closed-tab leftovers).
  const clearScopeRequestLogs = (scope: string | undefined) => {
    for (const t of tabs.listBrowserTabs(scope)) tabs.browserTabHandleById(t.tabId, scope)?.clearRequestLog?.();
    closedRequests.get(scope ?? "")?.clear();
  };

  // --- isolated sessions (browserSessions.ts holds the decisions) ---
  const createSessionCtx = (id: string, partition: string): SessionCtx => {
    const ses = session.fromPartition(partition);
    // Once per pool slot, app-wide (the Session object is a singleton per name).
    // Marked only after it worked: a slot is never used without deny-all.
    if (!partitionPool.isPrepared(partition)) {
      try {
        denyAllPermissions(ses);
      } catch (err) {
        throw new SlotUnusableError(`deny-all permissions failed on ${partition}: ${String(err)}`);
      }
      partitionPool.markPrepared(partition);
    }
    const router = new FetchRouter();
    const controller = makeController(makeBrowserTarget(id, ses, router));
    return { ses, router, controller, journal: makeJournalOwners(controller) };
  };
  // The session starts with a copy of the shared profile's cookies (memory only, wiped at
  // the end). Runs inside `sessions.acquire` before any command enters the session, so the
  // first navigation already carries them. Bounded (3 s) and never throws.
  const copySharedCookies = async (ctx: SessionCtx): Promise<void> => {
    ctx.cookieCopy = startCookieCopy(session.fromPartition("persist:penbrowser"), ctx.ses, { log: (m) => console.error(m) });
    await ctx.cookieCopy.wait();
  };
  // Closes a session's tabs and resolves true once every webContents is really
  // destroyed (a wipe must not race a live page still writing storage).
  const waitDestroyed = (wcId: number): Promise<boolean> =>
    new Promise((resolve) => {
      const wc = webContents.fromId(wcId);
      if (!wc || wc.isDestroyed()) return resolve(true);
      const timer = setTimeout(() => resolve(false), 5000);
      wc.once("destroyed", () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  const closeTabsAndWait = async (id: string): Promise<boolean> => {
    const ids = tabs.sessionWebContentsIds(id);
    tabs.closeSessionTabs(id);
    return (await Promise.all(ids.map(waitDestroyed))).every(Boolean);
  };
  // Wipes everything a session left in its partition. True only when every
  // step worked and the partition is verifiably empty; otherwise the registry
  // keeps the slot out of the pool.
  const teardownSession = async (id: string, s: { owner: number; ctx: SessionCtx }): Promise<boolean> => {
    const { controller, journal, ses } = s.ctx;
    // A copy that outlived its 3 s wait must neither start another write nor still be writing at the wipe.
    s.ctx.cookieCopy?.cancel();
    await s.ctx.cookieCopy?.done;
    await controller.releaseFixture().catch((err) => console.error("browser session: releaseFixture failed", err));
    journal.stopOwnedBy(s.owner);
    runBoundary.forget(id);
    let clean = await (s.ctx.tabsClosed ?? closeTabsAndWait(id));
    closedRequests.delete(id);
    // Only after the tabs are gone: a command stuck past the drain timeout still runs with the values.
    controller.clearSecretValues();
    if (!clean) console.error("browser session: tabs were not destroyed in time");
    const steps: [string, () => Promise<unknown>][] = [
      ["closeAllConnections", () => ses.closeAllConnections()],
      ["clearStorageData", () => ses.clearStorageData()],
      ["clearCache", () => ses.clearCache()],
      ["clearAuthCache", () => ses.clearAuthCache()],
      ["clearHostResolverCache", () => ses.clearHostResolverCache()],
    ];
    for (const [name, run] of steps) {
      try {
        await run();
      } catch (err) {
        clean = false;
        console.error(`browser session: ${name} failed`, err);
      }
    }
    try {
      if ((await ses.cookies.get({})).length > 0) {
        clean = false;
        console.error("browser session: cookies left after the wipe");
      }
    } catch (err) {
      clean = false;
      console.error("browser session: cookie check failed", err);
    }
    return clean;
  };
  // Idempotent (see BrowserSessions.close for the order and the quarantine rules).
  const closeSessionById = (id: string, owner: number): Promise<void> =>
    sessions.close(id, owner, {
      // Drain timed out: closing the tabs unblocks the stuck commands.
      abort: (s) => {
        s.ctx.tabsClosed = closeTabsAndWait(id);
      },
      teardown: (s) => teardownSession(id, s),
    });
  // Orphans: the owner (the agent panel) reloaded, crashed or closed (`gone`: destroyed for good).
  closeSessionsOwnedBy = (owner: number, gone = false) => {
    for (const id of sessions.idsOwnedBy(owner)) void closeSessionById(id, owner);
    if (gone) sessions.forgetOwner(owner);
  };

  // Who may send `browser:command`, and whose fixtures/journals/sessions are
  // released when it goes away: this window's agent panel.
  const panelId = agentPanelView.webContents.id;
  const isBrowserOwner = (id: number): boolean => isBrowserOwnerId(id, panelWc()?.id ?? null);
  // The panel is never destroyed on its own but reloads and can crash: that
  // skips its renderer cleanup, so main releases what it owned.
  const releasePanelOrphans = (gone = false) => {
    if (panelId === null) return;
    releaseOwnedFixture(panelId);
    journalOwners.stopOwnedBy(panelId);
    // A reloaded panel is a new chat: the passwords the old one filled stop being hidden in the shared browser.
    browserController.clearSecretValues();
    closeSessionsOwnedBy(panelId, gone);
  };
  agentPanelView.webContents.on("render-process-gone", () => {
    if (isOrphaningEvent({ type: "render-process-gone" })) releasePanelOrphans();
  });
  agentPanelView.webContents.on("did-frame-navigate", (_e, _url, _code, _text, isMainFrame) => {
    if (isOrphaningEvent({ type: "did-navigate", isMainFrame, isSameDocument: false })) releasePanelOrphans();
  });

  const onBrowserCommand = async (event: Electron.IpcMainInvokeEvent, payload: unknown) => {
    // The agent panel is the only owner: its browser tools run there.
    if (!isBrowserOwner(event.sender.id)) return { error: "Not allowed." };
    if (!isRecord(payload) || typeof payload.command !== "string") {
      return { error: "Malformed browser command." };
    }
    const sender = event.sender.id;
    const parsedSession = parseSessionId(payload);
    if (!parsedSession.ok) return { error: parsedSession.error };
    const sessionId = parsedSession.id;
    const parsedSeed = parseSeedCookies(payload);
    if (!parsedSeed.ok) return { error: parsedSeed.error };
    if (payload.command === "closeSession") {
      if (sessionId === undefined) return { error: ERR_INVALID_SESSION_ID };
      const owner = sessions.ownerOf(sessionId);
      if (owner !== undefined && owner !== sender) return { error: ERR_SESSION_NOT_OWNED };
      await closeSessionById(sessionId, sender);
      return { ok: true };
    }
    // The controller, journal and tab scope this command runs against: one
    // isolated session's, or the shared browser's.
    let controller = browserController;
    let journal = journalOwners;
    let exitSession: (() => void) | null = null;
    if (sessionId !== undefined) {
      const plan = planSessionCommand(payload.command, payload.args, sessions.stateOf(sessionId, sender));
      if (plan.action === "reply") return plan.value;
      const entered = await sessions.acquire(sessionId, sender, plan.create, (partition) => createSessionCtx(sessionId, partition), planSessionReady(parsedSeed.seed, copySharedCookies));
      if (!entered.ok) return { error: entered.error };
      exitSession = entered.exit;
      controller = entered.session.ctx.controller;
      journal = entered.session.ctx.journal;
    }
    try {
      return await runBrowserCommand(payload as Record<string, unknown> & { command: string }, sender, sessionId, controller, journal);
    } finally {
      exitSession?.();
    }
  };

  const runBrowserCommand = async (
    payload: Record<string, unknown> & { command: string },
    sender: number,
    sessionId: string | undefined,
    controller: BrowserController,
    journal: JournalOwners,
  ) => {
    // Second-pass review finding 1: resolve every browser tab's currently
    // open dialog (if any) before dispatching this command — see
    // `applyDialogPolicy`'s doc comment (tabManager.ts) for why this can't
    // just be "handled unconditionally while a command is in flight" (a
    // dialog that opened *between* commands would otherwise sit open
    // forever, hanging every later `executeJavaScript` call against that
    // tab). Only the agent's current browser tab is swept — never the
    // user's own tabs: a "Leave site?" or confirm() the user is still reading
    // in a tab the agent isn't driving is theirs to answer, and auto-
    // accepting it would lose their form input (third-pass review). A
    // dialog left open on a tab the agent later switches back to is swept
    // then, by that command.
    // `requests` is a passive read of the request log: no sweep, no in-flight bracket, no run boundary.
    const passive = payload.command === "requests";
    const agentTabId = passive ? null : tabs.currentBrowserTabId(sessionId);
    if (agentTabId !== null) tabs.browserTabHandleById(agentTabId, sessionId)?.applyDialogPolicy?.();
    // Review finding 3: brackets the whole dispatch, not just the
    // BrowserController call, so a dialog raised anywhere during this
    // command's async work (including its own settle waits) is auto-handled
    // — decremented in `finally` so a rejected/throwing command never leaves
    // this counter stuck above zero.
    if (!passive) commandsInFlight.inc(sessionId);
    const runScope = sessionId ?? "";
    if (!passive && runBoundary.commandStart(runScope)) {
      clearScopeDiagnostics(sessionId);
      clearScopeRequestLogs(sessionId);
    }
    const drivesPage = isAgentPageCommand(payload.command, payload.args);
    // The tab this command starts on (null for a session that has no tab yet).
    const startTab = drivesPage ? tabs.currentBrowserTabId(sessionId) : null;
    if (startTab !== null) {
      agentActivity.begin(startTab);
      agentAwake.begin(startTab);
    }
    try {
      // A page-changing command from a tab that does not own the running
      // journal would be recorded into it: end that journal first. (A session
      // has one owner and its own journal: nothing to end.)
      if (sessionId === undefined) {
        journal.beforeCommand(sender, payload.command, payload.args, isBrowserOwner);
      }
      switch (payload.command) {
        case "open":
          return await controller.open(payload.args);
        case "act":
          return await controller.act(payload.args);
        case "findImages":
          return await controller.findImages(payload.args);
        case "snapshot":
          return await controller.snapshot();
        case "perform":
          return await controller.perform(payload.args);
        case "assert":
          return await controller.assert(payload.args);
        case "read":
          return await controller.read(payload.args);
        case "screenshot":
          return await controller.screenshot(payload.args);
        case "tabs":
          return await controller.tabs(payload.args);
        // Read-only drain of the request log. Not page-driving, and it must not start a run
        // boundary (that would clear the very log it reads).
        case "requests":
          return await controller.requests();
        // Read-only page capture; the agent panel uses it for the trace DOM snapshot (`forTrace`).
        case "capture":
          return await controller.capture(payload.args);
        case "fillLogin": {
          // The model gets only { ok, origin, label, filled, submitted, url?, retried?, sessionEstablished?, note?, stillOnSignInPage? } or a
          // fixed error — never a password, a username or controller text.
          return await fillLogin(payload.args, {
            controller,
            store: loginServices.credentialStore,
            registerTypedSecret: (v, origins) => {
              journal.registerTypedSecret(v);
              // The controller hides it from now on: snapshot, read, screenshots, results, a typed trace step.
              for (const origin of origins) controller.addSecretValues([v], { origin });
            },
            // A destroyed webContents throws: null / false, so fillLogin keeps to its fixed results.
            getUrl: () => {
              try {
                return tabs.browserHandle(sessionId)?.getURL() ?? null;
              } catch {
                return null;
              }
            },
            isLoading: () => {
              try {
                const h = tabs.browserHandle(sessionId);
                return (h?.isLoadingMainFrame ? h.isLoadingMainFrame() : h?.isLoading()) ?? false;
              } catch {
                return false;
              }
            },
          });
        }
        case "applyFixture": {
          // The page's AbortSignal cannot cross IPC, so `opts` is dropped.
          // A non-object fixture is rejected by the controller (stage "validate").
          const fixture = isRecord(payload.args) ? payload.args.fixture : undefined;
          // The fixture's own page loads are part of the run: flush BEFORE it.
          clearScopeDiagnostics(sessionId);
          const shared = sessionId === undefined;
          let ticket = 0;
          if (shared) {
            resetViewportRecords(agentEmulation.beginApply());
            ticket = fixtureOwners.beginApply(sender);
          }
          let result: unknown;
          try {
            result = await controller.applyFixture(fixture as Parameters<BrowserController["applyFixture"]>[0], { allowNetworkMocks: true });
          } finally {
            if (shared) {
              resetViewportRecords(agentEmulation.finishApply(result));
              // A sender that went away (or reloaded) mid-apply must not keep the fixture.
              const orphaned = fixtureOwners.finishApply(ticket, sender, result, isBrowserOwner(sender));
              if (orphaned) void releaseSharedFixture(orphaned.token);
            }
          }
          return result;
        }
        case "clearActEmulation": {
          // Shared scope only. Forgetting the menu's record of EVERY tab the agent's viewport
          // action touched is deliberate: the controller sweeps those tabs' overrides too, so a
          // record of a user's own pick on such a tab would be stale anyway.
          await controller.clearActEmulation().catch((err) => console.error("browser: clearActEmulation failed", err));
          if (sessionId === undefined) resetViewportRecords(agentEmulation.clearAct());
          return { ok: true };
        }
        case "releaseFixture": {
          if (sessionId === undefined) {
            const released = await releaseSharedFixture(rawToken(payload.args));
            fixtureOwners.released(rawToken(payload.args));
            return releaseAnswer(released);
          }
          // Isolated QA session: the real release happens here too, so it reports hits too.
          return releaseAnswer(await (controller.releaseFixture(rawToken(payload.args)) as Promise<unknown>));
        }
        // Checkpoint journal. Args are untrusted: malformed ones are ignored.
        // The CheckpointResult (cookies/storage) goes back to the caller only.
        // Ownership (who may stop/read the journal) is decided in journalOwners.ts.
        case "startJournal": {
          const parsed = parseJournalOrigins(payload.args);
          if (!parsed.ok) return { error: "invalid origins" };
          return journal.start(sender, isBrowserOwner, parsed.origins);
        }
        case "stopJournal":
          return journal.stop(sender, parseToken(payload.args));
        case "captureCheckpoint":
          return await journal.capture(sender, parseToken(payload.args));
        default:
          return { error: `Unknown browser command: ${payload.command}` };
      }
    } finally {
      if (!passive) commandsInFlight.dec(sessionId);
      if (!passive) runBoundary.commandEnd(runScope);
      // A command can settle after the window closed: never push state then.
      if (!win.isDestroyed()) {
        if (startTab !== null) {
          agentActivity.end(startTab);
          agentAwake.end(startTab);
        }
        // `tabs new`/`switch` and popups repoint the agent mid-command: the tab
        // it landed on gets the icon too (and holds it for the idle period).
        const endTab = tabs.currentBrowserTabId(sessionId);
        if (drivesPage && endTab !== null && endTab !== startTab) {
          agentActivity.pulse(endTab);
          agentAwake.pulse(endTab);
        }
      }
    }
  };
  ipcMain.handle("browser:command", onBrowserCommand);
  // Panel only: bring the agent's browser tab to the front (a click on a tool chip).
  // Never creates a session or a tab, so it does not go through `browser:command`.
  ipcMain.handle("browser:reveal-agent-tab", (event, payload: unknown): boolean => {
    if (panelWc()?.id !== event.sender.id) return false;
    if (!isRecord(payload)) return false;
    if (payload.session === undefined) return tabs.revealAgentBrowserTab();
    const parsed = parseSessionId({ session: payload.session });
    if (!parsed.ok) return false;
    return tabs.revealAgentBrowserTab(parsed.id);
  });

  // Settings: the agent panel or a trace/Settings tab asks for the Settings tab (singleton); logic in settingsOpen.ts.
  ipcMain.handle("settings:open", (event, section?: unknown) =>
    openSettings(
      {
        isPanel: (id) => panelWc()?.id === id,
        isPageTab: (id) => tabs.isPageTab(id),
        openSettingsTab: (s) => void tabs.openSettingsTab(s, { focus: true }),
      },
      event.sender.id,
      section,
    ),
  );

  // `browser-settings:*` (Settings page) is registered once per process (index.ts); this window lends its Settings-tab check.
  const withdrawBrowserSettings = browserSettingsIpc.addWindow({
    isSettingsViewer: (id, frameUrl) => tabs.isSettingsViewer(id, frameUrl),
    sendSchedulesChanged: () => {
      for (const id of tabs.settingsViewerIds()) {
        const wc = webContents.fromId(id);
        if (wc && !wc.isDestroyed()) wc.send("schedules:changed");
      }
    },
  });

  // Browse-run traces: stored under userData; sender rules in traceIpc.ts, opening in traceOpen.ts.
  const traceIpc: TraceIpcDeps = {
    store: createTraceStore({ rootDir: path.join(app.getPath("userData"), TRACE_DIR), fs: nodeTraceFs }),
    isPanel: (id) => panelWc()?.id === id,
    isTraceTab: (id) => tabs.isTraceTab(id),
  };
  ipcMain.handle("traces:save", (event, payload: unknown) => handleTraceSave(traceIpc, event.sender.id, payload));
  ipcMain.handle("traces:read", (event, id: unknown, opts?: unknown) => handleTraceRead(traceIpc, event.sender.id, id, opts));
  ipcMain.handle("traces:list-tabs", (event) =>
    handleTraceListTabs({ isPanel: (id) => panelWc()?.id === id, listTraceTabs: () => tabs.listTraceTabs() }, event.sender.id),
  );
  ipcMain.handle("traces:open", (event, id: unknown) =>
    openTraceTab(
      {
        isPanel: (wcId) => panelWc()?.id === wcId,
        findTraceTab: (traceId) => tabs.findTraceTab(traceId),
        activate: (tabId, opts) => tabs.activate(tabId, opts),
        newTraceTab: (traceId, opts) => tabs.newTab("trace", undefined, { traceId, focus: opts.focus }),
      },
      event.sender.id,
      id,
    ),
  );

  // --- layout ---
  // computeLayout is pure geometry (layout.ts); pushState calls it BEFORE it builds the tab bar
  // snapshot, so the strip offset and island numbers the tab bar receives are always the ones
  // applied below (a panel toggle or an address row changes them).
  const computeLayout = (activeKind: TabsSnapshot["activeKind"], collapsed = panelCollapsed) => {
    const { width, height } = win.getContentBounds();
    const tabbarHeight = TAB_ROW_HEIGHT + (activeKind === "browser" ? ADDRESS_ROW_HEIGHT : 0);
    return computeWindowLayout({
      width,
      height,
      tabbarHeight,
      panelWidth: agentPanelWidthFor(collapsed),
      tabRowHeight: TAB_ROW_HEIGHT,
      islands: { gap: ISLAND_GAP, radius: ISLAND_RADIUS },
    });
  };
  const applyLayout = (l: ReturnType<typeof computeLayout>, frame: PanelFrame | null = animationFrame()) => {
    const { width, height } = win.getContentBounds();
    const panelRect = frame ? frame.panel : l.panel;
    const panelVisible = frame ? frame.panelVisible : l.panelVisible;
    const tabArea = frame ? frame.tabArea : l.tabArea;
    agentPanelView.setBounds(panelRect);
    // Collapsed: hidden, not destroyed (the chat keeps running and its state survives).
    agentPanelView.setVisible(panelVisible);
    tabbarView.setBounds(l.tabbar);
    glassTintView?.setBounds({ x: 0, y: 0, width, height });
    emptyView.setBounds(tabArea);
    if (frame) {
      // Per frame: only the visible tab moves; the hidden ones follow in the full layout at the end.
      tabs.layoutActive(tabArea);
      sendStripLeft(tabArea.x);
    } else {
      tabs.layout(tabArea);
    }
  };
  const layout = () => {
    finishPanelAnimation(); // a resize ends a running slide at once
    const l = computeLayout(tabs.getSnapshot().activeKind);
    applyLayout(l);
    // A resize can move the strip offset: the tab bar must hear about it (pushState sets it first, so no loop).
    if (l.tabStripLeft !== tabStripLeft) pushState(tabs.getSnapshot());
  };
  win.on("resize", layout);
  win.on("resize", hideOmnibox);
  win.on("blur", hideOmnibox);
  layout();
  // A minimized window is always hidden by Chromium: an awake agent tab freezes. Tell the person once.
  const onMinimize = () => {
    if (!tabs.hasAwakeTab() || !Notification.isSupported()) return;
    new Notification(minimizedAgentNotice(language.get())).show();
  };
  win.on("minimize", onMinimize);

  // --- tab bar IPC (scoped to this window's tabbar webContents) ---
  const tabbarId = tabbarView.webContents.id;
  const fromOurTabbar = (event: Electron.IpcMainEvent) => event.sender.id === tabbarId;
  // The empty-state view (own preload) may only create tabs.
  const emptyId = emptyView.webContents.id;
  const fromTabbarOrEmpty = (event: Electron.IpcMainEvent) => isTabCreationSender(event.sender.id, tabbarId, emptyId);
  // Second-pass review finding 3: a user-driven "New Browser Tab" pins the
  // agent to it, the same as any other explicit user action that lands on a
  // browser tab (activate()'s tab-strip click, nextTab/prevTab's cycle) —
  // plain `tabs.newTab("browser")` alone (used elsewhere for a *popup's*
  // automatic tab creation, which must NOT repoint the agent) leaves
  // agentBrowserTabId untouched.
  const newUserBrowserTab = () => tabs.setAgentBrowserTabId(tabs.newTab("browser"));
  const onTabbarNewBrowser = (e: Electron.IpcMainEvent) => fromTabbarOrEmpty(e) && newUserBrowserTab();
  // The chrome row's "Browser tools" popup. Viewport choice is kept per tab
  // handle (weakly, so it is forgotten when the tab closes); CDP overrides
  // persist across navigations, so it is deliberately NOT reset on navigate.
  // Keyed by webContents id (the agent emulation tracker names tabs that way);
  // a closing tab removes its entry in its handle's destroy().
  const viewportRecordByTab = new Map<number, ViewportPresetId>();
  const viewportByTab = {
    get: (h: { getWebContentsId(): number }): ViewportPresetId | undefined => viewportRecordByTab.get(h.getWebContentsId()),
    set: (h: { getWebContentsId(): number }, id: ViewportPresetId) => void viewportRecordByTab.set(h.getWebContentsId(), id),
    forget: (viewId: number) => void viewportRecordByTab.delete(viewId),
  };
  // Viewport changes are serialized per tab (one CDP sequence at a time).
  const viewportQueueByTab = new WeakMap<object, Promise<void>>();
  const onTabbarToolsMenu = (e: Electron.IpcMainEvent, anchor: unknown) => {
    if (!fromOurTabbar(e)) return;
    const handle = tabs.activeBrowserHandle();
    if (!handle) return;
    const at = isRecord(anchor) && typeof anchor.x === "number" && typeof anchor.y === "number"
      ? { x: Math.round(anchor.x), y: Math.round(anchor.y) }
      : {};
    Menu.buildFromTemplate(
      buildBrowserToolsMenuTemplate(
        {
          hasDebugger: handle.hasDebugger?.() ?? false,
          hasDocument: handle.hasDocument?.() ?? true,
          viewport: viewportByTab.get(handle) ?? "responsive",
          devToolsOpen: handle.isDevToolsOpened?.() ?? false,
          zoomFactor: handle.getZoomFactor?.() ?? 1,
          zoomLevel: handle.getZoomLevel?.() ?? 0,
        },
        {
          setViewport: (id) => {
            const run = async () => {
              const send = handle.sendCdpDirect;
              if (!send || !handle.hasDebugger?.()) return;
              // No early return on a missing document: a new tab commits its placeholder within
              // ~100 ms, and the sends below wait at most MENU_GATE_TIMEOUT_MS for it.
              const prev = viewportByTab.get(handle) ?? "responsive";
              const commands = planViewportCommands(id, {
                view: handle.getViewSize?.() ?? { width: 1e6, height: 1e6 },
                brands: (await handle.getUaBrands?.()) ?? null,
                chromeVersion: handle.getChromeVersion?.(),
              });
              try {
                for (const c of commands) await send(c.method, c.params);
              } catch (err) {
                console.error("browser tools: viewport emulation failed", err);
                // Roll back to a known state: no overrides, recorded as responsive.
                // Fail fast: when the first clear is rejected (e.g. no document), the rest would be too.
                for (const c of planClearCommands()) {
                  try {
                    await send(c.method, c.params);
                  } catch {
                    break;
                  }
                }
                viewportByTab.set(handle, "responsive");
                return;
              }
              viewportByTab.set(handle, id);
              // UA/platform are read by servers and first-load scripts, so a
              // changed identity only takes effect after a fresh load.
              if (viewportNeedsReload(prev, id)) handle.reload();
            };
            const next = (viewportQueueByTab.get(handle) ?? Promise.resolve())
              .then(run)
              .catch((err) => console.error("browser tools: viewport change failed", err));
            viewportQueueByTab.set(handle, next);
          },
          toggleDevTools: () => handle.toggleDevTools?.(),
          setZoomFactor: (f) => handle.setZoomFactor?.(f),
          setZoomLevel: (l) => handle.setZoomLevel?.(l),
          openHistory: () => void tabs.openHistoryTab({ focus: true }),
        },
        language.get(),
      ),
    ).popup({ window: win, ...at });
  };
  // Right-click on a tab: native menu with "Reveal in Finder" (enabled for a trace tab) and "Close Tab".
  const onTabbarTabMenu = (e: Electron.IpcMainEvent, payload: unknown) => {
    if (!fromOurTabbar(e)) return;
    const req = parseTabMenuPayload(payload);
    if (!req || tabs.webContentsIdOf(req.id) === null) return;
    const target = tabs.fileTargetOf(req.id);
    Menu.buildFromTemplate(
      buildTabContextMenuTemplate(
        { label: revealMenuLabel(process.platform, language.get()), enabled: target !== null },
        {
          reveal: () => {
            if (target) void revealStoredFile(target);
          },
          closeTab: () => closeTabByUser(req.id),
        },
        language.get(),
      ),
    ).popup({ window: win, x: req.x, y: req.y });
  };
  const onTabbarActivate = (e: Electron.IpcMainEvent, id: number) =>
    fromOurTabbar(e) && tabs.activate(id);
  // The panel's preload reports the theme it paints (class `dark` on <html>) on load and on every
  // change. Accepted only from the panel's own webContents AND its own page; the window chrome follows it.
  const onPanelTheme = (e: Electron.IpcMainEvent, theme: unknown) => {
    if (e.sender.id !== agentPanelView.webContents.id) return;
    if (!isPanelDocument(e.senderFrame?.url ?? "", panelUrl)) return;
    if (theme !== "light" && theme !== "dark") return;
    if (panelTheme === theme) return;
    panelTheme = theme;
    pushState(tabs.getSnapshot());
  };
  // The panel's preload reports the ui language (`<html lang>`) on load and on every change; same sender rule as
  // `panel:theme`. The ui is the source of truth: main only follows it (an unsupported code is ignored by the state).
  const onPanelLanguage = (e: Electron.IpcMainEvent, code: unknown) => {
    if (!isPanelLanguageSender(e, agentPanelView.webContents.id, panelUrl)) return;
    language.set(code);
  };
  // Page tabs (trace, Settings) report it too: only the top frame of a ui tab of this window, on the ui origin.
  const onTabLanguage = (e: Electron.IpcMainEvent, code: unknown) => {
    if (!isTabLanguageSender(e, (id) => tabs.isPageTab(id), uiOrigin)) return;
    language.set(code);
  };
  const onTabbarTogglePanel = (e: Electron.IpcMainEvent) => {
    if (fromOurTabbar(e)) setPanelCollapsed(!panelCollapsed);
  };
  const onTabbarClose = (e: Electron.IpcMainEvent, id: number) =>
    fromOurTabbar(e) && closeTabByUser(id);
  // Drag-to-reorder: `{id, beforeId | null}`; parsing is parseReorderPayload (pure, tested).
  const onTabbarReorder = (e: Electron.IpcMainEvent, payload: unknown) => {
    if (!fromOurTabbar(e)) return;
    const move = parseReorderPayload(payload);
    if (move) tabs.moveTab(move.id, move.beforeId);
  };
  const onTabbarNavigate = (e: Electron.IpcMainEvent, payload: unknown) => {
    if (!fromOurTabbar(e)) return;
    if (!isRecord(payload)) return;
    const action = payload.action;
    const handle = tabs.activeBrowserHandle();
    if (!handle) return;
    if (action === "back") handle.goBack();
    else if (action === "forward") handle.goForward();
    else if (action === "reload") handle.reload();
    else if (action === "url" && typeof payload.url === "string") {
      if (decideBrowserNavigation(payload.url) !== "allow") return;
      void handle.loadURL(payload.url).catch(() => {});
    }
  };
  // --- address-bar suggestion popover (omnibox view) ---
  const omniboxId = omniboxView.webContents.id;
  const fromOurOmnibox = (event: Electron.IpcMainEvent) => event.sender.id === omniboxId;
  const onOmniboxShow = (e: Electron.IpcMainEvent, payload: unknown) => {
    if (!fromOurTabbar(e)) return;
    const req = parseOmniboxShow(payload);
    if (!req || req.items.length === 0 || tabs.getSnapshot().activeKind !== "browser") {
      hideOmnibox();
      return;
    }
    omniboxItems = req.items;
    omniboxRender = { items: req.items, selected: req.selected, query: req.query };
    const { width, height } = win.getContentBounds();
    omniboxView.setBounds(omniboxBounds(req.rect, req.items.length, req.query.trim() === "", { width, height }));
    win.contentView.addChildView(omniboxView); // re-adding moves it to the top
    omniboxView.setVisible(true);
    sendOmniboxRender();
  };
  const onOmniboxHide = (e: Electron.IpcMainEvent) => {
    if (fromOurTabbar(e)) hideOmnibox();
  };
  const onOmniboxPick = (e: Electron.IpcMainEvent, payload: unknown) => {
    if (!fromOurOmnibox(e)) return;
    const url = parseUrlPayload(payload);
    if (url === null || !isShownUrl(omniboxItems, url) || decideBrowserNavigation(url) !== "allow") return;
    const handle = tabs.activeBrowserHandle();
    hideOmnibox();
    if (!handle) return;
    void handle.loadURL(url).catch(() => {});
    if (!tabbarView.webContents.isDestroyed()) tabbarView.webContents.send("tabbar:omnibox-picked", { url });
    handle.focus(); // like a real browser after Enter: the page has the keyboard
  };
  const removeSuggestion = (payload: unknown) => {
    const url = parseUrlPayload(payload);
    if (url === null) return;
    history.store.remove(url);
    if (!tabbarView.webContents.isDestroyed()) {
      // A click in the popover blurred the field: hand the keyboard back before the tab bar re-queries.
      tabbarView.webContents.focus();
      tabbarView.webContents.send("tabbar:omnibox-refresh");
    }
  };
  const onOmniboxRemove = (e: Electron.IpcMainEvent, payload: unknown) => {
    if (fromOurOmnibox(e)) removeSuggestion(payload);
  };
  const onHistoryRemoveSuggestion = (e: Electron.IpcMainEvent, payload: unknown) => {
    if (fromOurTabbar(e)) removeSuggestion(payload);
  };
  const onOmniboxOpenHistory = (e: Electron.IpcMainEvent) => {
    if (!fromOurOmnibox(e)) return;
    hideOmnibox();
    tabs.openHistoryTab({ focus: true });
  };
  ipcMain.on("tabbar:omnibox-show", onOmniboxShow);
  ipcMain.on("tabbar:omnibox-hide", onOmniboxHide);
  ipcMain.on("omnibox:pick", onOmniboxPick);
  ipcMain.on("omnibox:remove", onOmniboxRemove);
  ipcMain.on("omnibox:open-history", onOmniboxOpenHistory);
  ipcMain.on("history:remove-suggestion", onHistoryRemoveSuggestion);
  ipcMain.on("tabbar:new-browser", onTabbarNewBrowser);
  ipcMain.on("tabbar:tools-menu", onTabbarToolsMenu);
  ipcMain.on("tabbar:tab-menu", onTabbarTabMenu);
  ipcMain.on("tabbar:activate", onTabbarActivate);
  ipcMain.on("tabbar:close", onTabbarClose);
  ipcMain.on("tabbar:reorder", onTabbarReorder);
  ipcMain.on("tabbar:toggle-panel", onTabbarTogglePanel);
  ipcMain.on("panel:theme", onPanelTheme);
  ipcMain.on("panel:language", onPanelLanguage);
  ipcMain.on("tab:language", onTabLanguage);
  ipcMain.on("tabbar:navigate", onTabbarNavigate);
  // Re-send current state when the tab bar (re)loads — it may have missed
  // snapshots emitted before its DOM was ready.
  tabbarView.webContents.on("did-finish-load", () => pushState(tabs.getSnapshot()));
  const onSystemThemeChanged = () => {
    // The OS appearance only decides how strong the glass tint is (the frontend ignores the OS).
    glassTintView?.setBackgroundColor(glassTint(lastResolvedForTint, nativeTheme.shouldUseDarkColors).color);
  };
  nativeTheme.on("updated", onSystemThemeChanged);

  // --- teardown ---
  // BaseWindow instances (and everything they capture — TabManager, the tab
  // views, the tabbar view) outlive a window close on macOS, since index.ts
  // recreates a window on dock "activate" without quitting the app. Without
  // this, every close/reopen cycle leaks the ipcMain listeners above plus
  // every tab's WebContentsView (renderer process stays alive).
  win.on("closed", () => {
    livePanels.delete(agentPanelView.webContents);
    unregisterMcpPanel?.();
    unregisterMcpPanel = null;
    ipcMain.removeListener("mcp:panel-ready", onMcpPanelReady);
    ipcMain.removeListener("mcp:task-reply", onMcpTaskReply);
    ipcMain.removeListener("mcp:task-changed", onMcpTaskChanged);
    stopPanelTimer();
    liveTabbarIds.delete(tabbarId);
    ipcMain.removeListener("tabbar:omnibox-show", onOmniboxShow);
    ipcMain.removeListener("tabbar:omnibox-hide", onOmniboxHide);
    ipcMain.removeListener("omnibox:pick", onOmniboxPick);
    ipcMain.removeListener("omnibox:remove", onOmniboxRemove);
    ipcMain.removeListener("omnibox:open-history", onOmniboxOpenHistory);
    ipcMain.removeListener("history:remove-suggestion", onHistoryRemoveSuggestion);
    ipcMain.removeListener("tabbar:new-browser", onTabbarNewBrowser);
    ipcMain.removeListener("tabbar:tools-menu", onTabbarToolsMenu);
    ipcMain.removeListener("tabbar:tab-menu", onTabbarTabMenu);
    ipcMain.removeListener("tabbar:activate", onTabbarActivate);
    ipcMain.removeListener("tabbar:close", onTabbarClose);
    ipcMain.removeListener("tabbar:reorder", onTabbarReorder);
    ipcMain.removeListener("tabbar:toggle-panel", onTabbarTogglePanel);
    ipcMain.removeListener("panel:theme", onPanelTheme);
    ipcMain.removeListener("panel:language", onPanelLanguage);
    ipcMain.removeListener("tab:language", onTabLanguage);
    unsubscribeLanguage();
    ipcMain.removeListener("tabbar:navigate", onTabbarNavigate);
    ipcMain.removeListener("tab:theme", onTabTheme);
    withdrawBrowserSettings();
    ipcMain.removeHandler("browser:command");
    ipcMain.removeHandler("browser:reveal-agent-tab");
    ipcMain.removeHandler("settings:open");
    ipcMain.removeHandler("traces:save");
    ipcMain.removeHandler("traces:read");
    ipcMain.removeHandler("traces:open");
    ipcMain.removeHandler("traces:list-tabs");
    // The panel's fixture, checkpoint journals and browser sessions die with the window.
    releasePanelOrphans(true);
    nativeTheme.removeListener("updated", onSystemThemeChanged);
    agentActivity.dispose();
    agentAwake.dispose();
    win.removeListener("minimize", onMinimize);
    win.removeListener("resize", hideOmnibox);
    win.removeListener("blur", hideOmnibox);
    tabs.destroyAll();
    tabbarView.webContents.close();
    // The panel's pending chat saves get through first; a quit waits for this flow too.
    void flushThenClose(pagePort(agentPanelView.webContents), { script: CHATS_FLUSH_SCRIPT });
    emptyView.webContents.close();
    omniboxView.webContents.close();
    // The probe stays until the orphan releases started above have finished (30 s at most): a release in
    // flight still counts as a fixture on the shared browser.
    void awaitSettled(() => sharedReleasesInFlight, FIXTURE_RELEASE_DRAIN_MS).then(unregisterFixtureBypass);
  });

  // --- menu ---
  // Rebuilt (not just mutated) whenever something it shows changes: a native menu
  // template has no live-binding mechanism, and Menu.setApplicationMenu is
  // process-global — fine for the current single-window app, revisit if
  // multi-window support is ever added.
  const rebuildMenu = () => {
    const menu = Menu.buildFromTemplate(
      buildMenuTemplate(
        {
        newBrowserTab: newUserBrowserTab,
        openSettings: () => void tabs.openSettingsTab(undefined, { focus: true }),
        openPasswords: () => void tabs.openPasswordsTab({ focus: true }),
        openHistory: () => void tabs.openHistoryTab({ focus: true }),
        closeTab: () => {
          const target = decideCloseTarget({
            activeTabId: tabs.getSnapshot().activeId,
          });
          if (target.kind === "tab") closeTabByUser(target.id);
        },
        closeWindow: () => win.close(),
        nextTab: () => tabs.nextTab(),
        prevTab: () => tabs.prevTab(),
        toggleAgentPanel: () => setPanelCollapsed(!panelCollapsed),
        revealActiveTab: () => {
          const id = tabs.getSnapshot().activeId;
          const target = id === null ? null : tabs.fileTargetOf(id);
          if (target) void revealStoredFile(target);
        },
        setCursorEnabled: (enabled) => {
          updateCursorSettings({ enabled });
          // Unticked: hide the overlay on the current page right away
          // (best effort). Re-enabling needs nothing: the next move's
          // show() makes it visible again.
          if (!enabled) {
            void browserController.hideCursorOverlay();
          }
        },
        },
        { isMac: process.platform === "darwin", appName: app.name, agentPanel: { collapsed: panelCollapsed }, reveal: { label: revealMenuLabel(process.platform, language.get()), enabled: lastRevealable }, lang: language.get() },
        effectiveCursor(),
      ),
    );
    Menu.setApplicationMenu(menu);
  };
  rebuildMenu();
  // A language change (reported by the ui) re-labels the native menus and re-sends every local shell page its dictionary.
  // The popups (tools, tab menu) and dialogs read the language when they open.
  const unsubscribeLanguage = language.onChange(() => {
    rebuildMenu();
    for (const { wc, page } of shellPages.values()) sendShellI18n(wc, page);
  });
  // The window starts with zero tabs and emits nothing: push the first snapshot so the empty state
  // shows (and the panel takes focus).
  pushState(tabs.getSnapshot());
  return win;
}
