import type { BrowseTraceStep, QaCheck } from "@sideform/browser-agent/agent/session";
import { locatorSelector } from "@/lib/tools/browser/replay/resolver";
import { REPLAY_MAX_ACTIONS, type ReplayAction, type ReplayLocator, type ReplayRecording } from "@/lib/tools/browser/replay/types";

type Repro = NonNullable<BrowseTraceStep["repro"]>[number];

/**
 * A check that an `index` named (a snapshot position, stale on the next run) becomes a selector from the check's
 * locator; without a usable selector it cannot be replayed (undefined).
 */
export function replayableCheck(check: QaCheck, checkLocator?: ReplayLocator): QaCheck | undefined {
  if (check.type !== "element" && check.type !== "value") return check;
  if (check.index === undefined) return check;
  const { index: _index, ...rest } = check;
  if (rest.selector !== undefined) return rest;
  const selector = checkLocator ? locatorSelector(checkLocator) : undefined;
  return selector ? { ...rest, selector } : undefined;
}

/** `undefined` = skip this action, `"stop"` = truncate here (a secret or a gap), else the action. */
function actionOf(r: Repro, viewportArgs: Record<string, unknown> | undefined): ReplayAction | "stop" | undefined {
  switch (r.op) {
    case "goto":
      return r.url && !r.urlRedacted ? { op: "goto", url: r.url } : "stop";
    case "click":
    case "hover":
      return r.locator ? { op: r.op, locator: r.locator } : "stop";
    case "fill":
      return r.secret || !r.locator || typeof r.text !== "string" ? "stop" : { op: "fill", locator: r.locator, text: r.text };
    case "select":
      return r.locator && typeof r.value === "string" ? { op: "select", locator: r.locator, value: r.value } : "stop";
    case "press":
      return r.key ? { op: "press", key: r.key, ...(r.locator ? { locator: r.locator } : {}) } : "stop";
    case "back":
    case "forward":
    case "reload":
      return { op: r.op };
    case "viewport":
      return viewportAction(r.viewport, viewportArgs) ?? "stop";
    case "expect": {
      if (r.passed !== true || !r.check) return undefined;
      const check = replayableCheck(r.check, r.checkLocator);
      return check ? { op: "expect", check } : undefined;
    }
    default:
      return "stop";
  }
}

/** The viewport entries of a browse_act step's args (a single action or a batch), in order. */
function viewportArgsOf(args: unknown): Record<string, unknown>[] {
  const a = asObject(args);
  const entries = Array.isArray(a.actions) ? a.actions : [a];
  return entries.map(asObject).filter((e) => e.action === "viewport");
}

/**
 * A viewport repro only holds width and height; the device and the mobile flag come from the step args. Without a known
 * device, or when the args do not fit what was set, a replay as desktop could pass a mobile scenario: undefined = stop.
 */
function viewportAction(viewport: { width: number; height: number } | undefined, args: Record<string, unknown> | undefined): ReplayAction | undefined {
  if (!viewport || !args || typeof args.device !== "string") return undefined;
  if (args.device === "custom") {
    if (args.width !== viewport.width || args.height !== viewport.height) return undefined;
    return { op: "viewport", device: "custom", width: viewport.width, height: viewport.height, mobile: args.mobile === true };
  }
  return { op: "viewport", device: args.device, width: viewport.width, height: viewport.height };
}

const asObject = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

export interface BuildRecordingInput {
  key: string;
  goal: string;
  steps: readonly BrowseTraceStep[];
  /** Actions a replay already ran before the live run took over; they come first. */
  prefix?: readonly ReplayAction[];
  /** Passed checks of the run's last `qa_assert`, plus the call's own checks. */
  finalChecks?: readonly QaCheck[];
  now?: number;
}

/**
 * The recording of a finished run, from the trace steps with `ok: true` in order. A secret fill or a gap truncates it
 * (`partial`). More than REPLAY_MAX_ACTIONS actions, or nothing that proves the result (no expect, no final check):
 * undefined, do not save.
 */
export function buildRecording(input: BuildRecordingInput): ReplayRecording | undefined {
  const actions: ReplayAction[] = [...(input.prefix ?? [])];
  let partial = false;
  outer: for (const step of input.steps) {
    if (!step.ok) continue;
    if (step.tool === "browse_fill_login") {
      const args = asObject(step.args);
      actions.push({
        op: "fill_login",
        ...(typeof args.label === "string" && args.label.trim() ? { label: args.label.trim() } : {}),
        ...(typeof args.submit === "boolean" ? { submit: args.submit } : {}),
      });
      continue;
    }
    const viewports = step.tool === "browse_act" ? viewportArgsOf(step.args) : [];
    let viewportAt = 0;
    for (const r of step.repro ?? []) {
      const a = actionOf(r, r.op === "viewport" ? viewports[viewportAt++] : undefined);
      if (a === "stop") {
        partial = true;
        break outer;
      }
      if (a) actions.push(a);
    }
  }
  if (actions.length > REPLAY_MAX_ACTIONS) return undefined;
  const finalChecks = [...(input.finalChecks ?? [])];
  if (!actions.some((a) => a.op === "expect") && finalChecks.length === 0) return undefined;
  const now = input.now ?? Date.now();
  return { key: input.key, goal: input.goal, createdAt: now, lastUsedAt: now, uses: 0, actions, partial, finalChecks };
}
