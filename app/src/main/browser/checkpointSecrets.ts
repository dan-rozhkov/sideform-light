// Saved-login secrets must not leave main inside a checkpoint. `fillLogin` types the
// decrypted password with controller.perform; the package's checkpoint journal records
// that as a `type` step with the text verbatim. Main keeps a per-controller set of the
// secret strings it typed and scrubs every captureCheckpoint result before it is
// returned. Pure (no Electron), unit-tested.

/** Main-only set of typed secret strings. One per controller (shared browser or isolated session). */
export interface CheckpointSecrets {
  register(value: string): void;
  clear(): void;
  hasAny(): boolean;
  values(): ReadonlySet<string>;
}

export function createCheckpointSecrets(): CheckpointSecrets {
  const set = new Set<string>();
  return {
    register(value) {
      if (typeof value === "string" && value !== "") set.add(value);
    },
    clear: () => set.clear(),
    hasAny: () => set.size > 0,
    values: () => new Set(set),
  };
}

export const SECRET_GAP = "secret";
const SECRET_NOTE = "Steps from the saved-login password on were dropped; the sign-in is not part of the checkpoint.";

/** String fields of a fixture step that can hold typed text. */
const TEXT_FIELDS = ["text", "value"] as const;

function stepHoldsSecret(step: unknown, secrets: ReadonlySet<string>): boolean {
  if (typeof step !== "object" || step === null) return false;
  const rec = step as Record<string, unknown>;
  return TEXT_FIELDS.some((f) => typeof rec[f] === "string" && secrets.has(rec[f] as string));
}

/**
 * Drops the first fixture step that holds a registered secret and every later step,
 * then marks the result incomplete (`gap: "secret"` unless the result already had a gap, which is kept) and appends a note to `summary`.
 * Returns the input untouched when nothing matches. Never copies a secret anywhere.
 */
export function scrubCheckpointSecrets(result: unknown, secrets: ReadonlySet<string>): unknown {
  if (secrets.size === 0 || typeof result !== "object" || result === null) return result;
  const res = result as Record<string, unknown>;
  if (res.ok !== true) return result;
  const fixture = res.fixture;
  if (typeof fixture !== "object" || fixture === null) return result;
  const steps = (fixture as { steps?: unknown }).steps;
  if (!Array.isArray(steps)) return result;
  const cut = steps.findIndex((s) => stepHoldsSecret(s, secrets));
  if (cut < 0) return result;
  const summary = typeof res.summary === "string" && res.summary !== "" ? `${res.summary} ${SECRET_NOTE}` : SECRET_NOTE;
  return {
    ...res,
    fixture: { ...(fixture as object), steps: steps.slice(0, cut) },
    complete: false,
    gap: res.gap ?? SECRET_GAP,
    summary,
  };
}
