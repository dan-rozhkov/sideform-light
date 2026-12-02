import { describe, expect, it } from "vitest";
import { canonicalJson, replayKey } from "@/lib/tools/browser/replay/key";

describe("canonicalJson", () => {
  it("sorts object keys at every depth and drops undefined", () => {
    expect(canonicalJson({ b: 1, a: { d: undefined, c: [2, { z: 1, y: 2 }] } })).toBe('{"a":{"c":[2,{"y":2,"z":1}]},"b":1}');
  });
});

describe("replayKey", () => {
  const base = { goal: "log in", url: "https://a.test", setup: { b: 1, a: 2 }, checks: [{ type: "text", text: "Hi" }] };

  it("is a sha-256 hex that ignores key order and undefined fields", async () => {
    const a = await replayKey(base);
    const b = await replayKey({ checks: base.checks, setup: { a: 2, b: 1 }, goal: "log in", url: "https://a.test", extra: undefined } as typeof base);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(b).toBe(a);
    expect(await replayKey({ ...base, setup: undefined })).toBe(await replayKey({ goal: base.goal, url: base.url, checks: base.checks }));
  });

  it.each([
    ["goal", { goal: "log out" }],
    ["url", { url: "https://b.test" }],
    ["setup", { setup: { a: 3 } }],
    ["checks", { checks: [] }],
  ])("a different %s is a miss", async (_n, patch) => {
    expect(await replayKey({ ...base, ...patch })).not.toBe(await replayKey(base));
  });
});
