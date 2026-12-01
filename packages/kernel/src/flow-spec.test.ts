import assert from "node:assert/strict";
import { test } from "node:test";
import { StoreInputError } from "@ag-os/protocol";
import { dueSchedule, type FlowNode, invokable, isTrigger, parseFlowSpec, resolveArguments } from "./flow-spec.ts";

const apps = new Set(["app-a", "app-b", "app-c"]);

const spec = (change: Record<string, unknown> = {}) => ({
  version: 1,
  nodes: [
    { id: "start", kind: "trigger.manual" },
    { id: "read", kind: "app.invoke", appId: "app-a", method: "list", arguments: [] },
    {
      id: "add",
      kind: "app.invoke",
      appId: "app-b",
      method: "add",
      arguments: [
        { source: "input", pointer: "/item" },
        { source: "node", node: "read", pointer: "/text" },
      ],
    },
  ],
  edges: [
    { from: "start", to: "read" },
    { from: "read", to: "add" },
  ],
  ...change,
});

test("a manual flow of two apps parses, and a pointer to a predecessor resolves", () => {
  const parsed = parseFlowSpec(spec(), apps);
  assert.deepEqual(
    parsed.nodes.map((node) => node.id),
    ["start", "read", "add"],
  );
  const add = parsed.nodes[2];
  assert.equal(add?.kind, "app.invoke");
  if (add?.kind !== "app.invoke") return;
  assert.deepEqual(resolveArguments(add, { item: "cajas" }, new Map([["read", { text: "cajas" }]])), [
    "cajas",
    "cajas",
  ]);
});

test("the parser refuses hostile flow specs", () => {
  const cases: [string, unknown][] = [
    ["not an object", []],
    ["a wrong version", spec({ version: 2 })],
    ["a code node", spec({ nodes: [...(spec().nodes as object[]), { id: "code", kind: "code" }] })],
    ["an HTTP node", spec({ nodes: [{ id: "start", kind: "http" }] })],
    [
      "a manual trigger and a schedule trigger",
      spec({
        nodes: [
          { id: "start", kind: "trigger.manual" },
          { id: "clock", kind: "trigger.schedule", cron: "* * * * *" },
          { id: "read", kind: "app.invoke", appId: "app-a", method: "list", arguments: [] },
        ],
        edges: [
          { from: "start", to: "read" },
          { from: "clock", to: "read" },
        ],
      }),
    ],
    [
      "two triggers",
      spec({
        nodes: [
          { id: "start", kind: "trigger.manual" },
          { id: "again", kind: "trigger.manual" },
        ],
      }),
    ],
    [
      "no trigger",
      spec({ nodes: [{ id: "read", kind: "app.invoke", appId: "app-a", method: "list", arguments: [] }] }),
    ],
    [
      "a cycle",
      spec({
        edges: [
          { from: "start", to: "read" },
          { from: "read", to: "add" },
          { from: "add", to: "read" },
        ],
      }),
    ],
    [
      "a node the trigger does not reach",
      spec({
        nodes: [
          { id: "start", kind: "trigger.manual" },
          { id: "read", kind: "app.invoke", appId: "app-a", method: "list", arguments: [] },
          { id: "orphan", kind: "app.invoke", appId: "app-b", method: "add", arguments: [] },
        ],
        edges: [{ from: "start", to: "read" }],
      }),
    ],
    [
      "51 nodes",
      spec({
        nodes: [
          { id: "start", kind: "trigger.manual" },
          ...Array.from({ length: 50 }, (_, index) => ({
            id: `n${index}`,
            kind: "app.invoke",
            appId: "app-a",
            method: "list",
            arguments: [],
          })),
        ],
        edges: [
          { from: "start", to: "n0" },
          ...Array.from({ length: 49 }, (_, index) => ({ from: `n${index}`, to: `n${index + 1}` })),
        ],
      }),
    ],
    [
      "a pointer to a node that is not a predecessor",
      spec({
        nodes: [
          { id: "start", kind: "trigger.manual" },
          {
            id: "add",
            kind: "app.invoke",
            appId: "app-b",
            method: "add",
            arguments: [{ source: "node", node: "later", pointer: "/text" }],
          },
          { id: "later", kind: "app.invoke", appId: "app-a", method: "list", arguments: [] },
        ],
        edges: [
          { from: "start", to: "add" },
          { from: "add", to: "later" },
        ],
      }),
    ],
    [
      "a pointer to the node itself",
      spec({
        nodes: [
          { id: "start", kind: "trigger.manual" },
          {
            id: "add",
            kind: "app.invoke",
            appId: "app-a",
            method: "add",
            arguments: [{ source: "node", node: "add", pointer: "" }],
          },
        ],
        edges: [{ from: "start", to: "add" }],
      }),
    ],
    [
      "an app of another workspace",
      spec({
        nodes: [
          { id: "start", kind: "trigger.manual" },
          { id: "read", kind: "app.invoke", appId: "app-foreign", method: "list", arguments: [] },
        ],
        edges: [{ from: "start", to: "read" }],
      }),
    ],
  ];
  for (const [label, value] of cases) {
    assert.throws(() => parseFlowSpec(value, apps), StoreInputError, label);
  }
});

test("an empty pointer maps the whole document from the input and from a predecessor", () => {
  const parsed = parseFlowSpec(
    spec({
      nodes: [
        { id: "start", kind: "trigger.manual" },
        {
          id: "read",
          kind: "app.invoke",
          appId: "app-a",
          method: "list",
          arguments: [{ source: "input", pointer: "" }],
        },
        {
          id: "add",
          kind: "app.invoke",
          appId: "app-b",
          method: "add",
          arguments: [{ source: "node", node: "read", pointer: "" }],
        },
      ],
    }),
    apps,
  );
  const read = parsed.nodes.find((node) => node.id === "read");
  const add = parsed.nodes.find((node) => node.id === "add");
  assert.equal(read?.kind, "app.invoke");
  assert.equal(add?.kind, "app.invoke");
  if (read?.kind !== "app.invoke" || add?.kind !== "app.invoke") return;
  const input = { item: "cajas", n: 2 };
  const output = { text: "cajas", extra: true };
  assert.deepEqual(resolveArguments(read, input, new Map()), [input]);
  assert.deepEqual(resolveArguments(add, null, new Map([["read", output]])), [output]);
});

test("control: the same pointer to a graph predecessor is accepted", () => {
  const parsed = parseFlowSpec(spec(), apps);
  const add = parsed.nodes.find((node) => node.id === "add");
  assert.equal(add?.kind, "app.invoke");
});

test("schedule triggers accept bounded five-field UTC cron and reject hostile input", () => {
  const withCron = (cron: unknown) => {
    const flow = spec();
    return { ...flow, nodes: [{ id: "start", kind: "trigger.schedule", cron }, ...flow.nodes.slice(1)] };
  };
  for (const cron of ["* * * * *", "0 8 * * 1-5", "0,15,30,45 */2 1 * 7", "0 0 29 2 *"]) {
    assert.deepEqual(parseFlowSpec(withCron(cron), apps).nodes[0], { id: "start", kind: "trigger.schedule", cron });
  }
  for (const cron of [
    null,
    "@hourly",
    "* * * * * *",
    "*/0 * * * *",
    "*/9999999999999 * * * *",
    "60 * * * *",
    "* * 0 * *",
    "* * * 13 *",
    "* * * * 8",
    "8-2 * * * *",
    "* * * * MON",
    "* * * * *\n0",
    "* * * * *\0",
    "*".repeat(100_000),
  ]) {
    assert.throws(() => parseFlowSpec(withCron(cron), apps), StoreInputError);
  }
});

test("cron computes leap dates and combines restricted month days and weekdays in UTC", () => {
  assert.deepEqual(dueSchedule("0 8 29 2 *", Date.UTC(2024, 1, 29, 8), Date.UTC(2032, 1, 29, 8)), {
    count: 2,
    latest: Date.UTC(2032, 1, 29, 8),
  });
  assert.deepEqual(dueSchedule("0 9 2 1 7", Date.UTC(2026, 0, 1), Date.UTC(2026, 0, 4, 9)), {
    count: 2,
    latest: Date.UTC(2026, 0, 4, 9),
  });
  assert.deepEqual(dueSchedule("*/15 0 * * *", Date.UTC(2026, 0, 1, 23, 59), Date.UTC(2026, 0, 2, 0, 30)), {
    count: 3,
    latest: Date.UTC(2026, 0, 2, 0, 30),
  });
});

test("only trigger kinds are flow roots", () => {
  assert.equal(isTrigger({ id: "a", kind: "trigger.manual" }), true);
  assert.equal(isTrigger({ id: "a", kind: "trigger.schedule", cron: "* * * * *" }), true);
  assert.equal(isTrigger({ id: "a", kind: "app.invoke", appId: "app-a", method: "list", arguments: [] }), false);
});

test("the scheduler invokes only an app.invoke node and refuses any other kind", () => {
  const call: FlowNode = { id: "a", kind: "app.invoke", appId: "app-a", method: "list", arguments: [] };
  assert.equal(invokable(call), call);
  assert.throws(() => invokable({ id: "start", kind: "trigger.manual" }), /no se puede invocar/);
  assert.throws(() => invokable({ id: "gate", kind: "branch" } as never), /no se puede invocar/);
});
