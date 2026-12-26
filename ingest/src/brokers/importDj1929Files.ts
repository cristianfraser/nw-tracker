/**
 * The DJ 1929 broker files import, as `import:dj1929-broker-files` runs it (the command's header
 * says what it prints and when it fails): split from the command so a test can drive it with a
 * staged folder and a send of its own.
 */
import path from "node:path";
import { brokerDj1929FileKind, type BrokerDj1929FileApplyDetails, type BrokerDj1929FilePayload, type IngestResult } from "nw-tracker-contracts";
import { resolveDj1929BrokerFilesDir } from "../email/fintualDj1929.js";
import { describeIngestFailure, ingestClient, ingestWaitingFor } from "../serverApi.js";
import type { StepResult } from "../stepResult.js";
import { dj1929FilePayload, newestDj1929Files } from "./dj1929Files.js";
import { readDj1929Waiting, writeDj1929Waiting, type Dj1929Waiting } from "./dj1929Waiting.js";

export type ImportDj1929Options = {
  apply: boolean;
  /** Only when a file is recorded as waiting (the nightly's form): otherwise nothing is sent. */
  waitingOnly: boolean;
  root?: string;
  send?: (payload: BrokerDj1929FilePayload, name: string, dryRun: boolean) => Promise<IngestResult>;
  print?: (line: string) => void;
};

const sendToServer = (payload: BrokerDj1929FilePayload, name: string, dryRun: boolean) =>
  ingestClient().send(brokerDj1929FileKind, payload, { channel: "file", ref: payload.file.sha256, label: name }, { dryRun });

export async function importDj1929Files(o: ImportDj1929Options): Promise<{ exitCode: 0 | 1; result: StepResult }> {
  const root = o.root ?? resolveDj1929BrokerFilesDir();
  const send = o.send ?? sendToServer;
  const out = o.print ?? ((line: string) => console.log(line));
  const apply = o.apply;
  if (o.waitingOnly && readDj1929Waiting(root).length === 0) {
    const reason = "no DJ 1929 broker file is waiting";
    out(`DJ 1929 broker files: ${reason}.`);
    return { exitCode: 0, result: { nothing_to_do: reason } };
  }
  const staged = newestDj1929Files(root);
  if (staged.length === 0) {
    out("No DJ 1929 broker files staged. Run: npm run fetch:fintual-dj1929 -w nw-tracker-ingest");
    if (apply) writeDj1929Waiting([], root);
    return { exitCode: 0, result: { nothing_to_do: "no DJ 1929 broker files staged" } };
  }
  const waiting: Dj1929Waiting = [];
  let differing = 0;
  let comparisonsDiffering = 0;
  let payersDiffering = 0;
  let missing = 0;
  for (const s of staged) {
    const name = path.basename(s.file);
    let d: BrokerDj1929FileApplyDetails;
    let payload: BrokerDj1929FilePayload | undefined;
    try {
      payload = dj1929FilePayload(s);
      const result = await send(payload, name, !apply);
      d = result.details as BrokerDj1929FileApplyDetails;
      // A duplicate answers with the first send's details: its comparison is that day's, not today's.
      if (result.status === "duplicate") d = { ...d, comparison: undefined };
    } catch (err) {
      const waitingFor = ingestWaitingFor(err);
      if (waitingFor != null && payload) {
        // Not a failure: the file is as good as it will be, and stays where it is for the next run.
        out(`WAITING ${name} — waiting for: ${waitingFor}. The file stays staged and is sent again by the nightly run.`);
        waiting.push({ sha256: payload.file.sha256, name, waiting_for: waitingFor });
        continue;
      }
      out(`FAILED ${name} — ${describeIngestFailure(err)}`);
      return { exitCode: 1, result: { problems: [`${name}: ${describeIngestFailure(err)}`] } };
    }
    out(`\n${s.broker} AT${s.taxYear} ${name}: ${d.outcome}, ${d.rows} row(s)${d.comparison ? `, against the app's DJ 1929: ${d.comparison}` : ""}`);
    if (d.comparison === "differs") comparisonsDiffering += 1;
    for (const i of d.issuers) {
      const where = `${i.domicile}, ${i.city}`;
      const line =
        i.outcome === "differs"
          ? `differs — on file «${i.on_file?.domicile ?? ""}, ${i.on_file?.city ?? ""}», file prints «${where}»`
          : i.outcome === "unmatched"
            ? `unmatched — no registry instrument carries this CUSIP (${where})`
            : `${i.outcome} (${where})`;
      out(`  ${i.tax_id}  ${i.name}${i.ticker ? ` [${i.ticker}]` : ""}: ${line}`);
      if (i.outcome === "differs") differing += 1;
      if (i.outcome === "missing") missing += 1;
    }
    for (const p of d.interest_payers ?? []) {
      const who = `${p.name}${p.tax_id ? ` (${p.tax_id})` : ""}, ${p.country}`;
      const line =
        p.outcome === "differs"
          ? `differs — on file «${p.on_file?.name ?? ""}${p.on_file?.tax_id ? ` (${p.on_file.tax_id})` : ""}, ${p.on_file?.country ?? ""}», file prints «${who}»`
          : `${p.outcome} (${who})`;
      out(`  interest payer: ${line}`);
      if (p.outcome === "differs") payersDiffering += 1;
      if (p.outcome === "missing") missing += 1;
    }
  }
  // Recorded on a writing run only: a report changes no state.
  if (apply) writeDj1929Waiting(waiting, root);
  out(apply ? "\nWritten." : "\nReport only — nothing written. Re-run with --apply.");
  if (comparisonsDiffering > 0) {
    out(`\n${comparisonsDiffering} file(s) differ from the app's DJ 1929 — see the tax return page's DJ 1929 section.`);
  }
  if (differing > 0) {
    out(`\n${differing} issuer address(es) differ from the broker's file — reconcile by hand (instrument:set-issuer).`);
  }
  if (missing > 0) {
    // Never written by the import: the triage offers them as fixes to approve on the Activity page.
    out(`\n${missing} fact(s) the file prints are not on file — left for you to approve (Activity page, or instrument:set-issuer / dj1929:set-interest-payer).`);
  }
  if (payersDiffering > 0) {
    // A note, not a failure: a broker may print its sweep instrument («SWEEP/cash») where the payer set by hand names the entity.
    out(`\n${payersDiffering} interest payer(s) on file differ from what the broker's file prints — kept; change it with dj1929:set-interest-payer if the file is right.`);
  }
  if (differing > 0 || comparisonsDiffering > 0) {
    return { exitCode: 1, result: { problems: [`${differing} issuer address(es) and ${comparisonsDiffering} file(s) differ from the broker's DJ 1929 file`] } };
  }
  if (waiting.length === staged.length) return { exitCode: 0, result: { nothing_to_do: `waiting for: ${[...new Set(waiting.map((w) => w.waiting_for))].join("; ")}` } };
  return { exitCode: 0, result: {} };
}
