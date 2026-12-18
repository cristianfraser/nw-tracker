/**
 * Staged grocery receipt documents that are stuck (`store.receipt_backlog`, sent whole by
 * `import:grocery-receipts` at the end of every run). A document the parser could not read is
 * stuck at once; one not imported yet is stuck once it has waited `RECEIPT_WAITING_BOUND_DAYS`
 * (a receipt waits for its card line; a card listing names a purchase within a few days). Each
 * stuck document is a condition, «Grocery receipt stuck» (key `grocery-receipt:<root>/<dir>`),
 * notified once per finding (`store_receipt_backlog_findings`): a condition resolved by hand comes
 * back only when the finding changes. A document no longer stuck — imported, corrected, set
 * aside, or a card line that never came (`no_card_line` is final after 45 days) — resolves it.
 * Runs inside the receiver's transaction: a dry run raises and resolves nothing.
 */
import type { StoreReceiptApplyDetails, StoreReceiptBacklogApplyDetails, StoreReceiptBacklogPayload } from "nw-tracker-contracts";
import { insertAppMessage, openAppMessageKeys, resolveAppMessages } from "./appMessages.js";
import { db } from "./db.js";
import { HOME_CURRENCY, toMinorIn } from "./displayUnits.js";

const KEY_PREFIX = "grocery-receipt:";
export const RECEIPT_WAITING_BOUND_DAYS = 5;
const DAY_MS = 86_400_000;

type BacklogDocument = StoreReceiptBacklogPayload["documents"][number];

/** The condition key of one staged document. */
export function groceryReceiptConditionKey(d: Pick<BacklogDocument, "root" | "dir">): string {
  return `${KEY_PREFIX}${d.root}/${d.dir}`;
}

/** What a stuck document is notified for; null when it is not stuck (yet). */
export function backlogFinding(d: BacklogDocument, readAt: Date): string | null {
  if (d.state === "failed") return `failed: ${d.error}`;
  // A document whose staging states no time has waited for an unknown time: stuck now.
  if (d.since != null && readAt.getTime() - new Date(d.since).getTime() < RECEIPT_WAITING_BOUND_DAYS * DAY_MS) return null;
  return `waiting: ${d.last_outcome ?? "not imported"}`;
}

const STAGED_ROOT_DIRS: Readonly<Record<BacklogDocument["root"], string>> = {
  lider_email: "cfraser/lider-boletas/staged",
  generic: "cfraser/grocery-receipts/staged",
};

function isStagingRoot(root: string): root is BacklogDocument["root"] {
  return Object.hasOwn(STAGED_ROOT_DIRS, root);
}

/** Where a stuck document (`<root>/<dir>`, its key without the prefix) is staged, for people. */
export function stagedReceiptDir(document: string): string {
  const cut = document.indexOf("/");
  const root = cut < 0 ? "" : document.slice(0, cut);
  if (!isStagingRoot(root)) throw new Error(`grocery receipt backlog: ${document} names no staging root`);
  return `${STAGED_ROOT_DIRS[root]}/${document.slice(cut + 1)}`;
}

function notificationBody(d: BacklogDocument): string {
  const lines = [`${STAGED_ROOT_DIRS[d.root]}/${d.dir}`];
  if (d.state === "failed") {
    lines.push(`The receipt could not be read: ${d.error}`);
    lines.push("Correct its text in ocr.corrected.txt, or remove it from the groceries page if it is no receipt.");
  } else {
    lines.push(
      `Not imported${d.since ? ` since ${d.since.slice(0, 10)}` : ""}` +
        `${d.last_outcome ? ` (the server answered: ${d.last_outcome})` : ""}.`
    );
    lines.push("A receipt waiting for its card line finds it once a card listing names the purchase; check its date and amount.");
  }
  return lines.join("\n");
}

export type ReceiptMovementStatus = StoreReceiptApplyDetails["movement"]["status"];

/** Every card-line outcome `store.receipt` answers (a record: a status the contract adds fails to compile here; migration 451's CHECK lists the same). */
const RECEIPT_MOVEMENT_STATUSES: Readonly<Record<ReceiptMovementStatus, true>> = {
  created: true,
  duplicate: true,
  same_day_amount: true,
  closed_month: true,
  not_card_paid: true,
  chain_items_only: true,
  not_attempted: true,
  awaiting_card_line: true,
  no_card_line: true,
  ambiguous_card_line: true,
  pending_branch: true,
  matched: true,
};

function isReceiptMovementStatus(s: string): s is ReceiptMovementStatus {
  return Object.hasOwn(RECEIPT_MOVEMENT_STATUSES, s);
}

/**
 * The card-line outcome the server answered when the document was last sent, as a status: the
 * feeder's `last_outcome` is that status itself, or a refusal (`refused: <why>`, text for people),
 * which, like a document not sent this run, stores null.
 */
function lastMovementStatus(lastOutcome: string | null): ReceiptMovementStatus | null {
  return lastOutcome != null && isReceiptMovementStatus(lastOutcome) ? lastOutcome : null;
}

/**
 * What the report says about a stuck document, as the findings row stores it (all null when not
 * told). A receipt's card payment is pesos by source (a Chilean chain's boleta).
 */
function storedFacts(d: BacklogDocument) {
  return {
    last_movement_status: lastMovementStatus(d.last_outcome),
    failure_code: d.failure_code ?? null,
    purchased_at: d.purchased_at ?? null,
    chain: d.chain ?? null,
    paid_amount_minor: d.paid_amount === undefined ? null : toMinorIn(d.paid_amount, HOME_CURRENCY),
    paid_currency: d.paid_amount === undefined ? null : HOME_CURRENCY,
    paid_with: d.paid_with ?? null,
  };
}

export const GROCERY_RECEIPT_STUCK_TITLE = "Grocery receipt stuck";

export function applyStoreReceiptBacklog(payload: StoreReceiptBacklogPayload): StoreReceiptBacklogApplyDetails {
  const readAt = new Date(payload.read_at);
  const stored = new Map(
    db
      .prepare(`SELECT document, finding FROM store_receipt_backlog_findings`)
      .all()
      .map((r) => {
        const row = r as { document: string; finding: string };
        return [row.document, row.finding] as const;
      })
  );
  const stuck = new Set<string>();
  const notified: string[] = [];
  for (const d of payload.documents) {
    const finding = backlogFinding(d, readAt);
    if (finding == null) continue;
    const key = groceryReceiptConditionKey(d);
    const document = key.slice(KEY_PREFIX.length);
    stuck.add(document);
    const facts = storedFacts(d);
    if (stored.get(document) === finding) {
      // The finding stands, so nothing is notified again; what the report says about it may have changed.
      db.prepare(
        `UPDATE store_receipt_backlog_findings
         SET failure_code = @failure_code, purchased_at = @purchased_at, chain = @chain,
             paid_amount_minor = @paid_amount_minor, paid_currency = @paid_currency, paid_with = @paid_with,
             last_movement_status = @last_movement_status
         WHERE document = @document`
      ).run({ document, ...facts });
      continue;
    }
    insertAppMessage("notification", GROCERY_RECEIPT_STUCK_TITLE, notificationBody(d), { conditionKey: key });
    db.prepare(
      `INSERT INTO store_receipt_backlog_findings
         (document, state, finding, failure_code, purchased_at, chain, paid_amount_minor, paid_currency, paid_with, last_movement_status)
       VALUES (@document, @state, @finding, @failure_code, @purchased_at, @chain, @paid_amount_minor, @paid_currency, @paid_with, @last_movement_status)
       ON CONFLICT (document) DO UPDATE SET
         state = excluded.state, finding = excluded.finding, notified_at = datetime('now'),
         failure_code = excluded.failure_code, purchased_at = excluded.purchased_at, chain = excluded.chain,
         paid_amount_minor = excluded.paid_amount_minor, paid_currency = excluded.paid_currency, paid_with = excluded.paid_with,
         last_movement_status = excluded.last_movement_status`
    ).run({ document, state: d.state, finding, ...facts });
    notified.push(key);
  }
  const resolved: string[] = [];
  const done = new Set([...stored.keys(), ...openAppMessageKeys(KEY_PREFIX).map((k) => k.slice(KEY_PREFIX.length))]);
  for (const document of done) {
    if (stuck.has(document)) continue;
    db.prepare(`DELETE FROM store_receipt_backlog_findings WHERE document = ?`).run(document);
    if (resolveAppMessages(`${KEY_PREFIX}${document}`) > 0) resolved.push(`${KEY_PREFIX}${document}`);
  }
  return { listed: payload.documents.length, stuck: stuck.size, notified, resolved };
}
