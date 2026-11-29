import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { Session } from "node:inspector/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { Audit } from "../../packages/kernel/src/audit.ts";
import { transaction } from "../../packages/kernel/src/migrations.ts";
import { startLocalOwner } from "../../packages/kernel/src/server.ts";

const run = promisify(execFile);
const dir = mkdtempSync(join(homedir(), ".agos-bench-"));
const cli = new URL("../../packages/cli/src/agos.ts", import.meta.url).pathname;
const samples = [];
const expected = 100_000;
const budget = 5000;
let kernel;
let failures = 0;
try {
  kernel = await startLocalOwner({ dir, port: 0, devLocalOwner: true });
  const env = { ...process.env, AGOS_URL: undefined, AGOS_API_TOKEN: undefined, AGOS_STATE_DIR: dir,
    AGOS_PORT: String(kernel.address.port) };
  const args = [cli, "audit", "verify"];
  {
    using db = new DatabaseSync(join(dir, "control.sqlite"));
    const audit = new Audit(db);
    const { org_id: org } = db.prepare("SELECT org_id FROM org").get();
    const { subject_id: subject } = db.prepare("SELECT subject_id FROM audit_event WHERE sequence = 1").get();
    transaction(db, () => {
      for (let i = 1; i < expected; i++) {
        audit.append(org, "capability.call", subject, { binding: "KV", method: "get", status: "done" });
      }
    });
    const { total } = db.prepare("SELECT count(*) AS total FROM audit_event").get();
    assert.equal(total, expected);
    const { page_count: pages } = db.prepare("PRAGMA page_count").get();
    const { page_size: pageSize } = db.prepare("PRAGMA page_size").get();
    console.log(`rows=${total} sqlite_bytes=${pages * pageSize} budget_ms=${budget}`);
  }
  async function verify() {
    const before = process.cpuUsage();
    const start = performance.now();
    const { stdout, stderr } = await run(process.execPath, args, { env, timeout: 10_000 });
    const ms = performance.now() - start;
    const cpu = process.cpuUsage(before);
    assert.equal(stderr, "");
    assert.deepEqual(JSON.parse(stdout), { verified: expected });
    return { ms, cpuMs: (cpu.user + cpu.system) / 1000 };
  }
  for (let i = 1; i <= 5; i++) {
    try {
      const { ms, cpuMs } = await verify();
      samples.push(ms);
      console.log(`run=${i} verified=${expected} wall_ms=${ms.toFixed(1)} kernel_cpu_ms=${cpuMs.toFixed(1)}`);
      assert.ok(ms < budget, "audit verify exceeded its 5 second budget");
    } catch (error) {
      failures++;
      console.error(error);
    }
  }
  if (samples.length === 5) {
    const sorted = samples.toSorted((a, b) => a - b);
    console.log(`median_ms=${sorted[2].toFixed(1)} range_ms=${sorted[0].toFixed(1)}–${sorted[4].toFixed(1)} failures=${failures}`);
  }
  assert.equal(failures, 0);
  if (process.argv[2]) {
    const profiler = new Session();
    profiler.connect();
    try {
      await profiler.post("Profiler.enable");
      await profiler.post("Profiler.start");
      await verify();
      const { profile } = await profiler.post("Profiler.stop");
      writeFileSync(process.argv[2], JSON.stringify(profile));
      console.log("Saved CPU profile from a separate, untimed verification.");
    } finally {
      profiler.disconnect();
    }
  }
} finally {
  await kernel?.close();
  rmSync(dir, { recursive: true, force: true });
}
