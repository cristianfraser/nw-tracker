/**
 * When the expense deposit links re-sync (docs/untangle-plan.md F11): after the writes that can
 * change them, never while the expense lines are read. A write asks for a sync; inside a
 * {@link withExpenseLinkSyncDeferred} scope (a feed of several cards, a statement corpus, an ingest
 * document) the asks fold into one, run when the outermost scope ends; inside a
 * {@link withExpenseLinkSyncInPieces} scope (background work no request waits on) that one sync is
 * built in pieces, giving the event loop back between them.
 *
 * A leaf on purpose: the movement and card importers ask for a sync, and the sync itself builds
 * the expense lines from what they import, so importing it here would close an import cycle;
 * `expenseAssignmentWrites.ts` registers it instead. Asking with none registered throws.
 */
import type { IngestKindName } from "nw-tracker-contracts";

/**
 * Logged tables the sync never reads: what only names or describes an expense line (its receipts, its
 * shipment, a promotion), attached to the lines after the steps the sync takes them from. An ingest
 * document of a kind in {@link KINDS_THAT_MAY_SKIP_LINK_SYNC} that logged writes of these alone asks for
 * no sync (`ingestHandlers.ts`): on a first import hundreds of receipts each rebuilt every expense line
 * to change no link. `expenseLinkSyncReads.test.ts` fails on a table some code under the sync names.
 */
export const TABLES_LINK_SYNC_NEVER_READS: ReadonlySet<string> = new Set([
  "merchant_document_sources", "merchant_receipts", "merchant_receipt_items", "merchant_subscription_notices",
  "payment_processor_receipts", "payment_receipt_charges", "grocery_receipts", "grocery_receipt_items",
  "purchase_orders", "purchase_stores", "shipments", "shipment_date_readings", "card_promotions",
]);

/**
 * The kinds whose document may skip the sync. The change log cannot show a write of an unlogged table, so
 * the skip is for kinds whose handlers write none that the sync reads, their own conditions aside: held by
 * `expenseLinkSyncReads.test.ts`. Any other kind syncs whatever it logged.
 */
export const KINDS_THAT_MAY_SKIP_LINK_SYNC: ReadonlySet<IngestKindName> = new Set<IngestKindName>([
  "merchant.purchase_document", "payment.processor_receipts", "store.receipt",
  "purchase.shipments", "shipment.tracking", "card.promotions",
]);

type SyncInPieces = (between: () => Promise<void>) => Promise<void>;

let sync: (() => void) | null = null;
let syncInPieces: SyncInPieces | null = null;
let deferDepth = 0;
let pending = false;

/**
 * Called once, by `expenseAssignmentWrites.ts` at load: the sync, and the same sync built in
 * pieces (by default the sync in one go).
 */
export function registerExpenseLinkSync(fn: () => void, inPieces?: SyncInPieces): void {
  sync = fn;
  syncInPieces = inPieces ?? (async () => fn());
}

function runSync(): void {
  if (!sync) {
    throw new Error("expense link sync: not loaded — import expenseAssignmentWrites.ts in the process that writes");
  }
  sync();
}

/** A write that can change an expense deposit link asks for a sync: at once, or at the scope's end. */
export function requestExpenseLinkSync(): void {
  if (deferDepth > 0) {
    pending = true;
    return;
  }
  runSync();
}

/**
 * Runs now a sync that was asked for and waits for its scope's end: for a write inside a savepoint that
 * must know whether the expense lines build with it, while it can still be taken back.
 */
export function runPendingExpenseLinkSync(): void {
  if (!pending) return;
  pending = false;
  runSync();
}

/** Runs `body` with the syncs it asks for folded into one, run when the outermost scope ends. */
export function withExpenseLinkSyncDeferred<T>(body: () => T): T {
  deferDepth += 1;
  let result: T;
  try {
    result = body();
  } finally {
    deferDepth -= 1;
  }
  if (deferDepth === 0 && pending) {
    pending = false;
    runSync();
  }
  return result;
}

/**
 * Runs the synchronous `body` with the syncs it asks for folded into one, then — when it asked for
 * one — awaits that sync built in pieces, `between()` awaited between them. Outermost only: inside
 * another scope the sync would run at that scope's end, in one go. For background work only (a
 * demo arrival): until the sync ends the links do not yet reflect the write.
 */
export async function withExpenseLinkSyncInPieces<T>(body: () => T, between: () => Promise<void>): Promise<T> {
  if (deferDepth > 0) throw new Error("expense link sync: a sync in pieces inside a deferred scope");
  const result = withExpenseLinkSyncDeferredHeld(body);
  if (pending) {
    pending = false;
    if (!syncInPieces) {
      throw new Error("expense link sync: not loaded — import expenseAssignmentWrites.ts in the process that writes");
    }
    // The write and the sync's first piece are not one stretch: the loop goes back between them.
    await between();
    await syncInPieces(between);
  }
  return result;
}

/** {@link withExpenseLinkSyncDeferred} without running the folded sync: it stays pending. */
function withExpenseLinkSyncDeferredHeld<T>(body: () => T): T {
  deferDepth += 1;
  try {
    return body();
  } finally {
    deferDepth -= 1;
  }
}
