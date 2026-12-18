import { z } from "zod";
import { defineIngestKind } from "../defineKind.js";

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
              /** What the server answered for it this run, when it was sent (`awaiting_card_line`, …). */
              last_outcome: z.string().min(1).max(200).nullable(),
            })
            .strict()
            .refine((d) => (d.state === "failed") === (d.error != null), { message: "error is given for a failed document only" })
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
