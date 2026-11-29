import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("resolves a relative state directory at the repository root from either command's working directory", () => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const resolver = new URL("./local-owner.ts", import.meta.url);
  const command = `import { localOwnerConfig } from ${JSON.stringify(resolver.href)}; console.log(localOwnerConfig().dir);`;
  for (const cwd of [root, join(root, "packages/kernel")]) {
    const dir = execFileSync(process.execPath, ["--input-type=module", "-e", command], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, AGOS_STATE_DIR: "./state", AGOS_PORT: "8740" },
    }).trim();
    assert.equal(dir, join(root, "state"));
  }
});
