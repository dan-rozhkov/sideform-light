import { onStorageKey } from "@/lib/storageSync";
import type { ReplayRecording } from "@/lib/tools/browser/replay/types";

/** localStorage key of the recordings (same precedent as the browse action cache). */
export const REPLAY_STORE_KEY = "pen.browseReplay.v1";
/** localStorage key of the switch: absent = on, "off" = off. */
export const REPLAY_ENABLED_KEY = "pen.browseReplayEnabled";
export const REPLAY_MAX_ENTRIES = 100;
export const REPLAY_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());
onStorageKey(REPLAY_STORE_KEY, notify);
onStorageKey(REPLAY_ENABLED_KEY, notify);

export function isReplayEnabled(): boolean {
  try {
    return localStorage.getItem(REPLAY_ENABLED_KEY) !== "off";
  } catch {
    return true;
  }
}

export function setReplayEnabled(on: boolean): void {
  try {
    if (on) localStorage.removeItem(REPLAY_ENABLED_KEY);
    else localStorage.setItem(REPLAY_ENABLED_KEY, "off");
  } catch {
    // localStorage unavailable: the setting just doesn't stick.
  }
  notify();
}

/** useSyncExternalStore subscribe: a local change or another document's write. */
export function subscribeReplay(cb: () => void): () => void {
  listeners.add(cb);
  return () => void listeners.delete(cb);
}

const isRecording = (v: unknown): v is ReplayRecording =>
  !!v && typeof v === "object" && typeof (v as ReplayRecording).key === "string" && Array.isArray((v as ReplayRecording).actions) && typeof (v as ReplayRecording).lastUsedAt === "number";

function readAll(now: number): ReplayRecording[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(REPLAY_STORE_KEY) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isRecording).filter((r) => now - r.lastUsedAt <= REPLAY_TTL_MS);
  } catch {
    return [];
  }
}

function writeAll(list: ReplayRecording[]): void {
  try {
    if (list.length === 0) localStorage.removeItem(REPLAY_STORE_KEY);
    else localStorage.setItem(REPLAY_STORE_KEY, JSON.stringify(list));
  } catch {
    // Full or unavailable storage: no recording, the run just stays live next time.
  }
  notify();
}

/** The recording for `key`, or undefined (off, expired, missing, broken storage). */
export function getRecording(key: string, now = Date.now()): ReplayRecording | undefined {
  if (!isReplayEnabled()) return undefined;
  return readAll(now).find((r) => r.key === key);
}

/** Saves (replaces the same key) and evicts the least recently used past the cap. No-op when off. */
export function putRecording(rec: ReplayRecording): void {
  if (!isReplayEnabled()) return;
  const list = readAll(rec.lastUsedAt).filter((r) => r.key !== rec.key);
  list.push(rec);
  list.sort((a, b) => b.lastUsedAt - a.lastUsedAt);
  writeAll(list.slice(0, REPLAY_MAX_ENTRIES));
}

/** Deletes the recording for `key` (a replay handed off and nothing healed it). */
export function removeRecording(key: string, now = Date.now()): void {
  const list = readAll(now);
  if (!list.some((r) => r.key === key)) return;
  writeAll(list.filter((r) => r.key !== key));
}

/** A replay used the recording: refresh its LRU stamp and count. */
export function touchRecording(key: string, now = Date.now()): void {
  const list = readAll(now);
  const hit = list.find((r) => r.key === key);
  if (!hit) return;
  hit.lastUsedAt = now;
  hit.uses += 1;
  writeAll(list);
}

export function countRecordings(now = Date.now()): number {
  return readAll(now).length;
}

export function clearRecordings(): void {
  try {
    localStorage.removeItem(REPLAY_STORE_KEY);
  } catch {
    // Nothing to clear.
  }
  notify();
}
