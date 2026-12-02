import { describe, expect, it } from "vitest";
import { cssString, locatorSelector, resolveInSnapshot, roleSelector, snapshotElements } from "@/lib/tools/browser/replay/resolver";

describe("locatorSelector", () => {
  it.each([
    [{ kind: "testid", value: "go" }, '[data-testid="go"]'],
    [{ kind: "attr", name: "data-qa", value: "x" }, '[data-qa="x"]'],
    [{ kind: "placeholder", value: 'Say "hi"' }, '[placeholder="Say \\"hi\\""]'],
    [{ kind: "alt", value: "logo" }, '[alt="logo"]'],
    [{ kind: "title", value: "t" }, '[title="t"]'],
    [{ kind: "css", value: "#a > b" }, "#a > b"],
  ] as const)("%j", (loc, css) => expect(locatorSelector(loc)).toBe(css));

  it("role, label and text need a snapshot", () => {
    for (const l of [{ kind: "role", role: "button" }, { kind: "label", value: "x" }, { kind: "text", value: "x" }] as const) expect(locatorSelector(l)).toBeUndefined();
  });
});

const els = [
  { index: 0, tag: "button", label: "Save" },
  { index: 1, tag: "a", label: " Save  " },
  { index: 2, tag: "input", label: "Email" },
  { index: 3, tag: "button", label: "Cancel" },
];

describe("resolveInSnapshot", () => {
  it("a role locator lists the elements whose name fits and never answers from the snapshot's role", () => {
    expect(resolveInSnapshot({ kind: "role", role: "button", name: "save" }, els)).toEqual({ kind: "verify", candidates: [0, 1] });
    expect(resolveInSnapshot({ kind: "role", role: "textbox", name: "Email" }, [{ index: 2, tag: "input", label: "Email", ...{ role: "option" } }])).toEqual({ kind: "verify", candidates: [2] });
    expect(resolveInSnapshot({ kind: "role", role: "button", name: "Delete" }, els)).toEqual({ kind: "none" });
  });
  it("label and text match the normalized label only", () => {
    expect(resolveInSnapshot({ kind: "label", value: "Email" }, els)).toEqual({ kind: "one", index: 2 });
    expect(resolveInSnapshot({ kind: "text", value: "Cancel" }, els)).toEqual({ kind: "one", index: 3 });
  });
  it("two matches are ambiguous, no match is none: never a guess", () => {
    expect(resolveInSnapshot({ kind: "text", value: "Save" }, els)).toEqual({ kind: "many" });
    expect(resolveInSnapshot({ kind: "text", value: "Delete" }, els)).toEqual({ kind: "none" });
    expect(resolveInSnapshot({ kind: "testid", value: "x" }, els)).toEqual({ kind: "none" });
  });
});

describe("snapshotElements", () => {
  it("reads an object or JSON text and survives garbage", () => {
    expect(snapshotElements({ snapshotId: "s", elements: [{ index: 1 }, { nope: 1 }] })).toEqual({ snapshotId: "s", elements: [{ index: 1 }] });
    expect(snapshotElements('{"snapshotId":"s","elements":[]}').snapshotId).toBe("s");
    expect(snapshotElements("not json")).toEqual({ elements: [] });
    expect(snapshotElements(undefined)).toEqual({ elements: [] });
  });
});

describe("roleSelector mirrors the recorder's roleOf", () => {
  it("accepts the role attribute (first token) or the implicit role", () => {
    expect(roleSelector("tab")).toBe(':is([role="tab"],[role^="tab "])');
    expect(roleSelector("link")).toContain("a[href]:not([role])");
    expect(roleSelector("slider")).toContain("[type=range i]");
    expect(roleSelector("spinbutton")).toContain("[type=number i]");
    expect(roleSelector("button")).toContain("[type=submit i]");
    expect(roleSelector("button")).toContain("button:not([role])");
    expect(roleSelector("textbox")).toContain("textarea:not([role])");
    expect(roleSelector("textbox")).toContain(":not([list])");
  });
  it("a select with any size attribute is neither combobox nor listbox; multiple is a listbox", () => {
    expect(roleSelector("combobox")).toContain("select:not([role]):not([multiple]):not([size])");
    expect(roleSelector("listbox")).toContain("select:not([role])[multiple]");
    expect(roleSelector("listbox")).not.toContain("size");
  });
});

describe("cssString", () => {
  it("escapes quotes, backslashes and control characters", () => {
    expect(cssString('a"b\\c')).toBe('"a\\"b\\\\c"');
    expect(cssString("a\nb")).toBe('"a\\a b"');
    expect(locatorSelector({ kind: "title", value: "x\ty" })).toBe('[title="x\\9 y"]');
  });
});
