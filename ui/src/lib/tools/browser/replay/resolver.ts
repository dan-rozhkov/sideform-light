import type { ReplayLocator } from "@/lib/tools/browser/replay/types";

/** A CSS string literal: `"` and `\` escaped, control characters (a newline in a title) as hex escapes. */
export const cssString = (v: string) => {
  let out = "";
  for (const ch of v) {
    const code = ch.charCodeAt(0);
    out += ch === '"' || ch === "\\" ? `\\${ch}` : code < 0x20 || code === 0x7f ? `\\${code.toString(16)} ` : ch;
  }
  return `"${out}"`;
};

/** The attribute the snapshot stamps on each element it lists (`<snapshotId>:<index>`), as a selector. */
export const snapStamp = (snapshotId: string, index: number) => `[data-pen-snap=${cssString(`${snapshotId}:${index}`)}]`;

/** A CSS selector for a locator that is plain attributes or CSS; undefined for role, label and text (those need a snapshot). */
export function locatorSelector(locator: ReplayLocator): string | undefined {
  switch (locator.kind) {
    case "testid":
      return `[data-testid=${cssString(locator.value)}]`;
    case "attr":
      return `[${locator.name}=${cssString(locator.value)}]`;
    // The recorder stores these whitespace-normalized. The page may hold the raw text (double spaces, line breaks), and
    // neither the snapshot nor CSS exposes them, so the exact selector can miss: a miss is a hand-off, never a guess.
    case "placeholder":
    case "alt":
    case "title":
      return `[${locator.kind}=${cssString(locator.value)}]`;
    case "css":
      return locator.value;
    default:
      return undefined;
  }
}

export interface SnapshotElement {
  index: number;
  tag?: string;
  label?: string;
  /** Option texts of a select (not their values). */
  options?: string[];
}

/**
 * A role locator is never answered from the snapshot alone: its `role` can be synthetic (a popup row is reported as
 * `option`) and it has no href, type, multiple or size. So `verify` lists the elements whose name fits, and the caller
 * confirms each on the page with `roleSelector` and counts the confirmed ones.
 */
export type Resolution = { kind: "one"; index: number } | { kind: "none" } | { kind: "many" } | { kind: "verify"; candidates: number[] };

const norm = (s: string | undefined) => (s ?? "").replace(/\s+/g, " ").trim().toLowerCase();

const TEXT_TYPES = ["text", "search", "email", "tel", "url"];
const typeIs = (types: string[]) => `:is(:not([type]),[type=""],${types.map((t) => `[type=${t} i]`).join(",")})`;
const BUTTON_TYPES = ["button", "submit", "reset", "image"];

/** Elements whose role is `role` by the role attribute (the recorder takes its first token). */
const explicitRole = (role: string) => `:is([role=${cssString(role)}],[role^=${cssString(`${role} `)}])`;

/**
 * A CSS selector for the elements the recorder's `roleOf` (LOCATOR_JS) gives `role`: the role attribute, or the
 * implicit role of a native element. A select with a `size` attribute is neither combobox nor listbox here (the
 * recorder reads `Number(size) > 1`; any size is a hand-off, not a guess).
 */
export function roleSelector(role: string): string {
  const implicit = ((): string | undefined => {
    switch (role) {
      case "link":
        return "a[href]:not([role])";
      case "button":
        return `button:not([role]), input:not([role]):is(${BUTTON_TYPES.map((t) => `[type=${t} i]`).join(",")})`;
      case "checkbox":
      case "radio":
        return `input:not([role])[type=${role} i]`;
      case "slider":
        return "input:not([role])[type=range i]";
      case "spinbutton":
        return "input:not([role])[type=number i]";
      case "textbox":
        return `textarea:not([role]), input:not([role])${typeIs(TEXT_TYPES)}:not([list])`;
      case "combobox":
        return `input:not([role])${typeIs(TEXT_TYPES)}[list], select:not([role]):not([multiple]):not([size])`;
      case "listbox":
        return "select:not([role])[multiple]";
      default:
        return undefined;
    }
  })();
  return implicit ? `${explicitRole(role)}, ${implicit}` : explicitRole(role);
}

/** The elements of a snapshot answer (an object or its JSON text); anything else gives []. */
export function snapshotElements(raw: unknown): { snapshotId?: string; elements: SnapshotElement[] } {
  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return { elements: [] };
    }
  }
  if (!value || typeof value !== "object") return { elements: [] };
  const obj = value as { snapshotId?: unknown; elements?: unknown };
  const elements = Array.isArray(obj.elements)
    ? obj.elements.filter((e): e is SnapshotElement => !!e && typeof e === "object" && typeof (e as SnapshotElement).index === "number")
    : [];
  return { ...(typeof obj.snapshotId === "string" ? { snapshotId: obj.snapshotId } : {}), elements };
}

/**
 * Matches a label / text locator against snapshot elements by normalized label (a role locator lists its candidates). Exactly one match is
 * a hit; none or several is not (never a guess). Other locator kinds resolve through a selector, not here.
 */
export function resolveInSnapshot(locator: ReplayLocator, elements: readonly SnapshotElement[]): Resolution {
  let matches: SnapshotElement[];
  if (locator.kind === "role") {
    const named = elements.filter((e) => locator.name === undefined || norm(e.label) === norm(locator.name));
    return named.length === 0 ? { kind: "none" } : { kind: "verify", candidates: named.map((e) => e.index) };
  } else if (locator.kind === "label" || locator.kind === "text") {
    matches = elements.filter((e) => norm(e.label) === norm(locator.value));
  } else {
    return { kind: "none" };
  }
  if (matches.length === 1) return { kind: "one", index: matches[0]!.index };
  return matches.length === 0 ? { kind: "none" } : { kind: "many" };
}
