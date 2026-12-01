/** Levels a shown value opens before the rest reads `{…}` or `[…]`. */
export const maxFormatDepth = 4;
/** Entries a shown value lists in all, across every level, so a wide value at each level cannot multiply. */
export const maxFormatEntries = 50;
/** Characters a shown value has at most, the last one `…` when it was cut. */
export const maxFormatChars = 2000;

const unreadable = "[no legible]";

/**
 * A tool value as indented text for a person to read. It walks at most `maxFormatEntries` entries and
 * `maxFormatDepth` levels and stops at `maxFormatChars`, so a deep or wide value costs the same as a small one. It
 * never throws: a cycle reads `[circular]`, a BigInt `12n`, and a getter or proxy that throws `[no legible]`. It never
 * calls `toJSON`. A string is shown as it is.
 */
export function formatValue(value: unknown): string {
  let text = "";
  let clipped = false;
  let entries = 0;
  const ancestors = new Set<object>();
  const full = () => text.length >= maxFormatChars;
  const write = (chunk: string) => {
    const room = maxFormatChars - text.length;
    if (chunk.length > room) clipped = true;
    if (room > 0) text += chunk.slice(0, room);
  };
  const quote = (string: string) => JSON.stringify(string.slice(0, maxFormatChars));
  const read = (source: object, key: string | number) => {
    try {
      return { value: Reflect.get(source, key) as unknown };
    } catch {
      return undefined;
    }
  };

  const leaf = (node: unknown) => {
    if (node === null) return "null";
    switch (typeof node) {
      case "string":
        return quote(node);
      case "number":
      case "boolean":
      case "symbol":
        return String(node);
      case "bigint":
        return `${node}n`;
      case "undefined":
        return "undefined";
      case "function":
        return "[función]";
    }
  };

  const walk = (node: unknown, depth: number, indent: string) => {
    if (full()) return;
    const simple = leaf(node);
    if (simple !== undefined) {
      write(simple);
      return;
    }
    const object = node as object;
    const list = Array.isArray(object);
    const stop = ancestors.has(object) ? "[circular]" : depth >= maxFormatDepth ? (list ? "[…]" : "{…}") : undefined;
    if (stop) {
      write(stop);
      return;
    }
    ancestors.add(object);
    const inner = `${indent}  `;
    let count = 0;
    const entry = (label: string, at: string | number) => {
      write(`${count ? "," : ""}\n${inner}${label}`);
      count++;
      entries++;
      const child = read(object, at);
      if (child) walk(child.value, depth + 1, inner);
      else write(unreadable);
    };
    const more = () => entries >= maxFormatEntries || full();
    write(list ? "[" : "{");
    if (list) {
      const length = (object as unknown[]).length;
      for (let index = 0; index < length; index++) {
        if (more()) {
          write(`${count ? "," : ""}\n${inner}…`);
          count++;
          break;
        }
        entry("", index);
      }
    } else {
      for (const key in object) {
        if (!Object.hasOwn(object, key)) continue;
        if (more()) {
          write(`${count ? "," : ""}\n${inner}…`);
          count++;
          break;
        }
        entry(`${quote(key)}: `, key);
      }
    }
    write(`${count ? `\n${indent}` : ""}${list ? "]" : "}"}`);
    ancestors.delete(object);
  };

  if (typeof value === "string") {
    write(value);
  } else {
    try {
      walk(value, 0, "");
    } catch {
      write(text ? `\n${unreadable}` : unreadable);
    }
  }
  return clipped ? `${text.slice(0, maxFormatChars - 1)}…` : text;
}
