import { createElement, type ReactNode } from "react";

/**
 * The Markdown a model may write, as a closed set of nodes. Anything the parser does not recognise stays text,
 * and the renderer below only ever creates the intrinsic elements named here.
 */
export type Inline =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string }
  | { kind: "strong"; children: Inline[] }
  | { kind: "em"; children: Inline[] }
  | { kind: "link"; href: string; children: Inline[] };

export type Block =
  | { kind: "paragraph"; text: string }
  | { kind: "heading"; level: number; text: string }
  | { kind: "list"; ordered: boolean; start: number; items: string[] }
  | { kind: "quote"; text: string }
  | { kind: "table"; head: string[]; rows: string[][] }
  | { kind: "code"; language: string; code: string };

/** The one gate for a URL the model wrote: an absolute http or https URL, or nothing. */
export function safeHref(raw: string): string | undefined {
  if (raw.length > 2048 || !/^https?:\/\/[^\s<>"'`]+$/iu.test(raw)) return undefined;
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

const fenceOpen = /^ {0,3}(`{3,}|~{3,})\s*([^`\s]*)/u;
const fenceClose = /^ {0,3}(`{3,}|~{3,})[ \t]*$/u;
const headingLine = /^ {0,3}(#{1,6})[ \t]+(.*)$/u;
const listItem = /^\s*(?:[-*+]|(\d{1,9})[.)])\s+(.*)$/u;
const quoteLine = /^ {0,3}>\s?(.*)$/u;

/** A run of the opener's character, at least as long, alone on its line: a line that only starts with it is code. */
function closesFence(line: string, marker: string): boolean {
  const run = fenceClose.exec(line)?.[1];
  return run !== undefined && run[0] === marker[0] && run.length >= marker.length;
}

/** A line with an unescaped `|`. The outer pipes are optional, as in GFM: `a | b` is a row too. */
function hasPipe(line: string | undefined): line is string {
  return line !== undefined && /(?<!\\)\|/u.test(line);
}

/**
 * A table renders a cell for every column of every row, padding short rows, so its cost is columns × rows whatever
 * the text's length. Past this many cells, header included, the table stays as written.
 */
export const maxTableCells = 2000;

/** The header's cells when `line` and `next` open a table: a row, then a rule of the same width. */
function tableHead(line: string, next: string | undefined): string[] | undefined {
  if (!hasPipe(line) || !hasPipe(next)) return undefined;
  const rule = cells(next);
  if (!rule.every((cell) => /^:?-+:?$/u.test(cell))) return undefined;
  const head = cells(line);
  return head.length === rule.length ? head : undefined;
}

/** `## Title ##` is "Title"; the closing hashes are decoration. */
function headingText(raw: string): string {
  const text = raw.trimEnd();
  let end = text.length;
  while (end > 0 && text[end - 1] === "#") end--;
  return end === text.length || end === 0 || text[end - 1] === " " ? text.slice(0, end).trimEnd() : text;
}

function cells(line: string): string[] {
  return line
    .trim()
    .replace(/^\||\|$/gu, "")
    .split(/(?<!\\)\|/u)
    .map((cell) => cell.trim().replaceAll("\\|", "|"));
}

/** A line that opens a block other than a table, so it ends a table's body. */
function startsOtherBlock(line: string): boolean {
  return fenceOpen.test(line) || headingLine.test(line) || listItem.test(line) || quoteLine.test(line);
}

function startsBlock(line: string, next: string | undefined): boolean {
  return startsOtherBlock(line) || tableHead(line, next) !== undefined;
}

export function parseBlocks(markdown: string): Block[] {
  const lines = markdown.replace(/\r\n?/gu, "\n").split("\n");
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    const fence = fenceOpen.exec(line);
    if (fence) {
      const marker = fence[1] ?? "```";
      const body: string[] = [];
      i++;
      // A fence still open when the text ends is code, so a reply mid-stream already reads as code.
      while (i < lines.length && !closesFence(lines[i] ?? "", marker)) body.push(lines[i++] ?? "");
      i++;
      blocks.push({ kind: "code", language: (fence[2] ?? "").slice(0, 32), code: body.join("\n") });
      continue;
    }
    const heading = headingLine.exec(line);
    if (heading) {
      blocks.push({ kind: "heading", level: (heading[1] ?? "#").length, text: headingText(heading[2] ?? "") });
      i++;
      continue;
    }
    const item = listItem.exec(line);
    if (item) {
      const ordered = item[1] !== undefined;
      const start = ordered ? Number(item[1]) : 1;
      const items: string[] = [];
      for (
        let match: RegExpExecArray | null = item;
        match && (match[1] !== undefined) === ordered;
        match = listItem.exec(lines[i] ?? "")
      ) {
        items.push(match[2] ?? "");
        i++;
      }
      blocks.push({ kind: "list", ordered, start, items });
      continue;
    }
    if (quoteLine.test(line)) {
      const quote: string[] = [];
      for (let match = quoteLine.exec(line); match; match = quoteLine.exec(lines[i] ?? "")) {
        quote.push(match[1] ?? "");
        i++;
      }
      blocks.push({ kind: "quote", text: quote.join(" ") });
      continue;
    }
    const head = tableHead(line, lines[i + 1]);
    if (head) {
      const start = i;
      i += 2;
      // As in GFM, the body runs to a blank line or another block, so a row may drop its outer pipes.
      while (i < lines.length && (lines[i] ?? "").trim() && !startsOtherBlock(lines[i] ?? "")) i++;
      const rows = lines.slice(start + 2, i);
      if (head.length * (rows.length + 1) > maxTableCells) {
        blocks.push({ kind: "paragraph", text: lines.slice(start, i).join("\n") });
        continue;
      }
      blocks.push({
        kind: "table",
        head,
        rows: rows.map((raw) => {
          const row = cells(raw);
          return head.map((_, column) => row[column] ?? "");
        }),
      });
      continue;
    }
    if (!line.trim()) {
      i++;
      continue;
    }
    const text = [line];
    i++;
    while (i < lines.length && (lines[i] ?? "").trim() && !startsBlock(lines[i] ?? "", lines[i + 1])) {
      text.push(lines[i++] ?? "");
    }
    blocks.push({ kind: "paragraph", text: text.join("\n") });
  }
  return blocks;
}

/**
 * Code spans, `**strong**`, `*em*` and `[text](http…)`, nested in any order. A delimiter with no partner, a link
 * whose URL fails `safeHref`, and an image `![alt](url)` stay literal. Searches for a closing delimiter either
 * consume up to it or fail at the next candidate, so a long run of unmatched delimiters stays near linear.
 */
export function parseInline(text: string): Inline[] {
  const out: Inline[] = [];
  let stops: Int32Array | undefined;
  let runs: Map<number, { starts: number[]; next: number }> | undefined;
  let plain = "";
  const flush = () => {
    if (plain) out.push({ kind: "text", text: plain });
    plain = "";
  };
  const urlEnds = () => {
    stops ??= urlStops(text);
    return stops;
  };
  let i = 0;
  while (i < text.length) {
    const char = text[i];
    if (char === "`") {
      let run = 1;
      while (text[i + run] === "`") run++;
      const marker = "`".repeat(run);
      runs ??= backtickRuns(text);
      const end = closingRun(runs, run, i);
      if (end !== undefined && end > i + run) {
        flush();
        out.push({ kind: "code", text: text.slice(i + run, end).trim() || text.slice(i + run, end) });
        i = end + run;
        continue;
      }
      plain += marker;
      i += run;
      continue;
    }
    if (char === "*" && text[i + 1] === "*") {
      const end = text.indexOf("**", i + 2);
      if (end > i + 2 && !/\s/u.test(text[i + 2] ?? "")) {
        flush();
        out.push({ kind: "strong", children: parseInline(text.slice(i + 2, end)) });
        i = end + 2;
        continue;
      }
      plain += "**";
      i += 2;
      continue;
    }
    if (char === "*") {
      const end = closingStar(text, i + 1);
      if (end > i + 1 && !/\s/u.test(text[i + 1] ?? "")) {
        flush();
        out.push({ kind: "em", children: parseInline(text.slice(i + 1, end)) });
        i = end + 1;
        continue;
      }
      plain += "*";
      i++;
      continue;
    }
    if (char === "!" && text[i + 1] === "[") {
      const image = linkSyntaxAt(text, i + 1, urlEnds);
      if (image) {
        plain += text.slice(i, image.end);
        i = image.end;
        continue;
      }
    }
    if (char === "[") {
      const link = linkSyntaxAt(text, i, urlEnds);
      const href = link && safeHref(link.url);
      if (link && href) {
        flush();
        out.push({ kind: "link", href, children: parseInline(link.label) });
        i = link.end;
        continue;
      }
    }
    plain += char;
    i++;
  }
  flush();
  return out;
}

/** Where each run of backticks starts, by its length: a code span closes on a run of the same length. */
function backtickRuns(text: string) {
  const runs = new Map<number, { starts: number[]; next: number }>();
  for (let i = 0; i < text.length; ) {
    if (text[i] !== "`") {
      i++;
      continue;
    }
    let run = 1;
    while (text[i + run] === "`") run++;
    const entry = runs.get(run) ?? { starts: [], next: 0 };
    entry.starts.push(i);
    runs.set(run, entry);
    i += run;
  }
  return runs;
}

/** The first run of `length` after `from`. The scan only moves forward, so each run is passed over once. */
function closingRun(runs: Map<number, { starts: number[]; next: number }>, length: number, from: number) {
  const entry = runs.get(length);
  if (!entry) return undefined;
  while ((entry.starts[entry.next] ?? Number.POSITIVE_INFINITY) <= from) entry.next++;
  return entry.starts[entry.next];
}

/** The next single `*`, stepping over `**` pairs so `*a **b** c*` keeps its strong inside the em. */
function closingStar(text: string, from: number): number {
  let i = text.indexOf("*", from);
  while (i !== -1 && text[i + 1] === "*") {
    const pair = text.indexOf("**", i + 2);
    if (pair === -1) return -1;
    i = text.indexOf("*", pair + 2);
  }
  return i;
}

/**
 * For each index, where a URL that starts there ends: at the next whitespace, or at the `)` that closes the URL's
 * own parentheses, so `https://x.example/a_(b)` keeps its `(b)`. That `)` is the first one after the start with as
 * many `(` before it as the start has. Two passes make every link attempt a lookup.
 */
function urlStops(text: string): Int32Array {
  const n = text.length;
  const depth = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) depth[i + 1] = (depth[i] ?? 0) + (text[i] === "(" ? 1 : text[i] === ")" ? -1 : 0);
  const closeByDepth = new Int32Array(2 * n + 1).fill(n);
  const stops = new Int32Array(n + 1).fill(n);
  let space = n;
  for (let i = n - 1; i >= 0; i--) {
    const level = (depth[i] ?? 0) + n;
    if (text[i] === ")") closeByDepth[level] = i;
    if (/\s/u.test(text[i] ?? "")) space = i;
    stops[i] = Math.min(space, closeByDepth[level] ?? n);
  }
  return stops;
}

/** `[label](url)` at `open`, whatever the URL. The label scan stops at the next bracket, so failures stay linear. */
function linkSyntaxAt(text: string, open: number, stops: () => Int32Array) {
  let close = open + 1;
  while (close < text.length && text[close] !== "]" && text[close] !== "[") close++;
  if (close === open + 1 || text[close] !== "]" || text[close + 1] !== "(") return undefined;
  const end = stops()[close + 2] ?? text.length;
  if (text[end] !== ")") return undefined;
  return { label: text.slice(open + 1, close), url: text.slice(close + 2, end), end: end + 1 };
}

export type CodeRenderer = (props: { key: string; code: string; language: string }) => ReactNode;

function renderInline(nodes: Inline[], key: string): ReactNode[] {
  return nodes.map((node, index) => {
    const id = `${key}.${index}`;
    if (node.kind === "text") return node.text;
    if (node.kind === "code") return createElement("code", { key: id, className: "ag-inline-code" }, node.text);
    if (node.kind === "link") {
      const props = { key: id, href: node.href, target: "_blank", rel: "noopener noreferrer" };
      return createElement("a", props, renderInline(node.children, id));
    }
    return createElement(node.kind, { key: id }, renderInline(node.children, id));
  });
}

const inline = (text: string, key: string) => renderInline(parseInline(text), key);

function table({ head, rows }: { head: string[]; rows: string[][] }, key: string) {
  const headRow = head.map((cell, n) => createElement("th", { key: n, scope: "col" }, inline(cell, `${key}.h${n}`)));
  const bodyRows = rows.map((row, r) =>
    createElement(
      "tr",
      { key: r },
      row.map((cell, n) => createElement("td", { key: n }, inline(cell, `${key}.${r}.${n}`))),
    ),
  );
  return createElement(
    "div",
    { key, className: "ag-table-scroll" },
    createElement(
      "table",
      { className: "ag-table" },
      createElement("thead", null, createElement("tr", null, headRow)),
      createElement("tbody", null, bodyRows),
    ),
  );
}

/** Model Markdown as React elements. Text reaches the DOM only as text children, which React escapes. */
export function renderMarkdown(markdown: string, renderCode: CodeRenderer): ReactNode[] {
  return parseBlocks(markdown).map((block, index) => {
    const key = `b${index}`;
    if (block.kind === "paragraph") return createElement("p", { key }, inline(block.text, key));
    if (block.kind === "heading") {
      return createElement(`h${Math.min(block.level + 2, 6)}`, { key }, inline(block.text, key));
    }
    if (block.kind === "list") {
      const start = block.ordered && block.start !== 1 ? { start: block.start } : {};
      const items = block.items.map((item, n) => createElement("li", { key: n }, inline(item, `${key}.${n}`)));
      return createElement(block.ordered ? "ol" : "ul", { key, ...start }, items);
    }
    if (block.kind === "quote") return createElement("blockquote", { key }, inline(block.text, key));
    if (block.kind === "table") return table(block, key);
    return renderCode({ key, code: block.code, language: block.language });
  });
}
