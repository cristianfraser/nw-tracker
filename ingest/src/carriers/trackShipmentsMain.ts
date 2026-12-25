/**
 * Read the carriers of the shipments the server lists (`shipments_to_track`: open, a known carrier,
 * a number, tracking on, at most hourly while in transit or due within two days, else daily) and
 * send what they say as one `shipment.tracking` (docs/deliveries-plan.md §2.3).
 *
 *   npm run track:shipments -w nw-tracker-ingest              # every hourly and nightly run
 *   … -- --dry-run                                            # read and report, send nothing
 *
 * Only the tracking number leaves the app, to that carrier's own endpoint — or, for a number with no
 * carrier of its own while the server has 17TRACK on, to 17TRACK (`track17.ts`, key in Keychain
 * `nw-tracker-17track`); the reader keeps status, estimated arrival and the delivered day. A carrier that fails fails its shipments' reads and the
 * step (each a step problem); the other shipments still update.
 */
import { shipmentTrackingKind, type ShipmentTrackingApplyDetails, type ShipmentTrackingPayload } from "nw-tracker-contracts";
import { log } from "../log.js";
import { describeIngestFailure, ingestClient } from "../serverApi.js";
import { reportStepResult } from "../stepResult.js";
import { CARRIER_READERS } from "./carrier.js";
import { CarrierUnidentifiedError } from "./carrierRead.js";

const dryRun = process.argv.slice(2).includes("--dry-run");

async function main(): Promise<number> {
  const client = ingestClient();
  const { shipments } = await client.shipmentsToTrack({ dry_run: dryRun });
  log(`${shipments.length} shipment(s) to read`);
  if (shipments.length === 0) return 0;
  const payload: ShipmentTrackingPayload = { reads: [], failures: [] };
  const problems: string[] = [];
  const notices: string[] = [];
  for (const s of shipments) {
    try {
      const { notice, ...read } = await CARRIER_READERS[s.carrier](s.tracking_ref, { track17_carrier: s.track17_carrier });
      payload.reads.push({ shipment_id: s.shipment_id, carrier: s.carrier, tracking_ref: s.tracking_ref, ...read });
      if (notice) notices.push(`${notice} (shipment ${s.shipment_id})`);
      // A status code the reader does not map yet: its date still counts, its state is not guessed.
      if (read.status === "unknown") notices.push(`${s.carrier}: status code «${read.status_code}» is not mapped yet (shipment ${s.shipment_id})`);
      log(`  shipment ${s.shipment_id} (${s.carrier}): ${read.status_code}${read.eta ? `, arriving ${read.eta.from}` : ""}${read.delivered_on ? `, delivered ${read.delivered_on}` : ""}`);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      const carrierUnknown = err instanceof CarrierUnidentifiedError;
      payload.failures.push({ shipment_id: s.shipment_id, carrier: s.carrier, error: error.slice(0, 500), ...(carrierUnknown ? { carrier_unknown: true } : {}) });
      // A number 17TRACK cannot place is a question for the person (the server asks it), not a failure.
      (carrierUnknown ? notices : problems).push(`shipment ${s.shipment_id}: ${error}`);
      log(`  shipment ${s.shipment_id} (${s.carrier}) — FAILED: ${error}`);
    }
  }
  if (dryRun) {
    log("dry run: nothing sent");
    return problems.length > 0 ? 1 : 0;
  }
  try {
    const result = await client.send(shipmentTrackingKind, payload, { channel: "api", ref: `track-shipments|${new Date().toISOString()}` });
    if (result.status === "conflict") problems.push(`CONFLICT: ${result.message ?? ""}`);
    const d = result.details as ShipmentTrackingApplyDetails | undefined;
    const readings = d?.applied.filter((a) => a.reading).length ?? 0;
    log(`server: ${result.status}; ${d?.applied.length ?? 0} read(s) applied, ${readings} new date reading(s)`);
    reportStepResult({
      inserted: readings,
      ...(problems.length > 0 ? { problems: problems.slice(0, 20) } : {}),
      ...(notices.length > 0 ? { notices: [...new Set(notices)].slice(0, 20) } : {}),
    });
  } catch (err) {
    problems.push(`FAILED: ${describeIngestFailure(err)}`);
    reportStepResult({ problems: problems.slice(0, 20) });
  }
  for (const n of notices) log(n);
  for (const p of problems) log(p);
  return problems.length > 0 ? 1 : 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    log(`FAILED: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
