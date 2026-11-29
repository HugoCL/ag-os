import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { startLocalOwner } from "../../kernel/src/server.ts";
import { Store } from "../../kernel/src/store.ts";
import type { Runtime } from "../../protocol/src/index.ts";
import { type MakeDriver, sqliteFixture } from "./fixture.ts";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("../../cli/src/agos.ts", import.meta.url));
export const SLOW_SQL = `WITH RECURSIVE seq(x) AS (VALUES(0) UNION ALL SELECT x+1 FROM seq WHERE x<70000000)
  SELECT max(x) AS n FROM seq`;

export async function healthDuringSql(makeDriver: MakeDriver, runtime: Runtime = "container") {
  const dir = mkdtempSync(join(tmpdir(), "agos-health-"));
  const workDir = join(dir, "runtime");
  mkdirSync(workDir);
  const store = new Store(join(dir, "control.sqlite"));
  const app = sqliteFixture(store, store.localOrg(), runtime).app("Lenta");
  await store.close();
  try {
    const server = await startLocalOwner({
      dir,
      port: 0,
      devLocalOwner: true,
      drivers: { [runtime]: () => makeDriver({ sandbox: true, workDir }) },
    });
    try {
      const env = { ...process.env, AGOS_STATE_DIR: dir, AGOS_PORT: String(server.address.port) };
      const agos = async (...args: string[]) =>
        JSON.parse((await run(process.execPath, [cli, ...args], { env, timeout: 20_000 })).stdout);
      const { id } = await agos("app", "start", app.id);
      const query = (sql: string) => agos("app", "invoke", id, "sql", JSON.stringify(["query", sql]));
      const expected = { status: "done", value: [{ n: 1 }] };
      assert.deepEqual(await query("SELECT 1 AS n"), expected);
      const url = `http://127.0.0.1:${server.address.port}/health`;
      assert.equal((await fetch(url)).status, 204);
      let finished = false;
      const pending = query(SLOW_SQL).finally(() => {
        finished = true;
      });
      void pending.catch(() => {});
      await setTimeout(500);
      const samples: number[] = [];
      while (!finished) {
        const start = performance.now();
        assert.equal((await fetch(url, { signal: AbortSignal.timeout(10_000) })).status, 204);
        if (!finished) samples.push(performance.now() - start);
        await setTimeout(20);
      }
      const result: unknown = await pending;
      assert.ok(samples.length >= 20, "La consulta no estuvo activa durante suficientes muestras.");
      const sorted = samples.toSorted((a, b) => a - b);
      const p95 = sorted[Math.floor(0.95 * sorted.length)] as number;
      const recovered = JSON.stringify(await query("SELECT 1 AS n")) === JSON.stringify(expected);
      return { result, samples, p95, recovered };
    } finally {
      await server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
