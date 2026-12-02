// A small dependency-free JSON Schema validator (no ajv: the `app://` CSP forbids eval).
// Subset: `type` (string or array, incl. `integer`), `properties`, `required`, `additionalProperties`
// (boolean or schema), `items` (schema), `enum`, `const`, `minLength`, `maxLength`, `minimum`, `maximum`,
// `minItems`, `maxItems`, `anyOf`. Unknown keywords are ignored. Returns the FIRST error with a JSON path.

export type JsonSchemaLiteResult = { ok: true } | { ok: false; error: string };

const MAX_VALIDATION_DEPTH = 64;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function typeName(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
  return typeof v;
}

function matchesType(v: unknown, t: string): boolean {
  switch (t) {
    case "null":
      return v === null;
    case "array":
      return Array.isArray(v);
    case "object":
      return isObject(v);
    case "integer":
      return typeof v === "number" && Number.isInteger(v);
    case "number":
      return typeof v === "number" && Number.isFinite(v);
    case "string":
      return typeof v === "string";
    case "boolean":
      return typeof v === "boolean";
    default:
      return true; // unknown type name: ignored like an unknown keyword
  }
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  if (isObject(a) && isObject(b)) {
    const ka = Object.keys(a);
    if (ka.length !== Object.keys(b).length) return false;
    return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
  }
  return false;
}

const keyPath = (path: string, key: string): string => (/^[A-Za-z_$][\w$]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`);

/** The first error message (`$.items[2].price: expected number`), or null when the value matches. */
function check(value: unknown, schema: unknown, path: string, depth: number): string | null {
  if (!isObject(schema) || depth > MAX_VALIDATION_DEPTH) return null; // `true`, junk and runaway depth: nothing to check
  const s = schema;

  if (s.type !== undefined) {
    const types = (Array.isArray(s.type) ? s.type : [s.type]).filter((t): t is string => typeof t === "string");
    if (types.length > 0 && !types.some((t) => matchesType(value, t))) {
      return `${path}: expected ${types.join(" or ")}, got ${typeName(value)}`;
    }
  }
  if (Array.isArray(s.enum) && !s.enum.some((e) => deepEqual(e, value))) {
    return `${path}: expected one of ${JSON.stringify(s.enum)}`;
  }
  if ("const" in s && !deepEqual(s.const, value)) return `${path}: expected ${JSON.stringify(s.const)}`;

  if (Array.isArray(s.anyOf) && s.anyOf.length > 0) {
    if (!s.anyOf.some((sub) => check(value, sub, path, depth + 1) === null)) return `${path}: does not match any allowed shape`;
  }

  if (typeof value === "string") {
    if (typeof s.minLength === "number" && value.length < s.minLength) return `${path}: expected at least ${s.minLength} characters`;
    if (typeof s.maxLength === "number" && value.length > s.maxLength) return `${path}: expected at most ${s.maxLength} characters`;
  }
  if (typeof value === "number") {
    if (typeof s.minimum === "number" && value < s.minimum) return `${path}: expected at least ${s.minimum}`;
    if (typeof s.maximum === "number" && value > s.maximum) return `${path}: expected at most ${s.maximum}`;
  }
  if (Array.isArray(value)) {
    if (typeof s.minItems === "number" && value.length < s.minItems) return `${path}: expected at least ${s.minItems} items`;
    if (typeof s.maxItems === "number" && value.length > s.maxItems) return `${path}: expected at most ${s.maxItems} items`;
    if (isObject(s.items)) {
      for (let i = 0; i < value.length; i += 1) {
        const err = check(value[i], s.items, `${path}[${i}]`, depth + 1);
        if (err) return err;
      }
    }
  }
  if (isObject(value)) {
    if (Array.isArray(s.required)) {
      for (const key of s.required) {
        if (typeof key === "string" && !Object.prototype.hasOwnProperty.call(value, key)) return `${keyPath(path, key)}: required`;
      }
    }
    const props = isObject(s.properties) ? s.properties : {};
    for (const [key, sub] of Object.entries(props)) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      const err = check(value[key], sub, keyPath(path, key), depth + 1);
      if (err) return err;
    }
    if (s.additionalProperties !== undefined && s.additionalProperties !== true) {
      for (const key of Object.keys(value)) {
        if (Object.prototype.hasOwnProperty.call(props, key)) continue;
        if (s.additionalProperties === false) return `${keyPath(path, key)}: unexpected property`;
        const err = check(value[key], s.additionalProperties, keyPath(path, key), depth + 1);
        if (err) return err;
      }
    }
  }
  return null;
}

export function validateJsonSchemaLite(value: unknown, schema: unknown): JsonSchemaLiteResult {
  const error = check(value, schema, "$", 0);
  return error === null ? { ok: true } : { ok: false, error };
}
