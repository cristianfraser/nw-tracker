/**
 * Read a broker's positions and send them (`broker.positions`), printing what the server did. One
 * reader per broker; the contract and everything after it are broker-neutral. Returns a problem
 * line when the read or the send failed, null otherwise. `stored`: the newest reading kept, no site asked.
 */
import { brokerPositionsKind, type BrokerPositionsApplyDetails, type BrokerPositionsPayload } from "nw-tracker-contracts";
import { positionsEnvelope, pruneFintualReadings, readPositions } from "../fintual/readings.js";
import { describeIngestFailure, ingestClient } from "../serverApi.js";
import type { Read } from "../rawReadings.js";
import { noteStepFailure } from "../stepFailure.js";
import { reportStepResult } from "../stepResult.js";

type BrokerWithPositions = BrokerPositionsPayload["broker"];

type Positions = Read<BrokerPositionsPayload["positions"]>;
type Reader = { read: (from: { stored: boolean }) => Promise<Positions | null>; envelope: (read: Positions) => ReturnType<typeof positionsEnvelope>; prune: () => void };

const READERS: Partial<Record<BrokerWithPositions, Reader>> = {
  fintual: { read: readPositions, envelope: positionsEnvelope, prune: () => pruneFintualReadings("positions") },
};

export async function sendBrokerPositions(broker: BrokerWithPositions, { apply, stored }: { apply: boolean; stored: boolean }): Promise<string | null> {
  const reader = READERS[broker];
  if (!reader) return null;
  let read: Positions | null;
  try {
    read = await reader.read({ stored });
  } catch (err) {
    const line = `${broker} positions NOT read — ${err instanceof Error ? err.message : String(err)}`;
    console.error(line);
    noteStepFailure(err);
    return line;
  }
  if (read === null) {
    console.log(`${broker} positions: no reading is kept`);
    reportStepResult({ nothing_to_do: "no reading is kept" });
    return null;
  }
  let details: BrokerPositionsApplyDetails;
  try {
    const { payload, source } = reader.envelope(read);
    const result = await ingestClient().send(brokerPositionsKind, payload, source, { dryRun: !apply });
    details = result.details as BrokerPositionsApplyDetails;
  } catch (err) {
    const line = `${broker} positions NOT sent — ${describeIngestFailure(err)}`;
    console.error(line);
    return line;
  }
  if (apply && !stored) reader.prune();
  console.log(`${broker} positions: ${read.value.map((p) => `${p.symbol} ${p.shares}`).join(", ") || "none"}`);
  if (details.new_symbols.length > 0) console.log(`  new lines: ${details.new_symbols.join(", ")}`);
  if (details.registered.length > 0) {
    console.log(`  ${apply ? "registered" : "would register"}: ${details.registered.join(", ")}`);
  }
  for (const u of details.unregistered) console.error(`  could not register ${u.symbol}: ${u.error}`);
  return details.unregistered.length > 0
    ? `${broker} positions: could not register ${details.unregistered.map((u) => `${u.symbol} (${u.error})`).join("; ")}`
    : null;
}
