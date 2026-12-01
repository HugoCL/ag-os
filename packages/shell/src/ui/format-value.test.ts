import assert from "node:assert/strict";
import test from "node:test";
import { formatValue, maxFormatChars, maxFormatDepth, maxFormatEntries } from "./format-value.ts";

/** Wraps a value so every property read is counted, at every level. */
function counted<T extends object>(value: T) {
  const reads = { count: 0 };
  const wrap = (target: object): object =>
    new Proxy(target, {
      get(source, key, receiver) {
        const child = Reflect.get(source, key, receiver);
        if (typeof key === "symbol" || key === "length") return child;
        reads.count++;
        return typeof child === "object" && child !== null ? wrap(child) : child;
      },
    });
  return { value: wrap(value) as T, reads };
}

test("a deep value opens maxFormatDepth levels and stops", () => {
  let deep: Record<string, unknown> = { fin: true };
  for (let level = 0; level < 100_000; level++) deep = { a: deep };
  const text = formatValue(deep);
  assert.equal(text.match(/"a": /g)?.length, maxFormatDepth, text);
  assert.match(text, /"a": \{…\}/);

  const { value, reads } = counted(deep);
  formatValue(value);
  assert.equal(reads.count, maxFormatDepth, "deeper levels are never read");
});

test("a wide value reads at most maxFormatEntries entries in all, however it nests", () => {
  const wide = counted(Array.from({ length: 1_000_000 }, (_, index) => index));
  const list = formatValue(wide.value);
  assert.equal(wide.reads.count, maxFormatEntries);
  assert.equal(list.split("\n").filter((line) => /^ {2}\d+,?$/.test(line)).length, maxFormatEntries);
  assert.match(list, /\n {2}…\n\]$/, "the cut is marked");

  const keys = counted(Object.fromEntries(Array.from({ length: 100_000 }, (_, index) => [`k${index}`, index])));
  formatValue(keys.value);
  assert.equal(keys.reads.count, maxFormatEntries);

  // Ten entries at each of six levels would be a million leaves; the budget is shared, so it stays at the cap.
  let nested: unknown = 1;
  for (let level = 0; level < 6; level++) nested = Array.from({ length: 10 }, () => nested);
  const grid = counted(nested as object);
  const text = formatValue(grid.value);
  assert.equal(grid.reads.count, maxFormatEntries);
  assert.ok(text.length <= maxFormatChars, `${text.length}`);
});

test("a value never runs past maxFormatChars, and a cut ends in …", () => {
  const long = formatValue("x".repeat(1_000_000));
  assert.equal(long.length, maxFormatChars);
  assert.ok(long.endsWith("…"));
  const strings = formatValue(Array.from({ length: 10 }, () => "y".repeat(5_000)));
  assert.equal(strings.length, maxFormatChars);
  assert.ok(strings.endsWith("…"));
  const key = formatValue({ ["k".repeat(5_000)]: 1 });
  assert.equal(key.length, maxFormatChars);
  assert.equal(formatValue({ filas: 2 }), '{\n  "filas": 2\n}', "a small value is not cut");
  assert.equal(formatValue([]), "[]");
  assert.equal(formatValue({}), "{}");
});

test("it never throws: cycles, BigInt, getters and proxies that throw, and values JSON cannot hold", () => {
  const cycle: Record<string, unknown> = { nombre: "a" };
  cycle.self = cycle;
  const list: unknown[] = [1];
  list.push(list);
  assert.equal(formatValue(cycle), '{\n  "nombre": "a",\n  "self": [circular]\n}');
  assert.equal(formatValue(list), "[\n  1,\n  [circular]\n]");
  const shared = { a: 1 };
  assert.doesNotMatch(formatValue([shared, shared]), /circular/, "a value seen twice side by side is not a cycle");

  assert.equal(formatValue({ total: 12n }), '{\n  "total": 12n\n}');
  const getter = Object.defineProperty({ ok: 1 }, "boom", {
    enumerable: true,
    get() {
      throw new Error("no");
    },
  });
  assert.equal(formatValue(getter), '{\n  "ok": 1,\n  "boom": [no legible]\n}');
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  assert.equal(formatValue(proxy), "[no legible]");
  const keys = new Proxy(
    {},
    {
      ownKeys() {
        throw new Error("no");
      },
    },
  );
  assert.equal(typeof formatValue({ a: keys }), "string");
  assert.equal(
    formatValue({
      toJSON() {
        throw new Error("never called");
      },
    }),
    '{\n  "toJSON": [función]\n}',
  );
  assert.equal(formatValue(undefined), "undefined");
  assert.equal(formatValue(Symbol("s")), "Symbol(s)");
  assert.equal(formatValue(null), "null");
});
