const REPLAY_KEY_VERSION = 1;

/** JSON with sorted object keys and `undefined` dropped, so equal inputs give equal text. */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

/** sha-256 (hex) of the canonical `{ v, goal, url, setup, checks }`: a different goal or setup is a miss. Undefined when Web Crypto is missing. */
export async function replayKey(input: { goal: string; url?: string; setup?: unknown; checks?: unknown }): Promise<string | undefined> {
  try {
    const text = canonicalJson({ v: REPLAY_KEY_VERSION, goal: input.goal, url: input.url, setup: input.setup, checks: input.checks });
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  } catch {
    return undefined;
  }
}
