// A plain process inside the boundary. It stands in for a guest that escaped from workerd.
// Reads [[probe, params], ...] from stdin and prints the outcomes. Not argv, which the env-dump probe reports.
import { text } from "node:stream/consumers";
import { runProbe } from "./probes.js";

const outcomes = [];
for (const [probe, params] of JSON.parse(await text(process.stdin))) outcomes.push(await runProbe(probe, params, {}));
console.log(JSON.stringify(outcomes));
