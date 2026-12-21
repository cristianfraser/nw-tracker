// Synthetic activity for the Activity mockups: one Saturday afternoon, 2026-12-19 14:22 Chile.
// Shapes follow the contracts (JobView, IngestRunSummary, the ingest catalog), cut to what a mockup draws.
// Nothing here is real data.

const NOW = "2026-12-19 14:22";

// The daily poll's units by phase (IngestRunPipelinePane's columns). status: ok | failed | skipped | running | pending
const DAILY_GRAPH = [
  { phase: "Start", units: [
    ["Santander session", "ok", "1m 9s", 1], ["Mail fetchers", "ok", "16s", 3], ["Lider BCI session", "ok", "34s", 1],
    ["Shipments", "skipped"], ["Broker mail", "ok", "6s", 1], ["AFP UNO", "ok", "25s", 1] ] },
  { phase: "Feeds", units: [
    ["Inbox pipeline", "ok", "25s", 1], ["Santander imports", "ok", "4s", 2], ["Lider BCI import", "ok", "3s", 1], ["Card checks", "ok", "8s", 3] ] },
  { phase: "Settle", units: [
    ["Transfers", "ok", "6s", 1], ["Payment receipts", "ok", "11s", 1], ["Utility bills", "ok", "5s", 1], ["MetLife", "skipped"], ["Apple", "skipped"] ] },
  { phase: "Brokers", units: [
    ["Broker imports", "ok", "2s", 1], ["Racional", "skipped"], ["AFC", "skipped"], ["Payslips", "skipped"] ] },
  { phase: "Close", units: [
    ["Holiday calendars", "skipped"], ["Database backup mail", "skipped"], ["Statement JSON", "ok", "4s", 1], ["Ledger integrity", "skipped"], ["cfraser backup", "skipped"] ] },
];

// The hourly poll in flight right now: half done.
const HOURLY_RUNNING_GRAPH = [
  { phase: "Start", units: [["Mail fetchers", "ok", "14s", 3], ["Santander balance poll", "ok", "41s", 1], ["Lider BCI session", "running", "0:22", 1], ["Shipments", "skipped"], ["Santander promotions", "skipped"]] },
  { phase: "Feeds", units: [["Lider BCI import", "pending"], ["Imports", "pending"]] },
  { phase: "Settle", units: [["Transfers", "pending"], ["Utility bills", "skipped"], ["MetLife receipts", "skipped"], ["MetLife portal", "skipped"], ["Fintual wallet", "skipped"], ["Racional", "skipped"]] },
];

// A unit run that failed (one unit, run by hand).
const AFC_UNIT_GRAPH = [{ phase: "Brokers", units: [["AFC", "failed", "60s · timed out", 1]] }];

// The test gate's steps (scripts/gate.sh), as `jobs.progress` reports them.
const GATE_STEPS = [
  ["Typecheck (4 workspaces)", "ok", "48s"], ["check:conventions", "ok", "9s"], ["ESLint", "ok", "31s"], ["knip", "ok", "22s"],
  ["SQL row shapes", "ok", "6s"], ["Contracts vitest", "ok", "11s"], ["Ingest vitest", "ok", "1m 02s"], ["Client vitest", "running", "0:41"],
  ["Server vitest", "pending"], ["Python parser tests", "pending"],
];

// The queue (JobQueueResponse cut): every job newest first, whatever its state.
// kind: ingest.nightly | ingest.hourly | ingest.unit | deploy | deploy.gate | condition.triage
const JOBS = [
  { id: 1135, kind: "condition.triage", label: "Triage", status: "queued", wait: "not before 2026-12-20 07:40", created: "14:05", reason: "daily pick" },
  { id: 1134, kind: "deploy", label: "Deploy", detail: "3f9a2c1", status: "queued", wait: "waits for Tests #1131", created: "14:18", reason: "main moved" },
  { id: 1133, kind: "ingest.hourly", label: "Hourly poll", status: "running", started: "14:21", progress: "Lider BCI session", done: 2, total: 6, graph: "HOURLY_RUNNING_GRAPH", reason: ":20 slot, on time" },
  { id: 1131, kind: "deploy.gate", label: "Tests", detail: "3f9a2c1", status: "running", started: "14:18", progress: "Client vitest", done: 7, total: 10, steps: "GATE_STEPS", reason: "main moved to 3f9a2c1" },
  { id: 1130, kind: "ingest.hourly", label: "Hourly poll", status: "done", started: "13:20", finished: "13:21", took: "52s", outcome: "ok", reason: ":20 slot, on time" },
  { id: 1129, kind: "ingest.unit", label: "AFC", status: "failed", started: "12:50", finished: "12:51", took: "1m 01s", outcome: "1 step failed", graph: "AFC_UNIT_GRAPH", reason: "run by hand", messages: 1 },
  { id: 1128, kind: "deploy", label: "Deploy", detail: "a81e04d", status: "done", started: "11:03", finished: "11:05", took: "1m 48s", outcome: "live", reason: "main moved" },
  { id: 1127, kind: "deploy.gate", label: "Tests", detail: "a81e04d", status: "done", started: "10:52", finished: "11:02", took: "9m 40s", outcome: "passed", steps: "GATE_STEPS_PASSED", reason: "main moved to a81e04d" },
  { id: 1126, kind: "ingest.hourly", label: "Hourly poll", status: "done", started: "12:20", finished: "12:21", took: "49s", outcome: "ok", reason: ":20 slot, on time" },
  { id: 1125, kind: "condition.triage", label: "Triage", status: "done", started: "07:40", finished: "07:43", took: "3m 02s", outcome: "2 findings", reason: "daily pick", messages: 2 },
  { id: 1123, kind: "ingest.nightly", label: "Daily poll", status: "done", started: "Fri 22:00", finished: "Fri 22:03", took: "3m 41s", outcome: "ok · 9 skipped", graph: "DAILY_GRAPH", reason: "22:00 slot, on time" },
];

// Open conditions (GET /api/messages/attention → open), newest first.
const CONDITIONS = [
  { key: "ingest-unit:daily:afc", title: "Daily poll unit failed: AFC", since: "12:51", job: 1129, unread: true },
  { key: "ingest-notice:lider-short:4242-clp", title: "Ingest notice: short card listing", since: "Fri 09:31", unread: false },
];

// Each poll's next slot (IngestRunsStatusResponse.kinds[].next_slot_at).
const NEXT = { hourly: "15:20", daily: "22:00" };

// --- Renderers shared by every mockup -----------------------------------------------------------

const STATUS_ICON = { ok: "✓", failed: "×", skipped: "»", running: "", pending: "" };

/** The run graph: phases as columns, units as cards. */
function runGraphHtml(graph) {
  return `<div class="rg"><div class="rg-cols">${graph.map((col) => `
    <div class="rg-col"><h4><span>${col.phase}</span><span>${col.units.length}</span></h4>
      ${col.units.map(([name, st, took, sub]) => `
        <div class="rg-unit ${st}"><div class="n"><span class="ico ${st}">${STATUS_ICON[st]}</span>${name}</div>
          <div class="m"><span>${st === "skipped" ? "skipped" : st === "pending" ? "waiting" : "▬".repeat(sub || 1)}</span><span>${took || ""}</span></div></div>`).join("")}
    </div>`).join("")}</div></div>`;
}

/** The test gate as a vertical step list. */
function gateStepsHtml(steps) {
  return `<ul class="steps">${steps.map(([name, st, took]) => `
    <li><span class="ico ${st}">${STATUS_ICON[st]}</span><span class="${st === "pending" ? "muted" : ""}">${name}</span><span class="t">${took || ""}</span></li>`).join("")}</ul>`;
}

const GATE_STEPS_PASSED = GATE_STEPS.map(([n]) => [n, "ok", "—"]);
const GRAPHS = { DAILY_GRAPH, HOURLY_RUNNING_GRAPH, AFC_UNIT_GRAPH };
const STEP_LISTS = { GATE_STEPS, GATE_STEPS_PASSED };

/** A job's detail body: its graph (an ingest job) or its steps (the gate), else its fields. */
function jobDetailHtml(job) {
  if (job.graph) return runGraphHtml(GRAPHS[job.graph]);
  if (job.steps) return gateStepsHtml(STEP_LISTS[job.steps]);
  return `<p class="muted" style="font-size:.8rem">No steps: ${job.label.toLowerCase()} is one action.</p>`;
}

/** The status word's tone for a job. */
function jobTone(job) {
  return job.status === "running" ? "run" : job.status === "queued" ? "wait" : job.status === "failed" ? "fail" : "ok";
}
