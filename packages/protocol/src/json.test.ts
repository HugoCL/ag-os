import assert from "node:assert/strict";
import { test } from "node:test";
import { type JsonRejection, MAX_JSON_DEPTH, parseJsonValue } from "./index.ts";

function nested(depth: number): unknown {
  let value: unknown = 0;
  for (let i = 0; i < depth; i++) value = [value];
  return value;
}

test("accepts plain JSON values and returns an equal copy", () => {
  const input = {
    null: null,
    flags: [true, false],
    numbers: [0, -1.5, 1e21],
    text: "hola",
    nested: { list: [{ a: 1 }, []], empty: {} },
  };
  const result = parseJsonValue(input);
  assert.deepEqual(result, { ok: true, value: input });
  assert.ok(result.ok);
  assert.notEqual(result.value, input);
});

test("accepts an object with a null prototype, as node:sqlite returns rows", () => {
  const row = Object.assign(Object.create(null), { id: 1 });
  const result = parseJsonValue(row);
  assert.ok(result.ok);
  assert.equal(Object.getPrototypeOf(result.value), Object.prototype);
  assert.deepEqual(result.value, { id: 1 });
});

test("the same object twice is not a cycle", () => {
  const shared = { a: 1 };
  assert.deepEqual(parseJsonValue([shared, shared]), { ok: true, value: [{ a: 1 }, { a: 1 }] });
});

test("a key named __proto__ stays a key", () => {
  const result = parseJsonValue(JSON.parse('{"__proto__": {"admin": true}}'));
  assert.ok(result.ok);
  assert.equal(Object.getPrototypeOf(result.value), Object.prototype);
  assert.deepEqual(Object.keys(result.value as object), ["__proto__"]);
});

test("accepts the deepest allowed value", () => {
  assert.ok(parseJsonValue(nested(MAX_JSON_DEPTH)).ok);
});

const cyclicObject: Record<string, unknown> = {};
cyclicObject.self = cyclicObject;
const cyclicArray: unknown[] = [];
cyclicArray.push([cyclicArray]);
const withExtraKey = Object.assign([1], { extra: 1 });
const hidden = Object.defineProperty({}, "secret", { value: 1, enumerable: false });

const rejected: [name: string, input: unknown, reason: JsonRejection, path: (string | number)[]][] = [
  ["undefined", undefined, "undefined", []],
  ["an undefined property", { a: undefined }, "undefined", ["a"]],
  ["BigInt", 1n, "bigint", []],
  ["a symbol", Symbol("s"), "symbol", []],
  ["a function", () => 1, "function", []],
  ["a class", class {}, "function", []],
  ["NaN", Number.NaN, "non-finite-number", []],
  ["Infinity", [1, Number.POSITIVE_INFINITY], "non-finite-number", [1]],
  ["a typed array", new Uint8Array(2), "non-plain-object", []],
  ["an ArrayBuffer", new ArrayBuffer(2), "non-plain-object", []],
  ["a Date", { at: new Date(0) }, "non-plain-object", ["at"]],
  ["a Map", new Map(), "non-plain-object", []],
  ["a class instance", new (class Point {})(), "non-plain-object", []],
  ["a boxed string", new String("s"), "non-plain-object", []],
  ["an array subclass", new (class List extends Array {})(), "non-plain-object", []],
  ["a hidden property", hidden, "non-plain-object", []],
  ["a sparse array", new Array(3), "sparse-array", []],
  ["an array with an extra key", withExtraKey, "sparse-array", []],
  ["a symbol key", { [Symbol("k")]: 1 }, "symbol-key", []],
  [
    "a getter",
    {
      get a() {
        return 1;
      },
    },
    "accessor",
    ["a"],
  ],
  ["an object cycle", cyclicObject, "cycle", ["self"]],
  ["an array cycle", cyclicArray, "cycle", [0, 0]],
  ["a value nested too deep", nested(MAX_JSON_DEPTH + 1), "too-deep", new Array(MAX_JSON_DEPTH).fill(0)],
];

for (const [name, input, reason, path] of rejected) {
  test(`rejects ${name}`, () => {
    assert.deepEqual(parseJsonValue(input), { ok: false, reason, path });
  });
}

test("never runs a getter of the input", () => {
  let ran = false;
  const input = {
    get trap() {
      ran = true;
      return 1;
    },
  };
  parseJsonValue(input);
  assert.equal(ran, false);
});

test("fails on purpose, to show that CI turns red", () => {
  assert.ok(parseJsonValue(1n).ok);
});
