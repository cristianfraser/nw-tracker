#!/usr/bin/env node
// Summarize a Vitest JSON report (`--reporter=json --outputFile.json=<file>`): where the wall time
// of one suite went. scripts/gate.sh prints it into the gate log after each test step when
// NW_GATE_TIMINGS_DIR is set (scripts/deploy-gate.sh sets it on the home server).
//
//   node scripts/vitest-timing-summary.mjs <report.json> [--top=<n>]
//
// Lines start with "   timing:" so they never read as a gate step (`== …`) in the log.
import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--"));
if (!file) throw new Error("usage: vitest-timing-summary.mjs <report.json> [--top=<n>]");
const topArg = args.find((a) => a.startsWith("--top="));
const top = topArg ? Number(topArg.slice("--top=".length)) : 15;
if (!Number.isInteger(top) || top <= 0) throw new Error(`--top must be a positive integer, got ${topArg}`);

// json-ok: Vitest's own report, written moments ago by the step this summarizes.
const report = JSON.parse(readFileSync(file, "utf8"));
if (!Array.isArray(report.testResults) || typeof report.startTime !== "number") {
  throw new Error(`${file} is not a Vitest JSON report`);
}

const repoPrefix = /^.*?\/(server|client|ingest)\//;
const files = report.testResults.map((r) => {
  const tests = r.assertionResults ?? [];
  const slowest = tests.reduce((best, t) => ((t.duration ?? 0) > (best?.duration ?? -1) ? t : best), null);
  return {
    name: r.name.replace(repoPrefix, "$1/"),
    start: (r.startTime - report.startTime) / 1000,
    end: (r.endTime - report.startTime) / 1000,
    tests: tests.length,
    slowest,
  };
});
if (files.length === 0) throw new Error(`${file} lists no test files`);
for (const f of files) f.duration = f.end - f.start;

const firstStart = Math.min(...files.map((f) => f.start));
const lastEnd = Math.max(...files.map((f) => f.end));
const busy = files.reduce((sum, f) => sum + f.duration, 0);

// Sweep the file intervals: how long 0, 1, 2… files ran at once between the first start and the
// last end, and the most that ran together (≈ the fork count actually used).
const events = files.flatMap((f) => [
  { t: f.start, d: 1 },
  { t: f.end, d: -1 },
]);
events.sort((a, b) => a.t - b.t || a.d - b.d);
const timeAtConcurrency = new Map();
let active = 0;
let maxActive = 0;
let prev = firstStart;
for (const e of events) {
  if (e.t > prev) timeAtConcurrency.set(active, (timeAtConcurrency.get(active) ?? 0) + (e.t - prev));
  prev = Math.max(prev, e.t);
  active += e.d;
  maxActive = Math.max(maxActive, active);
}

const s = (n) => `${n.toFixed(1)} s`;
const out = (line) => process.stdout.write(`   timing: ${line}\n`);
const span = lastEnd - firstStart;
out(
  `${files.length} files, wall ${s(lastEnd)} (first file at ${s(firstStart)}), files busy ${s(busy)}, ` +
    `up to ${maxActive} at once; with ${maxActive} forks evenly loaded the files need ${s(busy / maxActive)}`,
);
out(
  `time with only one file running ${s(timeAtConcurrency.get(1) ?? 0)}, with none ${s(timeAtConcurrency.get(0) ?? 0)} ` +
    `(of ${s(span)} from first start to last end)`,
);
out(`slowest files (seconds, started at, slowest test):`);
for (const f of [...files].sort((a, b) => b.duration - a.duration).slice(0, top)) {
  const slow = f.slowest ? `${((f.slowest.duration ?? 0) / 1000).toFixed(1)} s ${f.slowest.title}` : "-";
  out(`  ${f.duration.toFixed(1).padStart(6)}  @${f.start.toFixed(1).padStart(6)}  ${f.name}  [${slow}]`);
}
const lastFiles = [...files].sort((a, b) => b.end - a.end).slice(0, 5);
out(`last to finish: ${lastFiles.map((f) => `${f.name} (${f.end.toFixed(1)})`).join(", ")}`);
