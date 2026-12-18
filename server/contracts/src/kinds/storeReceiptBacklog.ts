import { z } from "zod";
import { chileSecondSchema } from "../formats/index.js";
import { defineIngestKind } from "../defineKind.js";

/**
 * Why the parser could not read a receipt: the one thing the server (and the triage rules) read
 * about a failure — the message is for people. The Python parsers raise it (`FAILURE_CODES` in
 * `grocery_receipt_model.py`; both sides assert `data/groceryReceiptFailureCodes.json`).
 *  - `impossible_date`: the printed purchase date names no real day or time (an OCR misread).
 *  - `no_total`: the receipt's total line is missing.
 *  - `no_items`: no item line was read.
 *  - `unknown_layout`: the issuer, a header or a line is none the chain's parser knows.
 *  - `text_missing`: no text could be read from the document (empty PDF text, OCR found nothing).
 *  - `other`: any other refusal (totals that do not balance, an article count that disagrees…).
 */
export const GROCERY_RECEIPT_FAILURE_CODES = ["impossible_date", "no_total", "no_items", "unknown_layout", "text_missing", "other"] as const;
export type GroceryReceiptFailureCode = (typeof GROCERY_RECEIPT_FAILURE_CODES)[number];

/**
 * The payment leg a receipt names for the purchase, never card digits: `card` the chain's own card
 * (the leg that becomes or matches a card line), `other_card` a card of another issuer, `cash`,
 * `unknown` anything else (a gift card, a wallet, no recognised leg).
 */
export const GROCERY_RECEIPT_PAID_WITH = ["card", "other_card", "cash", "unknown"] as const;
export type GroceryReceiptPaidWith = (typeof GROCERY_RECEIPT_PAID_WITH)[number];

/**
 * Every staged grocery receipt document that is not done: one the parser could not read
 * (`failed`) and one not imported yet (`waiting`: not parsed, not sent, or sent and waiting for its
 * card line). Sent whole by `import:grocery-receipts` at the end of every run, so a document that
 * left the list (imported, corrected, set aside) is done. The server keeps one condition per stuck
 * document (`grocery-receipt:<root>/<dir>`): a failed one at once, a waiting one once it has waited
 * past its bound; a document no longer listed resolves its condition.
 */
export const storeReceiptBacklogKind = defineIngestKind({
  kind: "store.receipt_backlog",
  schema_version: 1,
  description: "The staged grocery receipt documents not imported yet, and why.",
  ref: "read",
  payload: z
    .object({
      read_at: z.iso.datetime({ offset: true }),
      documents: z
        .array(
          z
            .object({
              root: z.enum(["lider_email", "generic"]),
              /** The staged dir's name. */
              dir: z.string().min(1).max(200),
              state: z.enum(["failed", "waiting"]),
              /**
               * When the document was staged (a Lider boleta: its mail's date); null when its
               * staging states no time (generic dirs staged before `ingested_at` was written).
               */
              since: z.iso.datetime({ offset: true }).nullable(),
              /** The parser's error (failed only). */
              error: z.string().min(1).max(2000).nullable(),
              /**
               * Why the parser failed (failed only), from the closed list; null for a record
               * written before the code existed. Optional: a feeder before it omits the field.
               */
              failure_code: z.enum(GROCERY_RECEIPT_FAILURE_CODES).nullable().optional(),
              /** The parsed receipt's purchase time as printed or declared (waiting, once parsed); null when it has none. */
              purchased_at: chileSecondSchema.nullable().optional(),
              /**
               * Whole pesos the payment leg `paid_with` carries (waiting, once parsed): the chain's
               * card legs when `paid_with` is `card` (what its card line must bill), else the
               * receipt's total.
               */
              paid_amount: z.number().int().nonnegative().optional(),
              /** The chain's slug (waiting, once parsed). */
              chain: z.string().min(1).max(40).optional(),
              paid_with: z.enum(GROCERY_RECEIPT_PAID_WITH).optional(),
              /** What the server answered for it this run, when it was sent (`awaiting_card_line`, …). */
              last_outcome: z.string().min(1).max(200).nullable(),
            })
            .strict()
            .refine((d) => (d.state === "failed") === (d.error != null), { message: "error is given for a failed document only" })
            .refine((d) => d.state === "failed" || d.failure_code === undefined, { message: "failure_code is given for a failed document only" })
            .refine(
              (d) =>
                d.state === "waiting" ||
                (d.purchased_at === undefined && d.paid_amount === undefined && d.chain === undefined && d.paid_with === undefined),
              { message: "the receipt's facts are given for a waiting document only" }
            )
            .refine(
              (d) => [d.purchased_at, d.chain, d.paid_amount, d.paid_with].every((v) => v === undefined) || [d.purchased_at, d.chain, d.paid_amount, d.paid_with].every((v) => v !== undefined),
              { message: "purchased_at, chain, paid_amount and paid_with come together" }
            )
        )
        .max(5000)
        .refine((ds) => new Set(ds.map((d) => `${d.root}/${d.dir}`)).size === ds.length, { message: "a document is listed twice" }),
    })
    .strict(),
});

export type StoreReceiptBacklogPayload = z.infer<typeof storeReceiptBacklogKind.payload>;

/** `details` of an applied `store.receipt_backlog`. */
export type StoreReceiptBacklogApplyDetails = {
  /** Documents listed. */
  listed: number;
  /** Documents stuck: failed, or waiting past the bound. */
  stuck: number;
  /** Conditions notified by this read (a new finding, or a changed one). */
  notified: string[];
  /** Conditions resolved by this read (the document is no longer stuck). */
  resolved: string[];
};
