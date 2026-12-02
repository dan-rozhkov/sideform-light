import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toolHandlers, type ToolHandler } from "@/lib/toolRegistry";
import { sse } from "@/test/sseStream";
import { setPenDesktop, stubBrowser } from "./helpers";
import { BROWSE_AGENT_DEADLINE_MS, browseAgent } from "@/lib/tools/browser/browseAgent";
import { replayRecordingOf } from "./helpers";
import { replayKey } from "@/lib/tools/browser/replay/key";
import { getRecording, putRecording } from "@/lib/tools/browser/replay/store";

// Replay cache (spec 2026-12-02, part 1): a passed QA run is recorded; the next identical run replays it with no
// model; a mismatch hands off to the live agent, whose passing run replaces the recording.

const toolTurn = (toolName: string, input: unknown, toolCallId: string): Response =>
  sse([
    { type: "start" },
    { type: "start-step" },
    { type: "tool-input-available", toolCallId, toolName, input },
    { type: "finish-step" },
    { type: "finish" },
  ]);

const CHECK = { type: "text", text: "Hi" };
const ARGS = { goal: "check greeting", qa: true, url: "https://shop.test", checks: [CHECK] };
const ctx = { sessionId: "chat-1", toolCallId: "tc-r" };
const CAPTURE = { locator: { kind: "text", value: "Go" } };
const GO_ELEMENT = { index: 7, tag: "button", label: "Go" };

function stubFetch(script: Array<() => Response>) {
  const bodies: Array<{ messages: Array<{ parts: Array<{ text?: string }> }> }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).includes("/api/chat")) return new Response(JSON.stringify({ id: "t" }), { status: 503 });
      bodies.push(JSON.parse(String(init?.body)));
      const next = script[bodies.length - 1];
      if (!next) throw new Error("unexpected extra request");
      return next();
    }),
  );
  return bodies;
}

const liveScript = () => [
  () => toolTurn("browse_act", { action: "click", target: "Go" }, "c1"),
  () => toolTurn("qa_assert", { checks: [CHECK] }, "c2"),
  () => toolTurn("qa_verdict", { verdict: "pass", reason: "ok" }, "c3"),
];

describe("browse_agent replay cache", () => {
  let saved: Record<string, ToolHandler | undefined>;
  const stubbed = ["browse_open"];
  let goButtons = [GO_ELEMENT];
  beforeEach(() => {
    localStorage.clear();
    goButtons = [GO_ELEMENT];
    saved = Object.fromEntries(stubbed.map((n) => [n, toolHandlers[n]]));
    toolHandlers.browse_open = async () => JSON.stringify({ ok: true });
  });
  afterEach(() => {
    for (const n of stubbed) {
      if (saved[n]) toolHandlers[n] = saved[n];
      else delete toolHandlers[n];
    }
    delete window.penAgentPanel;
    vi.unstubAllGlobals();
  });

  const install = () => {
    const act = vi.fn(async (_a: Record<string, unknown>) => ({ ok: true, __repro: CAPTURE }));
    const open = vi.fn(async (_a: Record<string, unknown>) => ({ ok: true }));
    const assert = vi.fn(async (a: Record<string, unknown>) => {
      const checks = a.checks as Array<{ type: string }>;
      return { ok: true, passed: true, results: checks.map((check) => ({ check, passed: true })) };
    });
    const snapshot = vi.fn(async () => ({ snapshotId: "s1", elements: goButtons }));
    setPenDesktop(stubBrowser({ act, assert, open, snapshot }));
    window.penAgentPanel!.traces = { save: vi.fn(async () => ({ id: "local-1" })), open: async () => ({ ok: true }), read: async () => ({ error: "n/a" }) };
    return { act, assert, open };
  };
  const run = async () => JSON.parse(await browseAgent({ ...ARGS }, ctx)) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const keyOf = () => replayKey({ goal: ARGS.goal, url: ARGS.url, checks: ARGS.checks });

  it("records a passed QA run, then replays it with zero /api/chat requests", async () => {
    install();
    stubFetch(liveScript());
    const first = await run();
    expect(first.qa.outcome).toBe("passed");
    expect(first.replay).toBeUndefined();
    const rec = getRecording((await keyOf())!);
    expect(rec?.actions.map((a) => a.op)).toEqual(["goto", "click", "expect"]);
    expect(Object.keys(rec!).sort()).toEqual(["actions", "createdAt", "finalChecks", "goal", "key", "lastUsedAt", "partial", "uses"]);

    const { act, open } = install();
    const fetchMock = vi.fn(async () => {
      throw new Error("the model must not be called");
    });
    vi.stubGlobal("fetch", fetchMock);
    const second = await run();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(second).toMatchObject({ status: "done", replay: { used: true, steps: 3 }, qa: { outcome: "passed", verdict: "pass", reason: "Replayed a recorded passing run" } });
    expect(open).toHaveBeenCalledWith({ url: "https://shop.test" });
    expect(act).toHaveBeenCalledWith({ action: "click", index: 7, snapshotId: "s1" });
    expect(JSON.stringify(second).length).toBeLessThan(3000);
    expect(getRecording((await keyOf())!)?.uses).toBe(1);
  });

  it("a mismatch hands off to the live run, and the healed run replaces the recording", async () => {
    install();
    stubFetch(liveScript());
    await run();
    const old = getRecording((await keyOf())!)!;

    goButtons = [GO_ELEMENT, { ...GO_ELEMENT, index: 8 }];
    const { open } = install();
    const bodies = stubFetch([() => toolTurn("qa_assert", { checks: [CHECK] }, "d1"), () => toolTurn("qa_verdict", { verdict: "pass", reason: "ok" }, "d2")]);
    const healed = await run();
    expect(healed).toMatchObject({ status: "done", replay: { used: false, handoff: { step: 1 } }, qa: { outcome: "passed" } });
    expect(healed.replay.handoff.reason).toContain("more than one element");
    expect(bodies[0]!.messages[0]!.parts[0]!.text).toContain("A recorded run replayed the first 1 steps; continue from the current page");
    // The replayed goto already opened the page: the live run does not open it again.
    expect(open).toHaveBeenCalledTimes(1);
    const rec = getRecording((await keyOf())!)!;
    expect(rec.actions.map((a) => a.op)).toEqual(["goto", "expect"]);
    expect(rec.createdAt).toBeGreaterThanOrEqual(old.createdAt);
  });

  it("a hand-off that no healed run replaces deletes the stale recording", async () => {
    install();
    stubFetch(liveScript());
    await run();
    goButtons = [GO_ELEMENT, { ...GO_ELEMENT, index: 8 }];
    install();
    stubFetch([() => toolTurn("qa_verdict", { verdict: "fail", reason: "broken" }, "d1")]);
    const failed = await run();
    expect(failed.qa.outcome).toBe("failed");
    expect(getRecording((await keyOf())!)).toBeUndefined();
  });

  it("a failed run without a hand-off keeps the recording", async () => {
    install();
    stubFetch(liveScript());
    await run();
    const { act } = install();
    // The replay itself fails nowhere (no hand-off), but the final check does: that is a hand-off too, so use a user stop.
    const controller = new AbortController();
    act.mockImplementation(async () => {
      controller.abort();
      return { ok: true, __repro: CAPTURE };
    });
    stubFetch([]);
    await browseAgent({ ...ARGS }, { ...ctx, signal: controller.signal });
    expect(getRecording((await keyOf())!)).toBeDefined();
  });

  it("the replay's time is taken off the live run's deadline", async () => {
    install();
    stubFetch(liveScript());
    await run();
    goButtons = [GO_ELEMENT, { ...GO_ELEMENT, index: 8 }];
    const { open } = install();
    const realNow = Date.now.bind(Date);
    let offset = 0;
    open.mockImplementation(async () => {
      offset += 40_000;
      return { ok: true };
    });
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
    const timers = vi.spyOn(globalThis, "setTimeout");
    stubFetch([() => toolTurn("qa_assert", { checks: [CHECK] }, "d1"), () => toolTurn("qa_verdict", { verdict: "pass", reason: "ok" }, "d2")]);
    try {
      await run();
      const delays = timers.mock.calls.map((c) => c[1]).filter((d): d is number => typeof d === "number");
      // The run's own timer: the full deadline minus the 40 s the replay spent (a little more for real time).
      expect(delays.some((d) => d <= BROWSE_AGENT_DEADLINE_MS - 40_000 && d > BROWSE_AGENT_DEADLINE_MS - 45_000)).toBe(true);
      expect(delays.some((d) => d === BROWSE_AGENT_DEADLINE_MS)).toBe(false);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("the setting off: no recording and no replay", async () => {
    localStorage.setItem("pen.browseReplayEnabled", "off");
    install();
    stubFetch(liveScript());
    await run();
    expect(localStorage.getItem("pen.browseReplay.v1")).toBeNull();
  });

  it("a non-QA run neither records nor replays", async () => {
    install();
    stubFetch([() => toolTurn("browse_act", { action: "click", target: "Go" }, "c1"), () => sse([{ type: "start" }, { type: "finish" }])]);
    await browseAgent({ goal: "just look", url: ARGS.url }, ctx);
    expect(localStorage.getItem("pen.browseReplay.v1")).toBeNull();
  });

  describe("the replay's budget", () => {
    const realNow = Date.now.bind(Date);
    let offset = 0;
    const advance = (ms: number) => () => {
      offset += ms;
    };
    beforeEach(() => {
      offset = 0;
      vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
    });
    afterEach(() => vi.restoreAllMocks());
    const seed = async (args: Record<string, unknown>, actions: Parameters<typeof replayRecordingOf>[0]) => {
      const key = (await replayKey({ goal: args.goal as string, url: args.url as string, setup: args.setup, checks: args.checks as never }))!;
      putRecording(replayRecordingOf(actions, { key, finalChecks: [CHECK] as never, lastUsedAt: realNow(), createdAt: realNow() }));
      return key;
    };

    it("no-setup path: a replay that runs out of time hands off as `other`: the recording stays, the live run keeps its time", async () => {
      const { open } = install();
      open.mockImplementation(async () => {
        advance(70_000)();
        return { ok: true };
      });
      const key = await seed(ARGS, [{ op: "goto", url: ARGS.url }, { op: "click", locator: { kind: "text", value: "Go" } }]);
      const timers = vi.spyOn(globalThis, "setTimeout");
      stubFetch([() => toolTurn("qa_assert", { checks: [CHECK] }, "d1"), () => toolTurn("qa_verdict", { verdict: "pass", reason: "ok" }, "d2")]);
      const out = await run();
      expect(out.replay.handoff.reason).toBe("replay ran out of time");
      // 90 s total, 30 s of it for the final checks: the actions stop at 60 s, the goto took 70.
      const delays = timers.mock.calls.map((c) => c[1]).filter((d): d is number => typeof d === "number");
      expect(delays.some((d) => d <= BROWSE_AGENT_DEADLINE_MS - 70_000 && d > BROWSE_AGENT_DEADLINE_MS - 75_000)).toBe(true);
      // The run healed it (it passed), so check the recording is the new one, not that it was deleted.
      expect(getRecording(key)).toBeDefined();
    });

    it("a time-out hand-off with a failing live run keeps the recording", async () => {
      const { open } = install();
      open.mockImplementation(async () => {
        advance(70_000)();
        return { ok: true };
      });
      const key = await seed(ARGS, [{ op: "goto", url: ARGS.url }, { op: "click", locator: { kind: "text", value: "Go" } }]);
      stubFetch([() => toolTurn("qa_verdict", { verdict: "fail", reason: "broken" }, "d1")]);
      const out = await run();
      expect(out.qa.outcome).toBe("failed");
      expect(getRecording(key)).toBeDefined();
    });

    it("setup path: the setup's time is taken off the budget the replay may use (a third of what is left)", async () => {
      const setupArgs = { ...ARGS, setup: { steps: [{ action: "click", selector: "#go" }] } };
      const { act } = install();
      const applyFixture = vi.fn(async () => {
        advance(700_000)();
        return { ok: true, summary: "1 step run", fixtureToken: "t" };
      });
      window.penAgentPanel!.browser = { ...window.penAgentPanel!.browser!, applyFixture, releaseFixture: vi.fn(async () => ({ ok: true })) } as never;
      act.mockImplementation(async () => {
        advance(35_000)();
        return { ok: true, __repro: CAPTURE };
      });
      // 840 s - 700 s = 140 s left: the replay gets 46 s, its actions stop at 31 s; the first action took 35 s.
      await seed(setupArgs, [{ op: "reload" }, { op: "click", locator: { kind: "text", value: "Go" } }]);
      stubFetch([() => toolTurn("qa_assert", { checks: [CHECK] }, "d1"), () => toolTurn("qa_verdict", { verdict: "pass", reason: "ok" }, "d2")]);
      const out = JSON.parse(await browseAgent(setupArgs, ctx)) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
      expect(out.replay).toMatchObject({ used: false, handoff: { step: 1, reason: "replay ran out of time" } });
    });
  });

  it("a mismatch hand-off whose live run times out or is stopped keeps the recording", async () => {
    install();
    stubFetch(liveScript());
    await run();
    goButtons = [GO_ELEMENT, { ...GO_ELEMENT, index: 8 }];
    install();
    const controller = new AbortController();
    stubFetch([
      () => {
        controller.abort();
        return toolTurn("qa_assert", { checks: [CHECK] }, "d1");
      },
    ]);
    await browseAgent({ ...ARGS }, { ...ctx, signal: controller.signal });
    expect(getRecording((await keyOf())!)).toBeDefined();
  });
});
