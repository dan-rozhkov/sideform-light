import { describe, expect, it } from "vitest";
import { validateJsonSchemaLite as v } from "../jsonSchemaLite";

const err = (value: unknown, schema: unknown) => {
  const r = v(value, schema);
  return r.ok ? null : r.error;
};

describe("jsonSchemaLite", () => {
  it("types, arrays of types, integer", () => {
    expect(v("a", { type: "string" }).ok).toBe(true);
    expect(err(1, { type: "string" })).toBe("$: expected string, got integer");
    expect(v(null, { type: ["string", "null"] }).ok).toBe(true);
    expect(v(1.5, { type: "number" }).ok).toBe(true);
    expect(err(1.5, { type: "integer" })).toBe("$: expected integer, got number");
    expect(err([], { type: "object" })).toBe("$: expected object, got array");
    expect(err(null, { type: "object" })).toBe("$: expected object, got null");
    expect(v(true, { type: "boolean" }).ok).toBe(true);
  });
  it("properties, required, additionalProperties", () => {
    const s = { type: "object", properties: { a: { type: "number" } }, required: ["a"], additionalProperties: false };
    expect(v({ a: 1 }, s).ok).toBe(true);
    expect(err({}, s)).toBe("$.a: required");
    expect(err({ a: 1, b: 2 }, s)).toBe("$.b: unexpected property");
    expect(err({ a: 1, b: "x" }, { ...s, additionalProperties: { type: "number" } })).toBe("$.b: expected number, got string");
    expect(v({ a: 1, b: 2 }, { ...s, additionalProperties: { type: "number" } }).ok).toBe(true);
  });
  it("paths for arrays and odd keys", () => {
    const s = { type: "object", properties: { items: { type: "array", items: { type: "object", properties: { price: { type: "number" } } } } } };
    expect(err({ items: [{ price: 1 }, { price: 2 }, { price: "x" }] }, s)).toBe("$.items[2].price: expected number, got string");
    expect(err({ "a-b": 1 }, { type: "object", properties: { "a-b": { type: "string" } } })).toBe('$["a-b"]: expected string, got integer');
  });
  it("enum, const", () => {
    expect(v("a", { enum: ["a", "b"] }).ok).toBe(true);
    expect(err("c", { enum: ["a", "b"] })).toBe('$: expected one of ["a","b"]');
    expect(v({ x: [1] }, { enum: [{ x: [1] }] }).ok).toBe(true);
    expect(err(2, { const: 1 })).toBe("$: expected 1");
  });
  it("string, number and array bounds", () => {
    expect(err("a", { minLength: 2 })).toBe("$: expected at least 2 characters");
    expect(err("abc", { maxLength: 2 })).toBe("$: expected at most 2 characters");
    expect(err(1, { minimum: 2 })).toBe("$: expected at least 2");
    expect(err(3, { maximum: 2 })).toBe("$: expected at most 2");
    expect(err([1], { minItems: 2 })).toBe("$: expected at least 2 items");
    expect(err([1, 2, 3], { maxItems: 2 })).toBe("$: expected at most 2 items");
    expect(v(2, { minimum: 2, maximum: 2 }).ok).toBe(true);
  });
  it("anyOf", () => {
    const s = { anyOf: [{ type: "string" }, { type: "number" }] };
    expect(v(1, s).ok).toBe(true);
    expect(err(true, s)).toBe("$: does not match any allowed shape");
  });
  it("ignores unknown keywords and non-object schemas", () => {
    expect(v(1, { type: "number", format: "weird", pattern: "^x$" }).ok).toBe(true);
    expect(v(1, true).ok).toBe(true);
    expect(v(1, { type: "mystery" }).ok).toBe(true);
  });
  it("does not trust inherited keys", () => {
    expect(err({}, { type: "object", required: ["toString"] })).toBe("$.toString: required");
  });
});
