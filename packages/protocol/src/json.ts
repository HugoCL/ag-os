export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export type JsonRejection =
  | "undefined"
  | "bigint"
  | "symbol"
  | "function"
  | "non-finite-number"
  | "non-plain-object"
  | "sparse-array"
  | "symbol-key"
  | "accessor"
  | "cycle"
  | "too-deep";

export type JsonParseResult =
  | { ok: true; value: JsonValue }
  | { ok: false; reason: JsonRejection; path: readonly (string | number)[] };

/** Deeper values are rejected, so that a hostile value cannot overflow the stack of the kernel. */
export const MAX_JSON_DEPTH = 64;

class Rejected extends Error {
  readonly reason: JsonRejection;
  constructor(reason: JsonRejection) {
    super(reason);
    this.reason = reason;
  }
}

/**
 * Parses a value from an untrusted source into a plain JSON value.
 * The result is a fresh copy, so nothing the source still holds can change it afterwards.
 */
export function parseJsonValue(input: unknown): JsonParseResult {
  const path: (string | number)[] = [];
  const ancestors = new Set<object>();

  function copy(value: unknown): JsonValue {
    if (value === null || typeof value === "string" || typeof value === "boolean") return value;
    if (typeof value === "number") {
      if (!Number.isFinite(value)) throw new Rejected("non-finite-number");
      return value;
    }
    // What is left is "undefined", "bigint", "symbol", or "function".
    if (typeof value !== "object") throw new Rejected(typeof value as JsonRejection);
    if (ancestors.has(value)) throw new Rejected("cycle");
    if (ancestors.size >= MAX_JSON_DEPTH) throw new Rejected("too-deep");

    const isArray = Array.isArray(value);
    const prototype = Object.getPrototypeOf(value);
    if (isArray ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) {
      throw new Rejected("non-plain-object");
    }

    ancestors.add(value);
    const descriptors = Object.getOwnPropertyDescriptors(value) as Record<string | symbol, PropertyDescriptor>;
    const keys = Reflect.ownKeys(descriptors);
    const result: JsonValue = isArray ? [] : {};
    if (isArray) {
      // An array is plain when its own keys are exactly its indexes and "length".
      const length = keys.length - 1;
      if (length !== (value as unknown[]).length) throw new Rejected("sparse-array");
      keys.length = length;
    }
    for (const key of keys) {
      if (typeof key === "symbol") throw new Rejected("symbol-key");
      const descriptor = descriptors[key] as PropertyDescriptor;
      if (!descriptor.enumerable) throw new Rejected(isArray ? "sparse-array" : "non-plain-object");
      path.push(isArray ? Number(key) : key);
      if (!("value" in descriptor)) throw new Rejected("accessor");
      // defineProperty, because assigning to "__proto__" would set the prototype instead of a key.
      Object.defineProperty(result, key, {
        value: copy(descriptor.value),
        enumerable: true,
        writable: true,
        configurable: true,
      });
      path.pop();
    }
    ancestors.delete(value);
    return result;
  }

  try {
    return { ok: true, value: copy(input) };
  } catch (error) {
    if (error instanceof Rejected) return { ok: false, reason: error.reason, path };
    throw error;
  }
}
