import { createContainerDriver } from "../../driver-container/src/driver.ts";
import { localOwnerConfig } from "../../protocol/src/index.ts";
import { runSuite } from "./suite.ts";

if (process.argv[2] !== "container") {
  console.error("Uso: node packages/conformance/src/run.ts container");
  process.exit(2);
}
const runtime = localOwnerConfig().containerRuntime;
const rows = await runSuite(({ sandbox, workDir }) => createContainerDriver({ runtime, workDir, sandbox }));
const counts = { PASS: 0, FAIL: 0, UNPROVEN: 0 };
for (const row of rows) {
  counts[row.verdict] += 1;
  console.log(`${row.verdict.padEnd(8)} ${row.id.padEnd(44)} ${row.detail}`);
}
console.log(`\ncontainer (${runtime}): ${counts.PASS} pass, ${counts.FAIL} fail, ${counts.UNPROVEN} unproven`);
process.exitCode = counts.FAIL + counts.UNPROVEN > 0 ? 1 : 0;
