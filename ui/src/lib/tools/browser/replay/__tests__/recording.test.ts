import type { BrowseTraceStep } from "@sideform/browser-agent/agent/session";
import { describe, expect, it } from "vitest";
import { buildRecording, replayableCheck } from "@/lib/tools/browser/replay/recording";
import { REPLAY_MAX_ACTIONS } from "@/lib/tools/browser/replay/types";

type Repro = NonNullable<BrowseTraceStep["repro"]>;
const step = (repro: Repro | undefined, extra: Partial<BrowseTraceStep> = {}): BrowseTraceStep => ({
  index: 0, tool: "browse_act", args: {}, startedAt: 0, endedAt: 1, ok: true, ...(repro ? { repro } : {}), ...extra,
});
const TEXT = { type: "text", text: "Hi" } as const;
const GO = { op: "click", locator: { kind: "testid", value: "go" } } as const;
const base = { key: "k", goal: "g", now: 5 };

describe("buildRecording", () => {
  it("keeps the replayable ops of ok steps in order and drops failed steps and failed expects", () => {
    const rec = buildRecording({
      ...base,
      steps: [
        step([{ op: "goto", url: "https://a.test" }]),
        step([GO], { ok: false }),
        step(
          [{ op: "fill", locator: { kind: "label", value: "Q" }, text: "abc" }, { op: "press", key: "Enter" }, { op: "viewport", viewport: { width: 400, height: 800 } }],
          { args: { actions: [{ action: "type" }, { action: "press" }, { action: "viewport", device: "custom", width: 400, height: 800, mobile: true }] } },
        ),
        step([{ op: "expect", check: TEXT, passed: false }, { op: "expect", check: TEXT, passed: true }]),
      ],
    });
    expect(rec?.actions).toEqual([
      { op: "goto", url: "https://a.test" },
      { op: "fill", locator: { kind: "label", value: "Q" }, text: "abc" },
      { op: "press", key: "Enter" },
      { op: "viewport", device: "custom", width: 400, height: 800, mobile: true },
      { op: "expect", check: TEXT },
    ]);
    expect(rec).toMatchObject({ partial: false, uses: 0, createdAt: 5, lastUsedAt: 5 });
  });

  it("records a preset viewport by its device, and a viewport with unknown device args stops the recording", () => {
    const vp = { op: "viewport", viewport: { width: 393, height: 852 } } as const;
    const preset = buildRecording({
      ...base,
      steps: [step([vp], { args: { action: "viewport", device: "iphone-15" } }), step([{ op: "expect", check: TEXT, passed: true }])],
    });
    expect(preset?.actions[0]).toEqual({ op: "viewport", device: "iphone-15", width: 393, height: 852 });
    const unknown = buildRecording({ ...base, steps: [step([{ op: "expect", check: TEXT, passed: true }, vp, GO], { args: {} })] });
    expect(unknown?.partial).toBe(true);
    expect(unknown?.actions).toEqual([{ op: "expect", check: TEXT }]);
    const mismatch = buildRecording({
      ...base,
      steps: [step([{ op: "expect", check: TEXT, passed: true }, { op: "viewport", viewport: { width: 1, height: 2 } }], { args: { action: "viewport", device: "custom", width: 400, height: 800 } })],
    });
    expect(mismatch?.partial).toBe(true);
  });

  it("a secret fill truncates the recording and marks it partial", () => {
    const rec = buildRecording({
      ...base,
      steps: [step([{ op: "expect", check: TEXT, passed: true }, { op: "fill", locator: { kind: "label", value: "Password" }, secret: true }, GO])],
    });
    expect(rec?.partial).toBe(true);
    expect(rec?.actions).toEqual([{ op: "expect", check: TEXT }]);
    expect(JSON.stringify(rec)).not.toContain("Password");
  });

  it.each([
    ["a gap", { op: "gap", gap: "iframe" }],
    ["a redacted url", { op: "goto", url: "https://a.test/?t=x", urlRedacted: true }],
    ["a click without a locator", { op: "click" }],
  ] as const)("%s truncates", (_n, r) => {
    const rec = buildRecording({ ...base, steps: [step([{ op: "expect", check: TEXT, passed: true }, r as Repro[number], GO])] });
    expect(rec?.partial).toBe(true);
    expect(rec?.actions).toHaveLength(1);
  });

  it("maps browse_fill_login to fill_login from the step args and stores no secret", () => {
    const rec = buildRecording({
      ...base,
      steps: [
        step([{ op: "gap", gap: "browse_fill_login" }], { tool: "browse_fill_login", args: { label: " work ", submit: true, password: "p" } }),
        step([{ op: "expect", check: TEXT, passed: true }]),
      ],
    });
    expect(rec?.actions[0]).toEqual({ op: "fill_login", label: "work", submit: true });
    expect(rec?.partial).toBe(false);
    expect(JSON.stringify(rec)).not.toContain('"p"');
  });

  it("puts the replayed prefix first", () => {
    const rec = buildRecording({ ...base, prefix: [{ op: "goto", url: "https://a.test" }], steps: [step([GO, { op: "expect", check: TEXT, passed: true }])] });
    expect(rec?.actions.map((a) => a.op)).toEqual(["goto", "click", "expect"]);
  });

  it("over the action cap: not saved; exactly at the cap: saved", () => {
    const clicks = (n: number) => step(Array.from({ length: n }, () => GO));
    const proof = step([{ op: "expect", check: TEXT, passed: true }]);
    expect(buildRecording({ ...base, steps: [clicks(REPLAY_MAX_ACTIONS), proof] })).toBeUndefined();
    expect(buildRecording({ ...base, steps: [clicks(REPLAY_MAX_ACTIONS - 1), proof] })?.actions).toHaveLength(REPLAY_MAX_ACTIONS);
  });

  it("needs proof: an expect or a final check", () => {
    expect(buildRecording({ ...base, steps: [step([GO])] })).toBeUndefined();
    expect(buildRecording({ ...base, steps: [step([GO])], finalChecks: [TEXT] })?.finalChecks).toEqual([TEXT]);
  });
});

describe("replayableCheck", () => {
  it("keeps index-free checks and turns an index into the locator's selector, or drops it", () => {
    expect(replayableCheck(TEXT)).toBe(TEXT);
    expect(replayableCheck({ type: "element", index: 3, state: "visible" }, { kind: "testid", value: "x" })).toEqual({ type: "element", state: "visible", selector: '[data-testid="x"]' });
    expect(replayableCheck({ type: "value", index: 3, equals: "a" }, { kind: "role", role: "textbox" })).toBeUndefined();
    expect(replayableCheck({ type: "value", index: 3, selector: "#a", equals: "a" })).toEqual({ type: "value", selector: "#a", equals: "a" });
  });
});
