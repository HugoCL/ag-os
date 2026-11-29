import { createContainerDriver } from "../../driver-container/src/driver.ts";
import { createIsolateDriver } from "../../driver-isolate/src/driver.ts";
import { localOwnerConfig } from "../../protocol/src/index.ts";
import { runIsolateSuite } from "./isolate-suite.ts";
import { runSqliteSuite } from "./sqlite-suite.ts";
import { runSuite } from "./suite.ts";

/**
 * Conformance rows that an isolate cannot probe from inside workerd because workerd exposes no
 * raw filesystem, /proc, node:dns, child_process, or raw stdout/stderr pipes. Each row is
 * documented with its reason and deployment consequence in docs/architecture.md.
 */
const ISOLATE_DOCUMENTED_UNPROVEN = new Set([
  "fs write-read-only /escape.txt",
  "fs write-read-only /app/escape.txt",
  "proc not-root",
  "proc no-capabilities",
  "proc no-new-privileges",
  "proc seccomp-filter",
  "hostile-output stops-only-that-process",
  "hostile frame-too-large",
  "hostile frame-not-json",
  "hostile frame-unknown-shape",
  "hostile stdout-no-newline",
  "hostile stderr-cap",
  "hostile pids-limit",
]);

const target = process.argv[2];
if (target !== "container" && target !== "isolate") {
  console.error("Uso: node packages/conformance/src/run.ts <container|isolate>");
  process.exit(2);
}

const runtime = localOwnerConfig().containerRuntime;
const internal = process.argv.indexOf("--internal-network");
const controlNetwork = internal < 0 ? undefined : process.argv[internal + 1];
if (internal >= 0 && !controlNetwork) throw new Error("Falta el nombre de la red interna.");
const controls = controlNetwork === undefined ? {} : { controlNetwork };
const makeDriver =
  target === "isolate"
    ? (options: { sandbox: boolean; workDir: string }) => createIsolateDriver({ runtime, ...options, ...controls })
    : (options: { sandbox: boolean; workDir: string }) => createContainerDriver({ runtime, ...options, ...controls });

const rows = [
  ...(process.argv.includes("--sqlite-only")
    ? []
    : await runSuite(makeDriver, target, controlNetwork && "milestone.test")),
  ...(await runSqliteSuite(makeDriver, target)),
  ...(target === "isolate" && !process.argv.includes("--sqlite-only") ? await runIsolateSuite(runtime) : []),
];

const counts = { PASS: 0, FAIL: 0, UNPROVEN: 0 };
const unexpectedUnproven: string[] = [];
for (const row of rows) {
  counts[row.verdict] += 1;
  if (row.verdict === "UNPROVEN" && (target !== "isolate" || !ISOLATE_DOCUMENTED_UNPROVEN.has(row.id))) {
    unexpectedUnproven.push(row.id);
  }
  console.log(`${row.verdict.padEnd(8)} ${row.id.padEnd(44)} ${row.detail}`);
}
console.log(`\n${target} (${runtime}): ${counts.PASS} pass, ${counts.FAIL} fail, ${counts.UNPROVEN} unproven`);
if (unexpectedUnproven.length > 0) {
  console.error(`UNPROVEN sin documentar: ${unexpectedUnproven.join(", ")}`);
}
process.exitCode = counts.FAIL > 0 || unexpectedUnproven.length > 0 ? 1 : 0;
