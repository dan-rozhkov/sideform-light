import type { QaCheck, QaCheckResult } from "@sideform/browser-agent/agent/session";
import { canonicalJson } from "@/lib/tools/browser/replay/key";
import { cssString, locatorSelector, resolveInSnapshot, roleSelector, snapStamp, snapshotElements, type SnapshotElement } from "@/lib/tools/browser/replay/resolver";
import type { ReplayAction, ReplayLocator, ReplayRecording } from "@/lib/tools/browser/replay/types";

/** The bridge calls a replay needs. The shell's browser (shared or isolated) fits it. */
export interface ReplayBridge {
  open(args: { url: string }): Promise<unknown>;
  act(args: Record<string, unknown>): Promise<unknown>;
  snapshot(): Promise<unknown>;
  assert?(args: { checks: unknown[]; snapshotId?: string }): Promise<unknown>;
  fillLogin?(args: { label?: string; submit?: boolean }): Promise<unknown>;
}

export const REPLAY_WAIT_MS = 5_000;
/** A replay never runs longer than this, whatever the run's budget. */
export const REPLAY_TOTAL_MS = 90_000;
const FINAL_CHECKS_MAX_MS = 30_000;

/**
 * The time a replay may spend of the `remainingMs` the run has left: at most REPLAY_TOTAL_MS and a third of what is left,
 * so a live run that takes over keeps at least two thirds. `finalMs` of it is kept for the final checks.
 */
export function replayBudget(remainingMs: number): { totalMs: number; finalMs: number } {
  const totalMs = Math.max(0, Math.min(REPLAY_TOTAL_MS, Math.floor(remainingMs / 3)));
  return { totalMs, finalMs: Math.min(FINAL_CHECKS_MAX_MS, Math.floor(totalMs / 3)) };
}
const POLL_MS = 250;
const REASON_MAX_CHARS = 120;

/**
 * Why a replay stopped: `mismatch` = the page no longer fits the recording (no unique element, an action, check or
 * option that fails); `other` = anything else (a stop, no time, a limit of the replay itself). Only a mismatch says
 * the recording is stale.
 */
export type HandoffKind = "mismatch" | "other";

export type ReplayOutcome =
  | { ok: true; steps: number }
  | { ok: false; step: number; reason: string; kind: HandoffKind };

export interface RunReplayOptions {
  signal?: AbortSignal;
  /** Epoch ms after which the replay hands off. */
  deadlineAt?: number;
  waitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Called after each action that ran, with the count so far. */
  onStep?: (done: number) => void;
}

const asObject = (v: unknown): Record<string, unknown> => {
  let value = v;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return {};
    }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
};

/** A bridge answer that says it failed: an `error`, or `ok: false`. */
function failureOf(answer: unknown): string | undefined {
  const o = asObject(answer);
  if (typeof o.error === "string" && o.error) return o.error;
  return o.ok === false ? "the browser refused the action" : undefined;
}

/** True when an assert answer holds a pass and no error. */
export function assertPassed(answer: unknown): boolean {
  const o = asObject(answer);
  if (failureOf(answer)) return false;
  if (Array.isArray(o.results) && o.results.length > 0) return o.results.every((r) => asObject(r).passed === true);
  return o.passed === true;
}

const describe = (l: ReplayLocator): string => (l.kind === "role" ? `role ${l.role}${l.name ? ` "${l.name}"` : ""}` : `${l.kind} "${l.value}"`).slice(0, 80);

type Target = { target: string } | { index: number; snapshotId: string };

class Handoff extends Error {
  readonly kind: HandoffKind;
  constructor(message: string, kind: HandoffKind = "mismatch") {
    super(message);
    this.kind = kind;
  }
}

/**
 * Replays recorded actions on a bridge, with no model. Every locator resolves to exactly one element (waiting up to
 * `waitMs` for it to appear) or the replay stops: `step` is the number of actions that ran, `reason` is short and has
 * no typed text.
 */
export async function runReplay(bridge: ReplayBridge, actions: readonly ReplayAction[], opts: RunReplayOptions = {}): Promise<ReplayOutcome> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const waitMs = opts.waitMs ?? REPLAY_WAIT_MS;

  const checkLive = () => {
    if (opts.signal?.aborted) throw new Handoff("aborted", "other");
    if (opts.deadlineAt !== undefined && now() > opts.deadlineAt) throw new Handoff("replay ran out of time", "other");
  };

  /** Polls `attempt` until it gives a value or `waitMs` passes. `attempt` may throw Handoff to stop at once. */
  const waitFor = async <T,>(attempt: () => Promise<T | undefined>): Promise<T | undefined> => {
    const end = now() + waitMs;
    for (;;) {
      checkLive();
      const got = await attempt();
      if (got !== undefined) return got;
      if (now() >= end) return undefined;
      await sleep(POLL_MS);
    }
  };

  const assertOnce = async (checks: QaCheck[]): Promise<boolean> => {
    if (!bridge.assert) throw new Handoff("this browser cannot run checks", "other");
    try {
      return assertPassed(await bridge.assert({ checks }));
    } catch {
      return false;
    }
  };

  const MAX_VERIFY = 20;
  /** The snapshot lists at most this many options of a select, and at most this many elements. */
  const MAX_SNAPSHOT_SELECTS = 120;
  const takeSnapshot = async () => {
    try {
      return snapshotElements(await bridge.snapshot());
    } catch {
      return { elements: [] as SnapshotElement[] };
    }
  };

  /** A locator as one element: a selector (unique on the page) or a snapshot position; `element` is set for the latter. */
  const resolveElement = async (locator: ReplayLocator): Promise<{ target: Target; element?: SnapshotElement }> => {
    const selector = locatorSelector(locator);
    const found = await waitFor<{ target: Target; element?: SnapshotElement }>(async () => {
      if (selector !== undefined) return (await assertOnce([{ type: "count", selector, equals: 1 }])) ? { target: { target: selector } } : undefined;
      const { snapshotId, elements } = await takeSnapshot();
      if (!snapshotId) return undefined;
      const byIndex = (index: number) => ({ target: { index, snapshotId }, element: elements.find((e) => e.index === index) });
      const hit = resolveInSnapshot(locator, elements);
      if (hit.kind === "many") throw new Handoff(`more than one element matches ${describe(locator)}`);
      if (hit.kind === "one") return byIndex(hit.index);
      if (hit.kind === "none") return undefined;
      // The snapshot's role can be synthetic and lacks href, type, size: confirm each candidate on the page.
      if (hit.candidates.length > MAX_VERIFY) throw new Handoff(`too many elements to tell which is ${describe(locator)}`);
      const rs = roleSelector(locator.kind === "role" ? locator.role : "");
      const confirmed: number[] = [];
      for (const index of hit.candidates) {
        if (await assertOnce([{ type: "count", selector: `:is(${rs})${snapStamp(snapshotId, index)}`, equals: 1 }])) confirmed.push(index);
      }
      if (confirmed.length > 1) throw new Handoff(`more than one element matches ${describe(locator)}`);
      return confirmed.length === 1 ? byIndex(confirmed[0]!) : undefined;
    });
    if (!found) throw new Handoff(`no unique element for ${describe(locator)}`);
    return found;
  };
  const resolve = async (locator: ReplayLocator): Promise<Target> => (await resolveElement(locator)).target;

  /**
   * A select needs `index` + `snapshotId` and the option's visible TEXT; the recording holds the option VALUE. The
   * select is found in a fresh snapshot (for a selector: the listed select that carries the selector's match) and
   * the option text is the one whose position holds that value. Anything unclear is a hand-off.
   */
  const resolveSelect = async (locator: ReplayLocator, value: string): Promise<Record<string, unknown>> => {
    const first = await resolveElement(locator);
    let at: { index: number; snapshotId: string; element?: SnapshotElement };
    if ("index" in first.target) {
      at = { ...first.target, element: first.element };
    } else {
      const selector = first.target.target;
      // One look, no polling: the selector matched exactly one element already, so a miss here is structural.
      const { snapshotId, elements } = await takeSnapshot();
      let hit: typeof at | undefined;
      if (snapshotId) {
        for (const el of elements.filter((e) => (e.tag ?? "").toLowerCase() === "select").slice(0, MAX_SNAPSHOT_SELECTS)) {
          if (await assertOnce([{ type: "count", selector: `:is(${selector})${snapStamp(snapshotId, el.index)}`, equals: 1 }])) {
            hit = { index: el.index, snapshotId, element: el };
            break;
          }
        }
      }
      if (!hit) throw new Handoff(`${describe(locator)} is not a listed select`);
      at = hit;
    }
    const options = at.element?.options;
    if ((at.element?.tag ?? "").toLowerCase() !== "select" || !options) throw new Handoff(`${describe(locator)} is not a select`);
    const stamp = `select${snapStamp(at.snapshotId, at.index)}`;
    // The snapshot lists options flat; with an option group or a separator the DOM positions drift from it.
    if (!(await assertOnce([{ type: "count", selector: `${stamp} optgroup, ${stamp} hr`, equals: 0 }]))) {
      throw new Handoff("the select has option groups or separators", "other");
    }
    // Prefer the option whose text equals the value (the usual case), then the others.
    const order = options.map((_, k) => k).sort((x, y) => Number(options[y] === value) - Number(options[x] === value));
    for (const k of order) {
      const same = `${stamp} > option:nth-child(${k + 1})`;
      const hasValue = await assertOnce([{ type: "count", selector: `${same}[value=${cssString(value)}]`, equals: 1 }]);
      const textIsValue = !hasValue && options[k] === value && (await assertOnce([{ type: "count", selector: `${same}:not([value])`, equals: 1 }]));
      if (!hasValue && !textIsValue) continue;
      // The page picks the FIRST option with this text: a later twin would select another option.
      if (options.indexOf(options[k]!) !== k) throw new Handoff("two options share the recorded option's text", "other");
      return { text: options[k], index: at.index, snapshotId: at.snapshotId };
    }
    throw new Handoff("the recorded option was not found");
  };

  const act = async (args: Record<string, unknown>, what: string) => {
    let answer: unknown;
    try {
      answer = await bridge.act(args);
    } catch {
      throw new Handoff(`${what} failed`);
    }
    if (failureOf(answer)) throw new Handoff(`${what} failed`);
  };

  const run = async (a: ReplayAction): Promise<void> => {
    switch (a.op) {
      case "goto": {
        let answer: unknown;
        try {
          answer = await bridge.open({ url: a.url });
        } catch {
          throw new Handoff("open failed", "other");
        }
        if (failureOf(answer)) throw new Handoff("open failed", "other");
        return;
      }
      case "back":
      case "forward":
      case "reload":
        return act({ action: a.op }, a.op);
      case "viewport":
        // A recording without its device (older, or unknown) cannot be replayed faithfully.
        if (typeof a.device !== "string") throw new Handoff("the viewport device is unknown", "other");
        return act(
          a.device === "custom" ? { action: "viewport", device: "custom", width: a.width, height: a.height, mobile: a.mobile === true } : { action: "viewport", device: a.device },
          "viewport",
        );
      case "press":
        return a.locator ? act({ action: "press", key: a.key, ...(await resolve(a.locator)) }, "press") : act({ action: "press", key: a.key }, "press");
      case "click":
      case "hover":
        return act({ action: a.op, ...(await resolve(a.locator)) }, a.op);
      case "fill":
        return act({ action: "type", text: a.text, ...(await resolve(a.locator)) }, "fill");
      case "select":
        return act({ action: "select", ...(await resolveSelect(a.locator, a.value)) }, "select");
      case "fill_login": {
        if (!bridge.fillLogin) throw new Handoff("saved logins are unavailable", "other");
        let answer: unknown;
        try {
          answer = await bridge.fillLogin({ ...(a.label ? { label: a.label } : {}), ...(a.submit !== undefined ? { submit: a.submit } : {}) });
        } catch {
          throw new Handoff("saved login failed", "other");
        }
        if (failureOf(answer)) throw new Handoff("saved login failed", "other");
        return;
      }
      case "expect": {
        const ok = await waitFor<true>(async () => ((await assertOnce([a.check])) ? true : undefined));
        if (!ok) throw new Handoff(`check ${a.check.type} did not pass`);
        return;
      }
    }
  };

  let done = 0;
  try {
    for (const a of actions) {
      checkLive();
      await run(a);
      done++;
      opts.onStep?.(done);
    }
    return { ok: true, steps: done };
  } catch (err) {
    const reason = err instanceof Handoff ? err.message : "replay failed";
    return { ok: false, step: done, reason: reason.slice(0, REASON_MAX_CHARS), kind: err instanceof Handoff ? err.kind : "other" };
  }
}

export type ReplayAttempt =
  | { done: true; steps: number; checkResults: QaCheckResult[] }
  | { done: false; step: number; reason: string; kind: HandoffKind };

/** The recorded final checks plus the call's own, once each (same JSON = same check). */
export function mergeChecks(...lists: Array<readonly QaCheck[] | undefined>): QaCheck[] {
  const seen = new Set<string>();
  const out: QaCheck[] = [];
  for (const c of lists.flat()) {
    if (!c) continue;
    const k = canonicalJson(c);
    if (!seen.has(k)) {
      seen.add(k);
      out.push(c);
    }
  }
  return out;
}

/**
 * The whole replay of one recording: the actions, then the final checks (`runFinal` runs them and gives their results).
 * `done: true` only when every action ran, the recording is not partial, something proves the result (an expect or a
 * check) and every final check passed. Anything else is a hand-off at `step` actions.
 */
export async function attemptReplay(
  bridge: ReplayBridge,
  recording: Pick<ReplayRecording, "actions" | "partial" | "finalChecks">,
  ownChecks: readonly QaCheck[] | undefined,
  runFinal: (checks: QaCheck[]) => Promise<QaCheckResult[]>,
  opts: RunReplayOptions = {},
): Promise<ReplayAttempt> {
  const out = await runReplay(bridge, recording.actions, opts);
  if (!out.ok) return { done: false, step: out.step, reason: out.reason, kind: out.kind };
  const all = recording.actions.length;
  if (recording.partial) return { done: false, step: all, reason: "the recording stops at a secret or a gap", kind: "other" };
  const checks = mergeChecks(recording.finalChecks, ownChecks);
  if (checks.length === 0 && !recording.actions.some((a) => a.op === "expect")) return { done: false, step: all, reason: "nothing in the recording proves the result", kind: "other" };
  const checkResults = checks.length > 0 ? await runFinal(checks) : [];
  if (checkResults.some((r) => !r.passed)) return { done: false, step: all, reason: "a final check did not pass", kind: "mismatch" };
  return { done: true, steps: all, checkResults };
}
