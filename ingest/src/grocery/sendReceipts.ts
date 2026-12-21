/**
 * The send loop of `import:grocery-receipts`: every staged receipt whose stamp is not current goes
 * to the server as a `store.receipt`. A receipt the server refuses fails only itself, so the ones
 * after it still import; only a server that does not answer stops the loop.
 */
import { IngestConnectionError, type IngestResult, type StoreReceiptApplyDetails } from "nw-tracker-contracts";
import { describeIngestFailure } from "../serverApi.js";
import { clearDisplacedStamps, stampIsCurrent, writeStamp, type StagedReceipt } from "./stagedReceipts.js";

export type SendReceiptsOutcome = {
  /** Receipts per status, for the summary line. */
  counts: Map<string, number>;
  /** What the server answered this run, per staged dir, when it left the receipt waiting or refused it. */
  outcomes: Map<string, string>;
  refused: number;
  /** The server stopped answering: the receipts after that point were not sent, so their state is unknown. */
  unreachable: boolean;
};

export async function sendStagedReceipts(
  staged: readonly StagedReceipt[],
  o: {
    /** Send the receipts whose stamp is current too. */
    full: boolean;
    dryRun: boolean;
    send(receipt: StagedReceipt): Promise<IngestResult>;
    report(details: StoreReceiptApplyDetails, receipt: StagedReceipt): void;
  }
): Promise<SendReceiptsOutcome> {
  const counts = new Map<string, number>();
  const bump = (k: string) => counts.set(k, (counts.get(k) ?? 0) + 1);
  const outcomes = new Map<string, string>();
  const sent = new Set<string>();
  let refused = 0;
  // A second pass sends the documents a higher-ranked one displaced in the first (their stamps
  // are cleared), so they are reported and stamped `skipped_duplicate` in the same run.
  for (let pass = 0; pass < 2; pass++) {
    for (const receipt of staged) {
      if (sent.has(receipt.path) || (!o.full && stampIsCurrent(receipt))) continue;
      sent.add(receipt.path);
      let result: IngestResult;
      try {
        result = await o.send(receipt);
      } catch (err) {
        const why = describeIngestFailure(err);
        console.error(`FAILED ${receipt.dir} — ${why}`);
        if (err instanceof IngestConnectionError) return { counts, outcomes, refused, unreachable: true };
        refused++;
        bump("refused");
        outcomes.set(receipt.dir, `refused: ${why}`);
        continue;
      }
      const details = result.details as StoreReceiptApplyDetails;
      o.report(details, receipt);
      bump(details.receipt_status);
      // `retry`: the receipt waits for its card line; it is sent again next run.
      if (result.retry) {
        bump(`waiting (${details.movement.status})`);
        outcomes.set(receipt.dir, details.movement.status);
      }
      if (o.dryRun || result.retry) continue;
      writeStamp(receipt, details);
      if (details.receipt_status === "replaced") {
        for (const dir of clearDisplacedStamps(staged, receipt, details.receipt_key)) {
          console.log(`      ${dir}: its document no longer owns the receipt — sent again`);
          sent.delete(staged.find((s) => s.dir === dir)!.path);
        }
      }
    }
  }
  const unchanged = staged.length - sent.size;
  if (unchanged > 0) counts.set("unchanged", unchanged);
  return { counts, outcomes, refused, unreachable: false };
}
