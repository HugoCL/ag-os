import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const kernelPath = fileURLToPath(new URL("../packages/kernel/src/main.ts", import.meta.url));
const cliPath = fileURLToPath(new URL("../packages/cli/src/agos.ts", import.meta.url));
const dir = mkdtempSync(join(homedir(), ".agos-scenario-"));
writeFileSync(join(dir, "main.js"), 'export default "hola";\n');
writeFileSync(join(dir, "datos.bin"), Uint8Array.of(0, 255));
const env = { ...process.env, AGOS_STATE_DIR: dir, AGOS_PORT: "0" };
const kernel = spawn(process.execPath, [kernelPath, "--dev-local-owner"], {
  env, stdio: ["ignore", "pipe", "inherit"],
});
const closed = once(kernel, "close");
const lines = createInterface({ input: kernel.stdout });

try {
  const [ready] = await Promise.race([once(lines, "line", { signal: AbortSignal.timeout(5000) }), closed]);
  assert.match(String(ready), /^Kernel en ws:\/\/127\.0\.0\.1:\d+\/rpc$/);
  console.log(ready);
  const url = new URL(ready.replace("Kernel en ", ""));
  env.AGOS_PORT = url.port;
  function agos(...args) {
    console.log(`$ agos ${args.join(" ")}`);
    const result = execFileSync(cliPath, args, { cwd: dir, env, encoding: "utf8", timeout: 5000 }).trim();
    console.log(result);
    return JSON.parse(result);
  }

  const workspace = agos("workspace", "create", "Taller");
  assert.deepEqual(agos("workspace", "list"), [workspace]);
  const bundle = agos("bundle", "upload", "main.js", "datos.bin");
  assert.deepEqual(agos("bundle", "upload", "main.js", "datos.bin"), bundle);
  const app = agos("app", "create", "Notas", workspace.id, bundle.id, "container");
  assert.deepEqual(agos("app", "list"), [app]);
  const audit = agos("audit", "list");
  assert.deepEqual(audit.map((event) => event.kind), [
    "org.create", "workspace.create", "bundle.upload", "bundle.upload", "app.create",
  ]);
  for (const [i, event] of audit.entries()) {
    assert.equal(event.sequence, i + 1);
    assert.equal(event.previousHash, audit[i - 1]?.hash ?? null);
  }
} finally {
  lines.close();
  kernel.kill();
  try {
    await closed;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
