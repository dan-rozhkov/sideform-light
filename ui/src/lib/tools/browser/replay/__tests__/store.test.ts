import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { replayRecordingOf } from "@/lib/tools/browser/__tests__/helpers";
import {
  REPLAY_ENABLED_KEY, REPLAY_MAX_ENTRIES, REPLAY_STORE_KEY, REPLAY_TTL_MS,
  clearRecordings, countRecordings, getRecording, isReplayEnabled, putRecording, setReplayEnabled, touchRecording,
} from "@/lib/tools/browser/replay/store";

const rec = (key: string, lastUsedAt: number) => replayRecordingOf([{ op: "reload" }], { key, lastUsedAt });

beforeEach(() => localStorage.clear());
afterEach(() => vi.restoreAllMocks());

describe("replay store", () => {
  it("round-trips a recording and replaces the same key", () => {
    putRecording(rec("a", 10));
    putRecording({ ...rec("a", 20), uses: 2 });
    expect(countRecordings(20)).toBe(1);
    expect(getRecording("a", 20)?.uses).toBe(2);
    expect(getRecording("b", 20)).toBeUndefined();
  });

  it("evicts the least recently used past the cap", () => {
    for (let i = 0; i < REPLAY_MAX_ENTRIES; i++) putRecording(rec(`k${i}`, 1000 + i));
    touchRecording("k0", 5000);
    putRecording(rec("new", 6000));
    expect(countRecordings(6000)).toBe(REPLAY_MAX_ENTRIES);
    expect(getRecording("k0", 6000)).toBeDefined();
    expect(getRecording("k1", 6000)).toBeUndefined();
    expect(getRecording("new", 6000)).toBeDefined();
  });

  it("touch bumps uses and the LRU stamp", () => {
    putRecording(rec("a", 10));
    touchRecording("a", 50);
    expect(getRecording("a", 50)).toMatchObject({ uses: 1, lastUsedAt: 50 });
  });

  it("expires a recording after the TTL", () => {
    putRecording(rec("a", 10));
    expect(getRecording("a", 10 + REPLAY_TTL_MS)).toBeDefined();
    expect(getRecording("a", 11 + REPLAY_TTL_MS)).toBeUndefined();
    expect(countRecordings(11 + REPLAY_TTL_MS)).toBe(0);
  });

  it("off: nothing is read or written", () => {
    putRecording(rec("a", 10));
    setReplayEnabled(false);
    expect(localStorage.getItem(REPLAY_ENABLED_KEY)).toBe("off");
    expect(isReplayEnabled()).toBe(false);
    expect(getRecording("a", 10)).toBeUndefined();
    putRecording(rec("b", 10));
    setReplayEnabled(true);
    expect(localStorage.getItem(REPLAY_ENABLED_KEY)).toBeNull();
    expect(countRecordings(10)).toBe(1);
  });

  it("clear removes everything", () => {
    putRecording(rec("a", 10));
    clearRecordings();
    expect(localStorage.getItem(REPLAY_STORE_KEY)).toBeNull();
  });

  it("survives broken stored JSON", () => {
    localStorage.setItem(REPLAY_STORE_KEY, "{oops");
    expect(getRecording("a")).toBeUndefined();
    putRecording(rec("a", 10));
    expect(getRecording("a", 10)).toBeDefined();
  });

  it("never throws when storage throws", () => {
    const boom = () => {
      throw new Error("denied");
    };
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(boom);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(boom);
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(boom);
    expect(isReplayEnabled()).toBe(true);
    expect(() => {
      putRecording(rec("a", 10));
      touchRecording("a");
      clearRecordings();
      setReplayEnabled(false);
    }).not.toThrow();
    expect(getRecording("a")).toBeUndefined();
    expect(countRecordings()).toBe(0);
  });
});
