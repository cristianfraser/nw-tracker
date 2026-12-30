import { z } from "zod";
import { isoDateSchema, currencyCodeSchema } from "../formats/index.js";
import { defineIngestKind } from "../defineKind.js";
import { issuerCardAccountSchema } from "./cardUnbilledMovements.js";
import { cardCanonicalStatementSchema } from "../cards/canonicalLine.js";

const currency = currencyCodeSchema;

/**
 * What a statement line is:
 * - `purchase`: a charge (one-shot);
 * - `installment`: a cuota of a purchase in cuotas (see `installment`);
 * - `charge`: the issuer's own charge (insurance, stamp tax, interest);
 * - `payment`: a payment of the previous facturación;
 * - `credit_note`: a refund or reversal (nota de crédito);
 * - `credit`: any other credit (a dollar abono).
 */
export const CARD_STATEMENT_LINE_KINDS = ["purchase", "installment", "charge", "payment", "credit_note", "credit"] as const;

const CREDIT_LINE_KINDS: ReadonlySet<string> = new Set(["payment", "credit_note", "credit"]);

export const cardStatementLineSchema = z
  .object({
    kind: z.enum(CARD_STATEMENT_LINE_KINDS),
    transaction_date: isoDateSchema,
    posting_date: isoDateSchema.nullable(),
    merchant: z.string(),
    /** Debt-positive in the statement's currency: a charge positive, a payment or credit negative. An installment line bills its cuota. */
    amount: z.number(),
    /** The amount the merchant charged, in a currency the issuer does not name (international lines only). */
    origin_amount: z.number().nullable(),
    country: z.string().nullable(),
    place: z.string().nullable(),
    /** The plastic the line was charged to. */
    card_last4: z.string().regex(/^\d{4}$/).nullable(),
    authorization_code: z.string().nullable(),
    installment: z
      .object({
        /** This cuota's number (0 on the preamble the statement prints in the purchase's own cycle). */
        number: z.number().int().nonnegative(),
        count: z.number().int().positive(),
        cuota_amount: z.number(),
        total_amount: z.number(),
      })
      .strict()
      .nullable(),
    /** The row as the source rendered it (provenance). */
    raw_text: z.string(),
  })
  .strict()
  .refine((l) => (l.kind === "installment") === (l.installment != null), {
    message: "installment is set exactly on installment lines",
  })
  .refine((l) => l.kind === "installment" ? l.amount === l.installment!.cuota_amount : true, {
    message: "an installment line bills its cuota",
  })
  // Debt-positive: a payment or credit can never add debt, a charge can never take it away. A
  // feeder that reads a direction wrong (the 09/10/2026 dollar MONTO CANCELADO came in as a
  // positive purchase) must fail here instead of landing in the owed walk.
  .refine((l) => (CREDIT_LINE_KINDS.has(l.kind) ? l.amount <= 0 : l.amount >= 0), {
    message: "a payment or credit line is negative, a purchase, installment or charge line is positive",
  });

export type CardStatementLine = z.infer<typeof cardStatementLineSchema>;

export const cardStatementCurrencySchema = z
  .object({
    currency,
    /** The document this side came from (a file name, a message id): provenance. */
    document: z.string().min(1).max(256),
    /** The facturado total the issuer states for this currency, when it states one. */
    billed_total: z.number().nullable(),
    /** The payments of the previous facturación the issuer states (positive), when it states them. */
    payments_total: z.number().nonnegative().nullable(),
    lines: z.array(cardStatementLineSchema),
  })
  .strict();

export type CardStatementCurrency = z.infer<typeof cardStatementCurrencySchema>;

/**
 * One facturación of a card account as the issuer states it: its close, the dates the issuer prints
 * with it, and the statement of each currency it billed. The server writes it to the ledger unless a
 * statement document of higher rank (the PDF) already holds that close, in which case it is a
 * cross-check.
 */
export const cardIssuerStatementSchema = z
  .object({
    format: z.literal("issuer_statement"),
    account: issuerCardAccountSchema,
    /** The issuer's number for the statement (provenance). */
    statement_number: z.string().regex(/^\d+$/),
    close: isoDateSchema,
    pay_by: isoDateSchema.nullable(),
    /** The next close the issuer announces. */
    next_close: isoDateSchema.nullable(),
    /** The titular plastic the statement is issued for. */
    titular_last4: z.string().regex(/^\d{4}$/).nullable(),
    statements: z.array(cardStatementCurrencySchema).min(1).max(2),
  })
  .strict()
  .refine((p) => new Set(p.statements.map((s) => s.currency)).size === p.statements.length, {
    message: "one statement per currency",
  });

/**
 * Card statements already in the canonical card-line shape (`cards/canonicalLine.ts`) — the
 * statement parser's output, converted once by the feeder — each routed to its card by its plastic.
 * The server imports the statements whose content changed since their last import.
 */
export const cardCanonicalStatementsSchema = z
  .object({
    format: z.literal("canonical"),
    statements: z.array(cardCanonicalStatementSchema).min(1),
  })
  .strict();

/**
 * A card statement: a facturación as the issuer states it (`issuer_statement`), or statements in
 * the canonical card-line shape (`canonical`). One concept with two renderings.
 */
export const cardStatementKind = defineIngestKind({
  kind: "card.statement",
  schema_version: 4,
  description: "Card statements: a facturación as the issuer states it, or statements in the canonical card-line shape.",
  ref: "read",
  payload: z.discriminatedUnion("format", [cardIssuerStatementSchema, cardCanonicalStatementsSchema]),
});

export type CardIssuerStatementPayload = z.infer<typeof cardIssuerStatementSchema>;
export type CardStatementPayload = z.infer<typeof cardStatementKind.payload>;
export type CardCanonicalStatementsPayload = z.infer<typeof cardCanonicalStatementsSchema>;

/**
 * What the server made of one currency's statement:
 *  - `clean`: a higher-rank document owns the close, and the cross-check reconciles
 *  - `written`: written from this statement, and the post-write check reconciles
 *  - `pending`: a write candidate a report-only send leaves unwritten
 *  - `empty`: no lines, nothing to check or write
 *  - `skipped`: not written on purpose (a dateless re-served cycle)
 *  - `dirty`: a problem the report names
 */
export type CardStatementOutcome = "clean" | "written" | "pending" | "empty" | "skipped" | "dirty";

/** What the user had filed on a card line (its flow and its own per-line category). */
export type CardLineFiledAssignment = "category" | "note" | "big_group" | "pieces" | "links";

/**
 * A card line a statement import removed without handing its identity (arrival, category, note,
 * big group, pieces, links) to another row: a re-imported line with no pair, a bucket line the
 * statement does not carry and that cannot be annulled (a payment has its own reason), a line two plans could take.
 */
export type CardLineRemovedWithoutPair = {
  line_id: number;
  merchant: string | null;
  /** The line's purchase day (ISO), else its posting day. */
  date: string | null;
  amount: number;
  currency: string;
  reason: "replaced_statement_line_gone" | "settled_by_statement" | "not_annullable" | "payment_not_on_statement" | "payment_in_statement_header" | "covered_by_plan" | "another_shape";
  /** Why no pairing took it: its identity group's counts differ, or several candidates fit. */
  ambiguity: "counts_differ" | "several_candidates" | null;
  /** What the user had filed on it, lost with it; empty when nothing. */
  filed: CardLineFiledAssignment[];
};

/**
 * A statement imported with lines no printed figure verified: the reading found no total the parsed lines
 * can be checked against (a dateless international JSON, a header-less cycle), or it is an OCR'd
 * scan whose lines miss a printed figure (reported, never refused).
 */
export type CardStatementUnverifiedLines = {
  /** The statement's document (file name or source). */
  statement: string;
  currency: string;
  billing_month: string;
  reason: string;
};

/** A statement on file that neither a printed total, the feed's close nor its successor's opening balance verified, and no person accepted. */
export type CardStatementStandingUnverified = CardStatementUnverifiedLines & { card_last4: string | null };

/** `details` of an applied `card.statement`. */
export type CardStatementApplyDetails = {
  account_id: number;
  statements: {
    /** A currency the card's issuer bills in. */
    currency: string;
    document: string;
    outcome: CardStatementOutcome;
    /** `pdf` when a PDF holds the close (cross-check only), `json` when this source does, null when nothing does yet. */
    owner: "pdf" | "json" | null;
    /** The report, line by line, as the feeder prints it. */
    report: string[];
  }[];
  /** Set when this send wrote the facturación. */
  written: {
    currencies: string[];
    lines_inserted: number;
    /** Rows on file the statement restated in place (its open-bucket lines, the close's earlier copy). */
    lines_restated: number;
    /** Lines on file it removed without handing their identity to another row. */
    removed_without_pair: CardLineRemovedWithoutPair[];
  } | null;
};

/** A statement of the send that was left out while the others were imported; it is sent again by the next import. */
export type CardStatementHeld = {
  document: string;
  card_last4: string;
  currency: string;
  /** ISO day. */
  close: string;
  /** `waits`: for another statement of its card. `refused`: its figures contradict the ledger, or a gate refused it. */
  why: "waits" | "refused";
  /** Whether someone should know: a wait is a notice only from the day the missing statement's month is late. */
  notify: boolean;
  reason: string;
};

/** Two card accounts that are, or may be, one card whose plastic was replaced. */
export type CardAccountsOfOneCard = {
  older_account_id: number;
  newer_account_id: number;
  older_last4: string;
  newer_last4: string;
  /** False: the statements between the two are not on file, so nothing says. */
  proven: boolean;
};

/** `details` of an applied canonical `card.statement`. */
export type CardStatementsApplyDetails = {
  applied: boolean;
  accounts: {
    account_id: number;
    label: string;
    statements_unchanged: number;
    statements_imported: number;
    lines_inserted: number;
    /** Rows on file the statements restated in place. */
    lines_restated: number;
    lines_skipped_duplicate: number;
    lines_skipped_installment_overlap: number;
    purchase_upserts: number;
    payment_upserts: number;
    /** Lines on file the import removed without handing their identity to another row. */
    removed_without_pair: CardLineRemovedWithoutPair[];
    /** Statements imported with lines no printed figure verified. */
    unverified_lines: CardStatementUnverifiedLines[];
    /** Every statement of the card on file that no check has verified and no person accepted, whenever it was imported; left out when none. */
    unverified_standing?: CardStatementStandingUnverified[];
  }[];
  /** The import's own log, line by line, as the feeder prints it. */
  report: string[];
  /** Data errors that fail the step (lines no card account takes). */
  problems: string[];
  /** Statements left out, each by its own reason, so they stopped no other; left out when none. */
  held?: CardStatementHeld[];
  /** Left out when none. */
  split_cards?: (CardAccountsOfOneCard & { /** What the older one owes after its last bill counts in no total. */ debt_unknown: boolean })[];
};
