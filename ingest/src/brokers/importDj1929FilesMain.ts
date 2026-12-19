/**
 * Send each broker's DJ 1929 importer file to the server as `broker.dj1929_file`
 * (docs/dj1929-plan.md phase 4): per broker and año tributario the newest file under
 * `cfraser/dj1929-broker-files/` (staged by `npm run fetch:fintual-dj1929`).
 *
 *   npm run import:dj1929-broker-files              # report only
 *   npm run import:dj1929-broker-files -- --apply   # write
 *
 * The server stores the file's rows as the broker's reading and fills an issuer address the
 * registry lacks; it writes no movement. A resend of the same file is `unchanged`.
 *
 * Exit status: non-zero when a file does not parse, the server refuses a file or is not reachable,
 * or an issuer's address on file differs from the one the broker prints (a finding: reconcile by
 * hand, nothing is overwritten).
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
    }
  }
  console.log(apply ? "\nWritten." : "\nReport only — nothing written. Re-run with --apply.");
  if (comparisonsDiffering > 0) {
    console.log(`\n${comparisonsDiffering} file(s) differ from the app's DJ 1929 — see the tax return page's DJ 1929 section.`);
  }
  if (differing > 0) {
    console.log(`\n${differing} issuer address(es) differ from the broker's file — reconcile by hand (instrument:set-issuer).`);
  }
  if (differing > 0 || comparisonsDiffering > 0) return 1;
  return 0;
}

process.exitCode = await main();
