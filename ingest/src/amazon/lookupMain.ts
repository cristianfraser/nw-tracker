/**
 * The tracking number and carrier of Amazon shipments, from Amazon's own track page
 * (docs/deliveries-plan.md D4 step 3): the shipped mail prints neither.
 *
 *   npm run fetch:amazon-tracking -w nw-tracker-ingest                 # sign in, read each listed shipment's page, send
 *   … -- --dry-run                                                     # the same, sending nothing and marking nothing
 *   … -- --from-file=<saved track page .html>                          # no browser: a page saved by hand
 *
 * The server lists the in-transit Amazon shipments that have no number yet (`shipments_to_look_up`,
 * each at most every two hours), so with none the run opens no browser and reads no Keychain. A page
 * with a number answers the shipment (`purchase.shipments`: number and the carrier as printed) and
 * the shipment leaves the list: its carrier is read from then on. Amazon is asked for nothing else.
 */
import fs from "node:fs";
import { purchaseShipmentsKind } from "nw-tracker-contracts";
import { chileDayOf } from "nw-tracker-contracts/formats/dates";
import { log } from "../log.js";
import { describeIngestFailure, ingestClient } from "../serverApi.js";
import { reportStepResult } from "../stepResult.js";
import { noteStepFailure } from "../stepFailure.js";
import { fetchAmazonTrackPages } from "./fetchPage.js";
import { chileWallClock, lookupAnswer, type ListedLookup } from "./lookup.js";
import { readAmazonTrackPage } from "./trackPage.js";

const FORCED_EXIT_GRACE_MS = 10_000;
process.on("SIGTERM", () => process.exit(143));

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes("--dry-run");
  const fromFile = argv.find((a) => a.startsWith("--from-file="))?.slice("--from-file=".length) ?? null;
  if (fromFile === "") throw new Error("--from-file= needs a file");
  const client = ingestClient();
  // A page saved by hand must not use up a shipment's two hours: it only lists.
  const { shipments } = await client.shipmentsToLookUp({ dry_run: dryRun || fromFile != null });
  log(`${shipments.length} shipment(s) to look up`);
  if (shipments.length === 0) return 0;
  const now = new Date();
  const today = chileDayOf(now);
  const htmlByOrder = fromFile != null ? savedPage(fromFile, shipments) : await fetchAmazonTrackPages([...new Set(shipments.map((s) => s.order_ref))], { background: argv.includes("--background") });
  const problems: string[] = [];
  const notices: string[] = [];
  let sent = 0;
  for (const listed of shipments) {
    const html = htmlByOrder.get(listed.order_ref);
    if (html == null) continue;
    try {
      const page = readAmazonTrackPage(html, today);
      if (page.arriving == null && page.promise_text != null) notices.push(`Amazon's promise «${page.promise_text}» did not read as a day (shipment ${listed.shipment_id})`);
      const answer = lookupAnswer(listed, page, chileWallClock(now));
      if (answer == null) {
        log(`  shipment ${listed.shipment_id}: no tracking number on Amazon's page yet (${page.status})`);
        continue;
      }
      log(`  shipment ${listed.shipment_id}: ${page.carrier_printed}, number ${page.tracking_ref}`);
      if (dryRun) continue;
      const result = await client.send(purchaseShipmentsKind, answer, { channel: "api", ref: `amazon-page|${listed.shipment_id}|${now.toISOString()}`, label: "Amazon track page" });
      if (result.status === "conflict") problems.push(`CONFLICT: shipment ${listed.shipment_id}: ${result.message ?? ""}`);
      else sent++;
    } catch (err) {
      problems.push(`shipment ${listed.shipment_id}: ${err instanceof Error ? err.message : describeIngestFailure(err)}`);
    }
  }
  for (const n of notices) log(n);
  for (const p of problems) log(p);
  reportStepResult({ inserted: sent, ...(problems.length > 0 ? { problems: problems.slice(0, 20) } : {}), ...(notices.length > 0 ? { notices: notices.slice(0, 20) } : {}) });
  return problems.length > 0 ? 1 : 0;
}

/** A page saved by hand answers the listed shipment of the order it is for. */
function savedPage(file: string, listed: readonly ListedLookup[]): Map<string, string> {
  const html = fs.readFileSync(file, "utf8");
  const order = readAmazonTrackPage(html, "2000-01-01").order_ref;
  if (!listed.some((s) => s.order_ref === order)) throw new Error(`no shipment of the saved page's order is waiting for a number (the server lists ${listed.length} other(s))`);
  return new Map([[order, html]]);
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    console.error(`FAILED: ${err instanceof Error ? err.message : String(err)}`);
    noteStepFailure(err);
    process.exitCode = 1;
  })
  .finally(() => {
    const timer = setTimeout(() => {
      log(`process still alive ${FORCED_EXIT_GRACE_MS / 1000} s after the run — forcing exit`);
      process.exit(process.exitCode ?? 1);
    }, FORCED_EXIT_GRACE_MS);
    timer.unref();
  });
