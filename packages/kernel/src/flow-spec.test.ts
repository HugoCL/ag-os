import assert from "node:assert/strict";
import { test } from "node:test";
import { StoreInputError } from "@ag-os/protocol";
import {
  chooseEdge,
  dueSchedule,
  type FlowNode,
  invokable,
  isTrigger,
  parseFlowSpec,
  resolveArguments,
} from "./flow-spec.ts";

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

const gate = (cases: unknown[], extra: Record<string, unknown> = { default: "other" }) => ({
  version: 1,
  nodes: [
    { id: "start", kind: "trigger.manual" },
    { id: "read", kind: "app.invoke", appId: "app-a", method: "list", arguments: [] },
    { id: "gate", kind: "branch", cases, ...extra },
    { id: "then", kind: "app.invoke", appId: "app-b", method: "add", arguments: [] },
    { id: "other", kind: "app.invoke", appId: "app-c", method: "add", arguments: [] },
  ],
  edges: [
    { from: "start", to: "read" },
    { from: "read", to: "gate" },
    { from: "gate", to: "then" },
    { from: "gate", to: "other" },
  ],
});

const when = (compare: string, value?: unknown, pointer = "/count") => ({
  read: { source: "node", node: "read", pointer },
  compare,
  ...(value === undefined ? {} : { value }),
  to: "then",
});

const branchNode = (cases: unknown[], extra?: Record<string, unknown>) => {
  const node = parseFlowSpec(gate(cases, extra), apps).nodes.find((item) => item.id === "gate");
  assert.equal(node?.kind, "branch");
  if (node?.kind !== "branch") throw new Error("not a branch");
  return node;
};

test("a branch follows the first comparison that holds, each comparison is exact, and no case falls to the default", () => {
  const outputs = (count: unknown) => new Map([["read", { count } as never]]);
  const pick = (compare: string, value: unknown, found: unknown) =>
    chooseEdge(branchNode([when(compare, value)]), null, outputs(found));
  assert.equal(pick("equals", 3, 3), "then");
  assert.equal(pick("equals", 3, "3"), "other", "equals does not coerce");
  assert.equal(pick("equals", { a: [1, { b: null }] }, { a: [1, { b: null }] }), "then", "equals is deep");
  assert.equal(pick("equals", null, null), "then", "null is a value");
  assert.equal(pick("not_equals", 3, 4), "then");
  assert.equal(pick("not_equals", 3, 3), "other");
  assert.equal(pick("less_than", 3, 2), "then");
  assert.equal(pick("less_than", 3, 3), "other");
  assert.equal(pick("greater_than", 3, 4), "then");
  assert.equal(pick("greater_than", 3, 3), "other");
  assert.equal(pick("greater_than", 3, "9"), "other", "an order needs two numbers");
  assert.equal(chooseEdge(branchNode([when("exists")]), null, outputs(null)), "then", "a present null exists");
  assert.equal(chooseEdge(branchNode([when("exists", undefined, "/gone")]), null, outputs(1)), "other");
  assert.equal(
    chooseEdge(branchNode([when("not_equals", 1, "/gone")]), null, outputs(1)),
    "other",
    "a comparison against a missing value does not hold",
  );
  assert.equal(chooseEdge(branchNode([when("equals", 1, "/gone")]), null, outputs(1)), "other");
  const first = branchNode([
    { ...when("equals", 5), to: "other" },
    { ...when("greater_than", 1), to: "then" },
  ]);
  assert.equal(chooseEdge(first, null, outputs(5)), "other", "the first case that holds wins");
  assert.equal(chooseEdge(first, null, outputs(2)), "then");
  assert.equal(chooseEdge(first, null, outputs(0)), "other", "the default edge");
  assert.equal(chooseEdge(branchNode([when("equals", 9)], {}), null, outputs(0)), undefined, "no default, no edge");
  const fromInput = branchNode([{ read: { source: "input", pointer: "/n" }, compare: "equals", value: 1, to: "then" }]);
  assert.equal(chooseEdge(fromInput, { n: 1 }, new Map()), "then");
  assert.equal(chooseEdge(fromInput, { n: 2 }, new Map()), "other");
});

test("the parser refuses a malformed branch, and the same branch with a valid shape parses", () => {
  assert.doesNotThrow(() => parseFlowSpec(gate([when("equals", 3)]), apps));
  assert.doesNotThrow(() => parseFlowSpec(gate([when("exists")]), apps));
  const refused: [string, unknown][] = [
    ["no cases", gate([])],
    ["17 cases", gate(Array.from({ length: 17 }, () => when("equals", 1)))],
    ["an unknown comparison", gate([when("matches", "x")])],
    ["equals without a constant", gate([when("equals")])],
    ["exists with a constant", gate([when("exists", 1)])],
    ["an order against a string", gate([when("less_than", "3")])],
    ["a case to a node that is not a successor", gate([{ ...when("equals", 1), to: "read" }])],
    ["a case to a node that does not exist", gate([{ ...when("equals", 1), to: "ghost" }])],
    ["a default that is not a successor", gate([when("equals", 1)], { default: "start" })],
    [
      "a case that reads a node that is not a predecessor",
      gate([{ ...when("equals", 1), read: { source: "node", node: "then", pointer: "" } }]),
    ],
    ["a bad pointer", gate([when("equals", 1, "count")])],
    ["an extra key on a case", gate([{ ...when("equals", 1), extra: true }])],
    ["an extra key on the node", gate([when("equals", 1)], { default: "other", expression: "a == b" })],
    ["a constant that is not JSON", gate([when("equals", { toJSON: () => 1, a: undefined, b: () => 1 })])],
  ];
  for (const [name, input] of refused) assert.throws(() => parseFlowSpec(input, apps), StoreInputError, name);
});

test("a node after a branch with two incoming edges is refused, and the same shape before a branch parses", () => {
  const joined = gate([when("equals", 1)]);
  const nodes = [...joined.nodes, { id: "join", kind: "app.invoke", appId: "app-a", method: "list", arguments: [] }];
  const edges = [...joined.edges, { from: "then", to: "join" }, { from: "other", to: "join" }];
  assert.throws(() => parseFlowSpec({ ...joined, nodes, edges }, apps), /bifurcación/);
  const deeper = [
    ...joined.nodes,
    { id: "mid", kind: "app.invoke", appId: "app-a", method: "list", arguments: [] },
    { id: "join", kind: "app.invoke", appId: "app-a", method: "list", arguments: [] },
  ];
  assert.throws(
    () =>
      parseFlowSpec(
        {
          ...joined,
          nodes: deeper,
          edges: [
            ...joined.edges,
            { from: "then", to: "mid" },
            { from: "mid", to: "join" },
            { from: "other", to: "join" },
          ],
        },
        apps,
      ),
    /bifurcación/,
  );
  const diamond = {
    version: 1,
    nodes: [
      { id: "start", kind: "trigger.manual" },
      { id: "left", kind: "app.invoke", appId: "app-a", method: "list", arguments: [] },
      { id: "right", kind: "app.invoke", appId: "app-b", method: "list", arguments: [] },
      { id: "join", kind: "app.invoke", appId: "app-c", method: "list", arguments: [] },
    ],
    edges: [
      { from: "start", to: "left" },
      { from: "start", to: "right" },
      { from: "left", to: "join" },
      { from: "right", to: "join" },
    ],
  };
  assert.doesNotThrow(() => parseFlowSpec(diamond, apps), "a fan-in that no branch precedes is still allowed");
});

test("a delay lasts from one minute to 30 days, and an approval takes no other key", () => {
  const waits = (node: Record<string, unknown>) => ({
    version: 1,
    nodes: [
      { id: "start", kind: "trigger.manual" },
      { id: "wait", ...node },
    ],
    edges: [{ from: "start", to: "wait" }],
  });
  for (const minutes of [1, 60, 43_200]) {
    assert.doesNotThrow(() => parseFlowSpec(waits({ kind: "delay", minutes }), apps), String(minutes));
  }
  for (const minutes of [0, -1, 43_201, 1.5, "5", null, Number.NaN]) {
    assert.throws(() => parseFlowSpec(waits({ kind: "delay", minutes }), apps), StoreInputError, String(minutes));
  }
  assert.throws(() => parseFlowSpec(waits({ kind: "delay" }), apps), StoreInputError);
  assert.doesNotThrow(() => parseFlowSpec(waits({ kind: "approval" }), apps));
  assert.throws(() => parseFlowSpec(waits({ kind: "approval", approver: "x" }), apps), StoreInputError);
});
