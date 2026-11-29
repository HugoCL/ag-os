import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const image = process.argv[2];
if (!image) {
  console.error("usage: node harness/limiter-probe.mjs <guest image>");
  process.exit(2);
}

const RUNS = 10;
const flags = [
  "run", "--rm", "--network", "none", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
  "--user", "65534:65534", "--pids-limit", "64", "--memory", "256m", "--cpus", "1",
];
const variants = {
  "container that runs /bin/true": [...flags, "--entrypoint", "/bin/true", image],
  "container that boots node and exits": [...flags, "--entrypoint", "node", image, "-e", "0"],
};

const samples = Object.fromEntries(Object.keys(variants).map((name) => [name, []]));
for (let run = 0; run < RUNS; run++) {
  for (const [name, args] of Object.entries(variants)) {
    const start = performance.now();
    execFileSync("docker", args, { stdio: "ignore" });
    samples[name].push(performance.now() - start);
  }
}

const summary = {};
for (const [name, values] of Object.entries(samples)) {
  const sorted = [...values].sort((x, y) => x - y);
  summary[name] = { n: sorted.length, medianMs: sorted[Math.floor(sorted.length / 2)], minMs: sorted[0], maxMs: sorted.at(-1) };
  console.log(`${name}: median ${summary[name].medianMs.toFixed(1)} ms, range ${sorted[0].toFixed(1)} to ${sorted.at(-1).toFixed(1)}, n ${sorted.length}`);
}

mkdirSync(path.join(root, "results"), { recursive: true });
writeFileSync(
  path.join(root, "results", "limiter-probe.json"),
  JSON.stringify(
    {
      when: new Date().toISOString(),
      image,
      loadAverage: os.loadavg(),
      measures: "wall time of one docker run through the CLI, from create to removal, alternating variants",
      summary,
      samples,
    },
    null,
    2,
  ),
);
