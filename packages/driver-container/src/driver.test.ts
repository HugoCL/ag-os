import assert from "node:assert/strict";
import { test } from "node:test";
import type { BundleId, ProcessSpec } from "../../protocol/src/index.ts";
import { DEFAULT_LIMITS } from "../../protocol/src/index.ts";
import { containerArgs } from "./driver.ts";

const spec = {
  processId: "p1",
  appId: "a1",
  runtime: "container",
  bundle: { id: "b" as BundleId, entry: "main.js", files: new Map() },
  bindings: [],
  limits: DEFAULT_LIMITS,
} as unknown as ProcessSpec;
const options = { runtime: "runsc", image: "agos-guest:x", codeDir: "/code", name: "agos-1", sandbox: true };

test("runs the container with no network, a read-only root, no capabilities, and the default limits", () => {
  const args = containerArgs(spec, options).join(" ");
  for (const flag of [
    "--runtime runsc",
    "--network none",
    "--read-only",
    "--cap-drop ALL",
    "--security-opt no-new-privileges",
    "--user 65534:65534",
    "--pids-limit 64",
    `--memory ${256 * 1024 * 1024}`,
    `--memory-swap ${256 * 1024 * 1024}`,
    "--cpus 1",
    "--volume /code:/app:ro",
  ]) {
    assert.ok(args.includes(flag), flag);
  }
  assert.ok(args.endsWith(" agos-guest:x"));
  assert.doesNotMatch(args, /--env|-e |--privileged|host-gateway/);
});

test("the control turns every restriction off and keeps the limits", () => {
  const args = containerArgs(spec, { ...options, sandbox: false }).join(" ");
  for (const flag of ["--network none", "--read-only", "--cap-drop", "no-new-privileges", "65534"]) {
    assert.ok(!args.includes(flag), flag);
  }
  assert.ok(args.includes("--pids-limit 64"));
});
