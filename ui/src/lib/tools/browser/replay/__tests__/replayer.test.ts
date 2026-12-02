import { describe, expect, it, vi } from "vitest";
import { INSTANT, replayBridge, replayRecordingOf } from "@/lib/tools/browser/__tests__/helpers";
import { attemptReplay, replayBudget, runReplay, type ReplayBridge } from "@/lib/tools/browser/replay/replayer";
import type { ReplayAction } from "@/lib/tools/browser/replay/types";

const asBridge = (b: unknown) => b as ReplayBridge;
const TEXT = { type: "text", text: "Hi" } as const;
const passResults = (checks: unknown[]) => Promise.resolve((checks as (typeof TEXT)[]).map((check) => ({ check, passed: true })));

describe("runReplay", () => {
  it("runs navigation, selector and snapshot locators through the bridge", async () => {
    const bridge = replayBridge();
    const actions: ReplayAction[] = [
      { op: "goto", url: "https://a.test" },
      { op: "click", locator: { kind: "testid", value: "go" } },
      { op: "fill", locator: { kind: "role", role: "button", name: "go" }, text: "abc" },
      { op: "press", key: "Enter" },
      { op: "reload" },
      { op: "viewport", device: "custom", width: 400, height: 800, mobile: true },
      { op: "expect", check: TEXT },
    ];
    expect(await runReplay(asBridge(bridge), actions, INSTANT)).toEqual({ ok: true, steps: 7 });
    expect(bridge.open).toHaveBeenCalledWith({ url: "https://a.test" });
    expect(bridge.assert).toHaveBeenCalledWith({ checks: [{ type: "count", selector: '[data-testid="go"]', equals: 1 }] });
    expect(bridge.act.mock.calls.map((c) => c[0])).toEqual([
      { action: "click", target: '[data-testid="go"]' },
      { action: "type", text: "abc", index: 0, snapshotId: "s1" },
      { action: "press", key: "Enter" },
      { action: "reload" },
      { action: "viewport", device: "custom", width: 400, height: 800, mobile: true },
    ]);
  });

  it("replays a preset viewport by device, and hands off when the device is unknown", async () => {
    const bridge = replayBridge();
    expect(await runReplay(asBridge(bridge), [{ op: "viewport", device: "iphone-15", width: 393, height: 852 }], INSTANT)).toEqual({ ok: true, steps: 1 });
    expect(bridge.act).toHaveBeenCalledWith({ action: "viewport", device: "iphone-15" });
    const old = { op: "viewport", width: 400, height: 800 } as unknown as ReplayAction;
    expect(await runReplay(asBridge(replayBridge()), [old], INSTANT)).toMatchObject({ ok: false, step: 0, reason: "the viewport device is unknown" });
  });

  it("zero matches hands off at that step; two matches hand off at once; nothing is guessed", async () => {
    const none = replayBridge({ snapshot: vi.fn(async () => ({ snapshotId: "s", elements: [] })) });
    const r1 = await runReplay(asBridge(none), [{ op: "reload" }, { op: "click", locator: { kind: "text", value: "Go" } }], INSTANT);
    expect(r1).toMatchObject({ ok: false, step: 1, reason: 'no unique element for text "Go"' });
    const many = replayBridge({ snapshot: vi.fn(async () => ({ snapshotId: "s", elements: [{ index: 0, label: "Go" }, { index: 1, label: "Go" }] })) });
    const r2 = await runReplay(asBridge(many), [{ op: "click", locator: { kind: "text", value: "Go" } }], { sleep: async () => undefined, waitMs: 60_000 });
    expect(r2).toMatchObject({ ok: false, step: 0 });
    expect(many.snapshot).toHaveBeenCalledTimes(1);
    expect(many.act).not.toHaveBeenCalled();
  });

  it("a selector that is not unique hands off", async () => {
    const bridge = replayBridge({ assert: vi.fn(async () => ({ ok: true, passed: false, results: [{ passed: false }] })) });
    expect(await runReplay(asBridge(bridge), [{ op: "click", locator: { kind: "css", value: ".x" } }], INSTANT)).toMatchObject({ ok: false, step: 0 });
    expect(bridge.act).not.toHaveBeenCalled();
  });

  it("waits for a control to appear, polling until it does", async () => {
    let calls = 0;
    const bridge = replayBridge({
      snapshot: vi.fn(async () => (++calls < 3 ? { snapshotId: "s", elements: [] } : { snapshotId: "s", elements: [{ index: 4, tag: "button", label: "Go" }] })),
    });
    const sleep = vi.fn(async () => undefined);
    const out = await runReplay(asBridge(bridge), [{ op: "click", locator: { kind: "text", value: "Go" } }], { sleep, waitMs: 5000 });
    expect(out).toEqual({ ok: true, steps: 1 });
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(bridge.act).toHaveBeenCalledWith({ action: "click", index: 4, snapshotId: "s" });
  });

  it.each([
    ["an act error", { act: vi.fn(async () => ({ error: "nope" })) }, { op: "reload" }],
    ["an act that throws", { act: vi.fn(async () => { throw new Error("x"); }) }, { op: "back" }],
    ["a failed open", { open: vi.fn(async () => ({ error: "dns" })) }, { op: "goto", url: "https://a.test" }],
    ["a failing login", { fillLogin: vi.fn(async () => ({ ok: false })) }, { op: "fill_login", label: "w" }],
    ["a missing fillLogin", {}, { op: "fill_login" }],
    ["a failing expect", { assert: vi.fn(async () => ({ ok: true, passed: false, results: [{ passed: false }] })) }, { op: "expect", check: TEXT }],
  ] as const)("hands off on %s", async (_n, over, action) => {
    const out = await runReplay(asBridge(replayBridge(over)), [action as ReplayAction], INSTANT);
    expect(out).toMatchObject({ ok: false, step: 0 });
  });

  it("fill_login passes only label and submit", async () => {
    const fillLogin = vi.fn(async () => ({ ok: true }));
    await runReplay(asBridge(replayBridge({ fillLogin })), [{ op: "fill_login", label: "work", submit: true }], INSTANT);
    expect(fillLogin).toHaveBeenCalledWith({ label: "work", submit: true });
  });

  it("stops on abort and on the deadline", async () => {
    const ac = new AbortController();
    ac.abort();
    expect(await runReplay(asBridge(replayBridge()), [{ op: "reload" }], { ...INSTANT, signal: ac.signal })).toMatchObject({ ok: false, step: 0, reason: "aborted" });
    expect(await runReplay(asBridge(replayBridge()), [{ op: "reload" }], { ...INSTANT, deadlineAt: 1, now: () => 2 })).toMatchObject({ ok: false, step: 0 });
  });
});

describe("attemptReplay", () => {
  const actions: ReplayAction[] = [{ op: "reload" }, { op: "expect", check: TEXT }];

  it("done when the actions ran and the final checks pass (recorded plus own, once each)", async () => {
    const runFinal = vi.fn(passResults);
    const rec = replayRecordingOf(actions, { finalChecks: [TEXT] });
    const out = await attemptReplay(asBridge(replayBridge()), rec, [TEXT, { type: "url", contains: "a" }], runFinal, INSTANT);
    expect(out).toMatchObject({ done: true, steps: 2 });
    expect(runFinal).toHaveBeenCalledWith([TEXT, { type: "url", contains: "a" }]);
  });

  it("a failed final check hands off after all actions", async () => {
    const runFinal = async (checks: unknown[]) => (checks as (typeof TEXT)[]).map((check) => ({ check, passed: false }));
    const out = await attemptReplay(asBridge(replayBridge()), replayRecordingOf(actions), [TEXT], runFinal, INSTANT);
    expect(out).toEqual({ done: false, step: 2, reason: "a final check did not pass", kind: "mismatch" });
  });

  it("a partial recording replays its prefix, then hands off", async () => {
    const out = await attemptReplay(asBridge(replayBridge()), replayRecordingOf(actions, { partial: true }), undefined, passResults, INSTANT);
    expect(out).toMatchObject({ done: false, step: 2 });
  });

  it("no proof at all is a hand-off", async () => {
    const out = await attemptReplay(asBridge(replayBridge()), replayRecordingOf([{ op: "reload" }]), undefined, passResults, INSTANT);
    expect(out).toMatchObject({ done: false, step: 1 });
  });

  it("a mismatch mid-way hands off at that step", async () => {
    const bridge = replayBridge({ snapshot: vi.fn(async () => ({ snapshotId: "s", elements: [] })) });
    const rec = replayRecordingOf([{ op: "reload" }, { op: "click", locator: { kind: "text", value: "Go" } }, { op: "expect", check: TEXT }]);
    expect(await attemptReplay(asBridge(bridge), rec, undefined, passResults, INSTANT)).toMatchObject({ done: false, step: 1, kind: "mismatch" });
  });

  it("the hand-off kind: a page mismatch is `mismatch`; a stop, no time, a partial recording or no proof are `other`", async () => {
    const rec = replayRecordingOf([{ op: "reload" }, { op: "expect", check: TEXT }]);
    const aborted = new AbortController();
    aborted.abort();
    expect(await attemptReplay(asBridge(replayBridge()), rec, undefined, passResults, { ...INSTANT, signal: aborted.signal })).toMatchObject({ kind: "other" });
    expect(await attemptReplay(asBridge(replayBridge()), rec, undefined, passResults, { ...INSTANT, deadlineAt: 1, now: () => 2 })).toMatchObject({ reason: "replay ran out of time", kind: "other" });
    expect(await attemptReplay(asBridge(replayBridge()), { ...rec, partial: true }, undefined, passResults, INSTANT)).toMatchObject({ kind: "other" });
    expect(await attemptReplay(asBridge(replayBridge()), replayRecordingOf([{ op: "reload" }]), undefined, passResults, INSTANT)).toMatchObject({ kind: "other" });
    const failedAct = replayBridge({ act: vi.fn(async () => ({ error: "x" })) });
    expect(await attemptReplay(asBridge(failedAct), rec, undefined, passResults, INSTANT)).toMatchObject({ kind: "mismatch" });
  });
});

describe("runReplay select", () => {
  const SELECT = { index: 3, tag: "select", label: "Country", options: ["Select...", "Germany", "France"] };
  const stamped = (sel: string, k: number) => sel.includes('[data-pen-snap="s1:3"]') && sel.includes(`option:nth-child(${k})`);
  const bridgeFor = (hasOption: (selector: string) => boolean, extra: Record<string, unknown> = {}) =>
    replayBridge({
      snapshot: vi.fn(async () => ({ snapshotId: "s1", elements: [SELECT] })),
      assert: vi.fn(async (a: { checks: Array<{ selector: string }> }) => {
        const sel = a.checks[0]!.selector;
        const passed = sel.includes("option:nth-child") ? hasOption(sel) : true;
        return { ok: true, passed, results: [{ passed }] };
      }),
      ...extra,
    });

  it("a snapshot-located select sends index, snapshotId and the option TEXT, not the value", async () => {
    const bridge = bridgeFor((sel) => stamped(sel, 2) && sel.includes('[value="de"]'));
    const out = await runReplay(asBridge(bridge), [{ op: "select", locator: { kind: "label", value: "Country" }, value: "de" }], INSTANT);
    expect(out).toEqual({ ok: true, steps: 1 });
    expect(bridge.act).toHaveBeenCalledWith({ action: "select", text: "Germany", index: 3, snapshotId: "s1" });
    expect(bridge.act.mock.calls[0]![0]).not.toHaveProperty("value");
  });

  it("a CSS locator still goes through a fresh snapshot (index + snapshotId)", async () => {
    const bridge = bridgeFor((sel) => stamped(sel, 3) && sel.includes('[value="fr"]'));
    const out = await runReplay(asBridge(bridge), [{ op: "select", locator: { kind: "css", value: "#country" }, value: "fr" }], INSTANT);
    expect(out).toEqual({ ok: true, steps: 1 });
    expect(bridge.act).toHaveBeenCalledWith({ action: "select", text: "France", index: 3, snapshotId: "s1" });
    const selectors = bridge.assert.mock.calls.map((c) => (c[0] as { checks: Array<{ selector: string }> }).checks[0]!.selector);
    expect(selectors).toContain(':is(#country)[data-pen-snap="s1:3"]');
  });

  it("an option text that equals its value works for an option without a value attribute", async () => {
    const bridge = bridgeFor((sel) => stamped(sel, 2) && sel.includes(":not([value])"));
    const out = await runReplay(asBridge(bridge), [{ op: "select", locator: { kind: "label", value: "Country" }, value: "Germany" }], INSTANT);
    expect(out).toEqual({ ok: true, steps: 1 });
    expect(bridge.act).toHaveBeenCalledWith({ action: "select", text: "Germany", index: 3, snapshotId: "s1" });
  });

  it("a select with option groups or separators hands off at once, nothing is selected", async () => {
    const bridge = bridgeFor(() => true, {
      assert: vi.fn(async (a: { checks: Array<{ selector: string }> }) => {
        const passed = !a.checks[0]!.selector.includes("optgroup");
        return { ok: true, passed, results: [{ passed }] };
      }),
    });
    const out = await runReplay(asBridge(bridge), [{ op: "select", locator: { kind: "label", value: "Country" }, value: "de" }], INSTANT);
    expect(out).toMatchObject({ ok: false, step: 0, reason: "the select has option groups or separators", kind: "other" });
    expect(bridge.act).not.toHaveBeenCalled();
  });

  it("finds a CSS-located select past the 20th listed select, and hands off without polling when it is not listed", async () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ index: i, tag: "select", label: `S${i}`, options: ["A"] }));
    const stampOf = (sel: string) => /s1:(\d+)/.exec(sel)?.[1];
    const bridge = replayBridge({
      snapshot: vi.fn(async () => ({ snapshotId: "s1", elements: many })),
      assert: vi.fn(async (a: { checks: Array<{ selector: string }> }) => {
        const sel = a.checks[0]!.selector;
        const passed = sel.startsWith(":is(#x)") ? stampOf(sel) === "25" : sel.startsWith("#x") || !sel.includes("[value=");
        return { ok: true, passed, results: [{ passed }] };
      }),
    });
    const out = await runReplay(asBridge(bridge), [{ op: "select", locator: { kind: "css", value: "#x" }, value: "A" }], INSTANT);
    expect(bridge.act).toHaveBeenCalledWith({ action: "select", text: "A", index: 25, snapshotId: "s1" });
    expect(out).toEqual({ ok: true, steps: 1 });
    const none = replayBridge({
      snapshot: vi.fn(async () => ({ snapshotId: "s1", elements: [{ index: 0, tag: "div" }] })),
      assert: vi.fn(async () => ({ ok: true, passed: true, results: [{ passed: true }] })),
    });
    const sleep = vi.fn(async () => undefined);
    const out2 = await runReplay(asBridge(none), [{ op: "select", locator: { kind: "css", value: "#x" }, value: "A" }], { sleep, waitMs: 60_000 });
    expect(out2).toMatchObject({ ok: false, step: 0, kind: "mismatch" });
    expect(sleep).not.toHaveBeenCalled();
  });

  it("an option that is not there hands off, and nothing is selected", async () => {
    const bridge = bridgeFor(() => false);
    const out = await runReplay(asBridge(bridge), [{ op: "select", locator: { kind: "label", value: "Country" }, value: "xx" }], INSTANT);
    expect(out).toMatchObject({ ok: false, step: 0, reason: "the recorded option was not found" });
    expect(bridge.act).not.toHaveBeenCalled();
  });
});

describe("runReplay role verification", () => {
  const confirmOnly = (indexes: number[]) =>
    vi.fn(async (a: { checks: Array<{ selector: string }> }) => {
      const sel = a.checks[0]!.selector;
      const passed = indexes.some((i) => sel.includes(`[data-pen-snap="s1:${i}"]`));
      return { ok: true, passed, results: [{ passed }] };
    });
  const snap = (elements: unknown[]) => vi.fn(async () => ({ snapshotId: "s1", elements }));

  it("an input is a textbox only when the page confirms its type", async () => {
    const elements = [{ index: 0, tag: "input", label: "Amount" }];
    const ok = replayBridge({ snapshot: snap(elements), assert: confirmOnly([0]) });
    expect(await runReplay(asBridge(ok), [{ op: "fill", locator: { kind: "role", role: "textbox", name: "Amount" }, text: "5" }], INSTANT)).toEqual({ ok: true, steps: 1 });
    expect(ok.act).toHaveBeenCalledWith({ action: "type", text: "5", index: 0, snapshotId: "s1" });
    const no = replayBridge({ snapshot: snap(elements), assert: confirmOnly([]) });
    expect(await runReplay(asBridge(no), [{ op: "fill", locator: { kind: "role", role: "textbox", name: "Amount" }, text: "5" }], INSTANT)).toMatchObject({ ok: false, step: 0 });
    expect(no.act).not.toHaveBeenCalled();
  });

  it("a link needs an href: an anchor the page does not confirm is no match", async () => {
    const bridge = replayBridge({ snapshot: snap([{ index: 0, tag: "a", label: "Docs" }]), assert: confirmOnly([]) });
    expect(await runReplay(asBridge(bridge), [{ op: "click", locator: { kind: "role", role: "link", name: "Docs" } }], INSTANT)).toMatchObject({ ok: false, step: 0 });
    const selectors = bridge.assert.mock.calls.map((c) => (c[0] as { checks: Array<{ selector: string }> }).checks[0]!.selector);
    expect(selectors[0]).toContain("a[href]");
  });

  it("a role the snapshot reports is never trusted: the page confirms it (a synthetic `option` row is no button)", async () => {
    const elements = [{ index: 0, tag: "li", role: "option", label: "Save" }];
    const no = replayBridge({ snapshot: snap(elements), assert: confirmOnly([]) });
    expect(await runReplay(asBridge(no), [{ op: "click", locator: { kind: "role", role: "option", name: "Save" } }], INSTANT)).toMatchObject({ ok: false, kind: "mismatch" });
    const selectors = no.assert.mock.calls.map((c) => (c[0] as { checks: Array<{ selector: string }> }).checks[0]!.selector);
    expect(selectors[0]).toContain('[role="option"]');
    const yes = replayBridge({ snapshot: snap(elements), assert: confirmOnly([0]) });
    expect(await runReplay(asBridge(yes), [{ op: "click", locator: { kind: "role", role: "option", name: "Save" } }], INSTANT)).toEqual({ ok: true, steps: 1 });
  });

  it("more candidates than can be checked hand off at once, without polling", async () => {
    const elements = Array.from({ length: 25 }, (_, i) => ({ index: i, tag: "button", label: "Go" }));
    const sleep = vi.fn(async () => undefined);
    const bridge = replayBridge({ snapshot: snap(elements), assert: confirmOnly([]) });
    const out = await runReplay(asBridge(bridge), [{ op: "click", locator: { kind: "role", role: "button", name: "Go" } }], { sleep, waitMs: 60_000 });
    expect(out).toMatchObject({ ok: false, step: 0 });
    expect(sleep).not.toHaveBeenCalled();
  });

  it("two confirmed elements are ambiguous: hand-off, no guess", async () => {
    const bridge = replayBridge({
      snapshot: snap([{ index: 0, tag: "a", label: "Docs" }, { index: 1, tag: "a", label: "Docs" }]),
      assert: confirmOnly([0, 1]),
    });
    expect(await runReplay(asBridge(bridge), [{ op: "click", locator: { kind: "role", role: "link", name: "Docs" } }], INSTANT)).toMatchObject({ ok: false, step: 0 });
    expect(bridge.act).not.toHaveBeenCalled();
  });
});

describe("runReplay attribute locators", () => {
  it("a placeholder is matched exactly: a miss (the page holds un-normalized text) hands off", async () => {
    const bridge = replayBridge({ assert: vi.fn(async () => ({ ok: true, passed: false, results: [{ passed: false }] })) });
    const out = await runReplay(asBridge(bridge), [{ op: "fill", locator: { kind: "placeholder", value: "Your  name" }, text: "x" }], INSTANT);
    expect(out).toMatchObject({ ok: false, step: 0 });
    expect(bridge.act).not.toHaveBeenCalled();
  });
});

describe("replayBudget", () => {
  it("is at most 90 s and a third of what is left, with the final checks inside it", () => {
    expect(replayBudget(14 * 60_000)).toEqual({ totalMs: 90_000, finalMs: 30_000 });
    expect(replayBudget(120_000)).toEqual({ totalMs: 40_000, finalMs: 13_333 });
    expect(replayBudget(0)).toEqual({ totalMs: 0, finalMs: 0 });
    expect(replayBudget(-5)).toEqual({ totalMs: 0, finalMs: 0 });
  });
});
