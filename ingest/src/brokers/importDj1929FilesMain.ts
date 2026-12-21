/**
 * Send each broker's DJ 1929 importer file to the server as `broker.dj1929_file`
 * (docs/dj1929-plan.md phase 4): per broker and año tributario the newest file under
 * `cfraser/dj1929-broker-files/` (staged by `npm run fetch:fintual-dj1929`).
 *
 *   npm run import:dj1929-broker-files              # report only
 *   npm run import:dj1929-broker-files -- --apply   # write
 *
 * The server stores the file's rows as the broker's reading and compares the issuer addresses and
 * the interest payer it prints with the ones on file. It writes neither, nor any movement: what is
 * missing is reported, for you to approve. A resend of the same file is `unchanged`.
 *
 * Exit status: non-zero when a file does not parse, the server refuses a file or is not reachable,
 * an issuer's address on file differs from the one the broker prints (a finding: reconcile by hand,
 * nothing is overwritten), or a file differs from the app's DJ 1929. An interest payer on file that
 * differs from the file's is printed, not counted: a broker may print its sweep instrument there.
 */
import path from "node:path";
import { brokerDj1929FileKind, type BrokerDj1929FileApplyDetails } from "nw-tracker-contracts";
import { describeIngestFailure, ingestClient } from "../serverApi.js";
import { dj1929FilePayload, newestDj1929Files } from "./dj1929Files.js";

const apply = process.argv.includes("--apply");

async function main(): Promise<number> {
  const staged = newestDj1929Files();
  if (staged.length === 0) {
    console.log("No DJ 1929 broker files staged. Run: npm run fetch:fintual-dj1929");
    return 0;
  }
  let differing = 0;
  let comparisonsDiffering = 0;
  let payersDiffering = 0;
  let missing = 0;
  for (const s of staged) {
    const name = path.basename(s.file);
    let d: BrokerDj1929FileApplyDetails;
    let payload;
    try {
      payload = dj1929FilePayload(s);
      const result = await ingestClient().send(brokerDj1929FileKind, payload, { channel: "file", ref: payload.file.sha256, label: name }, { dryRun: !apply });
      d = result.details as BrokerDj1929FileApplyDetails;
      // A duplicate answers with the first send's details: its comparison is that day's, not today's.
      if (result.status === "duplicate") d = { ...d, comparison: undefined };
    } catch (err) {
      console.error(`FAILED ${name} — ${describeIngestFailure(err)}`);
      return 1;
    }
    console.log(`\n${s.broker} AT${s.taxYear} ${name}: ${d.outcome}, ${d.rows} row(s)${d.comparison ? `, against the app's DJ 1929: ${d.comparison}` : ""}`);
    if (d.comparison === "differs") comparisonsDiffering += 1;
    for (const i of d.issuers) {
      const where = `${i.domicile}, ${i.city}`;
      const line =
        i.outcome === "differs"
          ? `differs — on file «${i.on_file?.domicile ?? ""}, ${i.on_file?.city ?? ""}», file prints «${where}»`
          : i.outcome === "unmatched"
            ? `unmatched — no registry instrument carries this CUSIP (${where})`
            : `${i.outcome} (${where})`;
      console.log(`  ${i.tax_id}  ${i.name}${i.ticker ? ` [${i.ticker}]` : ""}: ${line}`);
      if (i.outcome === "differs") differing += 1;
      if (i.outcome === "missing") missing += 1;
    }
    for (const p of d.interest_payers ?? []) {
      const who = `${p.name}${p.tax_id ? ` (${p.tax_id})` : ""}, ${p.country}`;
      const line =
        p.outcome === "differs"
          ? `differs — on file «${p.on_file?.name ?? ""}${p.on_file?.tax_id ? ` (${p.on_file.tax_id})` : ""}, ${p.on_file?.country ?? ""}», file prints «${who}»`
          : `${p.outcome} (${who})`;
      console.log(`  interest payer: ${line}`);
      if (p.outcome === "differs") payersDiffering += 1;
      if (p.outcome === "missing") missing += 1;
    }
  }
  console.log(apply ? "\nWritten." : "\nReport only — nothing written. Re-run with --apply.");
  if (comparisonsDiffering > 0) {
    console.log(`\n${comparisonsDiffering} file(s) differ from the app's DJ 1929 — see the tax return page's DJ 1929 section.`);
  }
  if (differing > 0) {
    console.log(`\n${differing} issuer address(es) differ from the broker's file — reconcile by hand (instrument:set-issuer).`);
  }
  if (missing > 0) {
    // Never written by the import: the triage offers them as fixes to approve on the Activity page.
    console.log(`\n${missing} fact(s) the file prints are not on file — left for you to approve (Activity page, or instrument:set-issuer / dj1929:set-interest-payer).`);
  }
  if (payersDiffering > 0) {
    // A note, not a failure: a broker may print its sweep instrument («SWEEP/cash») where the payer set by hand names the entity.
    console.log(`\n${payersDiffering} interest payer(s) on file differ from what the broker's file prints — kept; change it with dj1929:set-interest-payer if the file is right.`);
  }
  if (differing > 0 || comparisonsDiffering > 0) return 1;
  return 0;
}

process.exitCode = await main();
