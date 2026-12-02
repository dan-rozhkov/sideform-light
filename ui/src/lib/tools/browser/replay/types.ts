import type { BrowseTraceStep, QaCheck } from "@sideform/browser-agent/agent/session";

type ReproAction = NonNullable<BrowseTraceStep["repro"]>[number];
export type ReplayLocator = NonNullable<ReproAction["locator"]>;

/** One replayable action of a recording. Typed text of a secret field and saved passwords are never stored. */
export type ReplayAction =
  | { op: "goto"; url: string }
  | { op: "click" | "hover"; locator: ReplayLocator }
  | { op: "fill"; locator: ReplayLocator; text: string }
  | { op: "select"; locator: ReplayLocator; value: string }
  | { op: "press"; key: string; locator?: ReplayLocator }
  | { op: "back" | "forward" | "reload" }
  /** `device` (a preset, `custom` or `reset`) and `mobile` come from the browse_act args; width and height are what it set. */
  | { op: "viewport"; device: string; width: number; height: number; mobile?: boolean }
  | { op: "expect"; check: QaCheck }
  | { op: "fill_login"; label?: string; submit?: boolean };

export interface ReplayRecording {
  key: string;
  goal: string;
  createdAt: number;
  lastUsedAt: number;
  uses: number;
  actions: ReplayAction[];
  /** The run hit a secret or a gap here: replay hands off at the end of `actions`. */
  partial: boolean;
  finalChecks: QaCheck[];
}

export const REPLAY_MAX_ACTIONS = 60;
