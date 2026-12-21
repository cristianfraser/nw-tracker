// Shared renderers for the Activity page mockups (needs data.js first).
const TABS = `<div class="tabs"><span class="on">Activity</span><span>Accounts</span><span>Documents</span><span>Historical mirrors</span><span>Usage</span><span>Settings</span></div>`;
const GRAPH_UNITS = DAILY_GRAPH.flatMap((c) => c.units.map((u) => ({ name: u[0], st: u[1], took: u[2] })));
const MESSAGES = {
  1129: [["12:51", "Daily poll unit failed: AFC", "Step «AFC» timed out after 60 s (failure class: transient). Next try: tonight's run."]],
  1125: [["07:43", "Triage: 2 findings", "Broker balance difference (proof ok, fix ready) · Lider short listing (by hand)."], ["07:41", "Triage started", "5 conditions picked."]],
  1123: [["Fri 22:03", "Daily poll ran", "19 steps, none failed · 9 skipped (not due)."]],
};
const jobById = (id) => JOBS.find((j) => j.id === id);
const isNow = (j) => j.status === "running";
const isQueued = (j) => j.status === "queued";
const isDone = (j) => j.status === "done" || j.status === "failed";

function rowIcon(j) {
  if (isNow(j)) return `<span class="spin"></span>`;
  if (isQueued(j)) return `<span class="qi">◷</span>`;
  return j.status === "failed" ? `<span class="rf">×</span>` : `<span class="rs">✓</span>`;
}
/** One row of the unified list. */
function jobRow(j, sel, compact) {
  const t = j.started || j.created;
  const pct = j.total ? Math.round((j.done / j.total) * 100) : 0;
  let mid;
  if (isNow(j)) mid = `<span class="st run">running · ${j.progress}</span><span class="sub">${j.done}/${j.total} steps</span><div class="bar"><i style="width:${pct}%"></i></div>`;
  else if (isQueued(j)) mid = `<span class="st wait">queued</span><span class="sub">${j.wait}</span>`;
  else mid = `<span class="st ${jobTone(j)}">${j.outcome}</span><span class="sub">${j.reason}</span>`;
  const tail = isNow(j) ? `since ${j.started}` : isQueued(j) ? "" : j.took;
  return `<div class="arow${sel === j.id ? " sel" : ""}${compact ? " compact" : ""}" data-job="${j.id}">${rowIcon(j)}<span class="when">${t}</span>
    <span class="lab"><span class="kind">${j.label}</span>${j.detail ? `<span class="dt">${j.detail}</span>` : ""}<span class="id">#${j.id}</span></span>
    <span class="mid">${mid}</span>${compact ? "" : `<span class="tail">${tail}</span>`}</div>`;
}
function conditionRows() {
  return CONDITIONS.map((c) => `<div class="cond" data-job="${c.job || ""}"><span class="when">${c.since}</span><span><b>${c.title}</b> <span class="muted" style="font-size:.74rem">${c.key}</span></span>
    <span class="tag ${c.job ? "" : "n"}">${c.job ? "Failure" : "Notice"}</span>${c.job ? `<span class="lk">job #${c.job} ›</span><span></span>` : `<span class="muted" style="font-size:.7rem">no job</span>`}</div>`).join("");
}
const nowJobs = () => JOBS.filter((j) => isNow(j) || isQueued(j)).sort((a, b) => (isNow(b) - isNow(a)));
const todayDone = () => JOBS.filter((j) => isDone(j) && !String(j.started).startsWith("Fri"));
const fridayDone = () => JOBS.filter((j) => isDone(j) && String(j.started).startsWith("Fri"));
function unifiedList(sel, compact) {
  return `<div class="sec2">Now <small>${nowJobs().filter(isNow).length} running · ${nowJobs().filter(isQueued).length} queued</small></div>
    ${nowJobs().map((j) => jobRow(j, sel, compact)).join("")}
    <div class="sec2">Latest</div><div class="dayh" style="padding-top:0">Today · 2026-12-19</div>${todayDone().map((j) => jobRow(j, sel, compact)).join("")}
    <div class="dayh">Friday · 2026-12-18</div>${fridayDone().map((j) => jobRow(j, sel, compact)).join("")}
    <div class="arow" style="grid-template-columns:1fr;color:var(--muted);font-size:.74rem"><span>Show more…</span></div>`;
}
/** A pseudo job for a catalog unit (its last run's graph is the poll's). */
function unitJob(name, st, took, runId) {
  return { id: runId, kind: "ingest.unit", label: name, status: st === "failed" ? "failed" : "done", started: "Fri 22:00", finished: "Fri 22:03", took: took || "—", outcome: st === "skipped" ? "skipped (not due)" : st, graph: "DAILY_GRAPH", reason: "last run of this unit, in daily poll #" + runId, unitName: name };
}
/** A job's detail: header, graph or steps, messages. `focus` highlights a unit in its graph. */
function detailHtml(j) {
  const when = isQueued(j) ? `created ${j.created}` : `started ${j.started}${j.finished ? " · finished " + j.finished : ""}`;
  const stText = isNow(j) ? "running" : isQueued(j) ? "queued" : j.outcome;
  const msgs = (MESSAGES[j.id] || []).map(([w, t, b]) => `<div class="dmsg"><span class="when">${w}</span><b>${t}</b><div class="muted">${b}</div></div>`).join("") || `<div class="dmsg muted">No messages from this job.</div>`;
  const body = isQueued(j) ? `<p style="font-size:.8rem;margin:0">Not started: <span class="st wait">${j.wait}</span>. It starts when nothing it conflicts with is running.</p>${j.kind === "deploy" ? `<p class="muted" style="font-size:.76rem">A deploy waits for the tests of the same commit to pass.</p>` : ""}` : jobDetailHtml(j);
  const head = j.steps ? `Steps` : j.graph ? `Run graph` : `Details`;
  const prog = isNow(j) ? `<div class="bar" style="margin:.3rem 0 0"><i style="width:${Math.round((j.done / j.total) * 100)}%"></i></div>` : "";
  return `<div class="dh"><div class="t1"><span class="kind">${j.label}</span>${j.detail ? `<span class="mono muted" style="font-size:.8rem">${j.detail}</span>` : ""}<span class="id">${j.kind} · #${j.id}</span><span class="st ${jobTone(j)}" style="margin-left:auto">${isNow(j) ? '<span class="spin"></span> ' : ""}${stText}</span></div>
    <div class="meta"><span>Reason <b>${j.reason}</b></span><span><b>${when}</b></span>${j.took ? `<span>took <b>${j.took}</b></span>` : ""}${isNow(j) ? `<span>on <b>${j.progress}</b> (${j.done}/${j.total})</span>` : ""}</div>${prog}</div>
    <div class="dsec">${head}</div>${body}
    <div class="dsec">Messages</div>${msgs}
    ${isDone(j) || isNow(j) ? `<div style="margin-top:.8rem;display:flex;gap:.4rem"><button class="btn">${j.kind.startsWith("ingest") ? "Run again" : "Retry"}</button><button class="btn ghost">Copy link</button></div>` : `<div style="margin-top:.8rem"><button class="btn ghost">Cancel job</button></div>`}`;
}
function catalogRows(sel) {
  const rows = [["Santander session", "ok", "1m 9s"], ["Mail fetchers", "ok", "16s"], ["Lider BCI session", "ok", "34s"], ["AFP UNO", "ok", "25s"], ["Card checks", "ok", "8s"], ["Payment receipts", "ok", "11s"], ["Statement JSON", "ok", "4s"], ["AFC", "failed", "60s"], ["Ledger integrity", "skipped", ""]];
  return `<div class="cat h"><span>Unit</span><span>Last run</span><span>Result</span><span></span></div>` + rows.map(([n, s, t]) => `<div class="cat${sel === n ? " sel" : ""}" data-unit="${n}" data-st="${s}" data-took="${t}"><span><b>${n}</b></span><span class="when">${n === "AFC" ? "12:50 · by hand" : "Fri 22:00"}</span><span class="st ${s === "ok" ? "ok" : s === "failed" ? "fail" : "idle"}">${s}</span><span style="text-align:right"><button class="btn ghost">Run</button></span></div>`).join("");
}
function resolveTarget(el) {
  const row = el.closest("[data-job],[data-unit]"); if (!row) return null;
  if (row.dataset.unit) { const n = row.dataset.unit; return n === "AFC" ? jobById(1129) : unitJob(n, row.dataset.st, row.dataset.took, 1123); }
  return row.dataset.job ? jobById(+row.dataset.job) : null;
}
/** Wire clicks inside `root`; `show(job)` renders the detail. */
function wire(root, show) { root.addEventListener("click", (e) => { if (e.target.closest(".btn")) return; const j = resolveTarget(e.target); if (j) show(j, e.target.closest("[data-job],[data-unit]")); }); }
function unitNote(j) { return j.unitName ? `<p class="dock-note">Showing the whole daily poll's last run; «${j.unitName}» is where this unit ran.</p>` : ""; }
