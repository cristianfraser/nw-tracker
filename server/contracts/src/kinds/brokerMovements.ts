import { z } from "zod";
import { grossLessWithholdingIsNet, currencyCodeSchema } from "../formats/index.js";
import { defineIngestKind } from "../defineKind.js";
import { brokerHoldingsListSchema } from "./brokerHoldings.js";

/**
 * One dividend as the broker's own record states it: gross, the tax withheld at source, and the
 * net the account was credited (gross − withholding = net, to the cent).
 */
export const brokerDividendSchema = z
  .object({
    /** The broker's id for the dividend event. */
    id: z.string().min(1).max(256),
    /** The paying instrument's symbol. */
    asset_id: z.string().regex(/^[A-Z][A-Z0-9.]{0,9}$/),
    gross: z.number().nonnegative(),
    /** Positive: what was withheld. */
    withholding: z.number().nonnegative(),
    net: z.number(),
    /** When the net was credited. */
    execution_date: z.iso.datetime({ offset: true }),
    /** Interest and rebate entries share the record; they are not dividends. */
    is_interest: z.boolean(),
  })
  .strict()
  .refine(grossLessWithholdingIsNet, {
    message: "gross − withholding must be the net",
  });

export type BrokerDividend = z.infer<typeof brokerDividendSchema>;

/** One movement as the broker's movement list shows it. */
export const brokerMovementSchema = z
  .object({
    /** The broker's id for the movement, or a stand-in (`<day>|<kind>|<amount>`) for a row whose id was never read. Provenance only. */
    movement_id: z.string().min(1).max(256),
    /**
     * `portfolio_cash_withdrawal` (2026-10-21): the cash a managed portfolio's caja held, returned
     * to the broker wallet when the portfolio is liquidated. A liquidation row decodes to one
     * `sell` per position sold plus this movement; a widened enum still accepts every v1 payload.
     */
    kind: z.enum([
      "deposit",
      "withdrawal",
      "buy",
      "sell",
      "dividend",
      "interest",
      "fee",
      "corporate_action",
      "portfolio_cash_withdrawal",
    ]),
    /** The instrument, for trades and dividends; null for cash, or when the list never named it. */
    ticker: z.string().regex(/^[A-Z][A-Z0-9.]{0,9}$/).nullable(),
    occurred_on: z.iso.date(),
    /** With the time when the broker's id carries one, else midnight of `occurred_on`. */
    occurred_at: z.iso.datetime({ offset: true }),
    /** As listed; the server signs single-leg rows by kind. */
    amount: z.number(),
    currency: currencyCodeSchema,
    /** Shares, as a decimal string (counts run to 8 decimals). */
    units: z.string().regex(/^\d+(?:\.\d+)?$/).nullable(),
    price: z.number().positive().nullable(),
    commission: z.number().nonnegative().nullable(),
    order_id: z.string().min(1).max(64).nullable(),
    /** The list's own label («Compra SLV», «Dividendo»), kept as the movement's note. */
    title: z.string().min(1).max(200),
    /** The broker's dividend record for this row, when the feeder matched one. */
    dividend: brokerDividendSchema.nullable(),
    /**
     * Why the movement cannot be written as listed (a trade whose share count or instrument was
     * never read, a dividend without its paying instrument), or null. The server first looks for
     * it in the ledger: only one it would have to write blocks the read.
     */
    incomplete: z.string().min(1).max(500).nullable(),
    /**
     * The other leg of a currency purchase: a Fintual dollar purchase (`deposit` in dollars) states
     * the pesos it cost here. Absent on every other movement.
     */
    counter: z.object({ amount: z.number().positive(), currency: currencyCodeSchema }).strict().optional(),
  })
  .strict();

/** What a Fintual wallet movement does to the dollar balance: + in, − out. */
const FINTUAL_WALLET_SIGN: Partial<Record<BrokerMovement["kind"], 1 | -1>> = {
  interest: 1,
  dividend: 1,
  deposit: 1,
  sell: 1,
  buy: -1,
  withdrawal: -1,
};

/**
 * The balance a complete Fintual wallet list adds up to, in cents (movement amounts are positive);
 * NaN when a movement is of a kind the wallet list never holds.
 */
export function fintualWalletListCents(movements: readonly BrokerMovement[]): number {
  return movements.reduce((sum, m) => {
    const sign = FINTUAL_WALLET_SIGN[m.kind];
    return sign == null ? Number.NaN : sum + sign * Math.round(m.amount * 100);
  }, 0);
}

export type BrokerMovement = z.infer<typeof brokerMovementSchema>;

/**
 * One read of a broker's movement list (newest first, as the broker lists them), as of `read_at`.
 * A read the server applies with nothing left to fix covers the broker's notifications sent
 * before it.
 *
 * `fintual` (2026-10-30): the dollar wallet's cash interest («Ganancia dólares»), which no mail
 * announces, read from Fintual's own activity feed. Its other movements arrive by mail, so a
 * Fintual read carries interest only.
 *
 * v3 (2026-12-02): the dividends record (Racional's dividends API, staged before 2026-11-18) is
 * gone with its `dividends` field, and `movements` is always the list read; a movement's own
 * `dividend` carries its breakdown.
 *
 * A Fintual read with `wallet_balance` (2026-12-15) is the wallet's WHOLE dollar list — interest,
 * dividends, dollar purchases (with their pesos in `counter`), filled buys and sells (with their
 * shares), withdrawals — read when the stated balance differs from the ledger: every amount is
 * positive, and the list must add up to the balance to the cent (a list that does not is
 * incomplete and is refused). Without it a Fintual read is the interest list alone.
 *
 * Such a list may carry `holdings` (2026-12-15): the shares Fintual stated per symbol when the list
 * was read (`broker.holdings`' list). With them a trade or dividend the cash gate holds back may be
 * written when the symbol's shares agreed more recently, and it is kept only if the symbol's units
 * then equal Fintual's shares (the server's shares proof). Optional, so the schema stays v3.
 */
export const brokerMovementsKind = defineIngestKind({
  kind: "broker.movements",
  schema_version: 3,
  description: "One read of a broker's movement list.",
  ref: "read",
  payload: z
    .object({
      broker: z.enum(["racional", "fintual"]),
      read_at: z.iso.datetime({ offset: true }),
      movements: z.array(brokerMovementSchema),
      /**
       * Racional only: the days of which `movements` lacks a listed row (one the feeder could not decode, or one it
       * leaves to a later read). Movements are told apart by their day's sums, so nothing new of such a day is written.
       */
      partial_days: z.array(z.iso.date()).min(1).optional(),
      /** Racional only: of `partial_days`, those whose missing rows no later read brings. What moved on them is not known. */
      unread_days: z.array(z.iso.date()).min(1).optional(),
      /** Fintual only: the dollar balance the wallet stated with this list (see above). */
      wallet_balance: z.number().nonnegative().optional(),
      /** Fintual only, with `wallet_balance`: the shares Fintual stated when the list was read (see above). */
      holdings: brokerHoldingsListSchema.optional(),
    })
    .strict()
    .refine((p) => p.broker !== "fintual" || p.wallet_balance != null || p.movements.every((m) => m.kind === "interest"), {
      message: "a Fintual read without its wallet balance carries interest movements only",
    })
    .refine((p) => p.partial_days == null || p.broker === "racional", {
      message: "only a Racional read has partial days",
    })
    .refine((p) => (p.unread_days ?? []).every((day) => p.partial_days?.includes(day)), {
      message: "an unread day is one of the read's partial days",
    })
    .refine((p) => p.holdings == null || p.wallet_balance != null, {
      message: "holdings ride only on a Fintual wallet list (with its wallet balance)",
    })
    .refine((p) => p.wallet_balance == null || p.broker === "fintual", {
      message: "only a Fintual read states a wallet balance",
    })
    .refine(
      (p) =>
        p.wallet_balance == null ||
        p.movements.every(
          (m) =>
            m.currency === "usd" && // convention-ok: Fintual's stock wallet holds dollars only
            m.amount > 0 &&
            m.kind in FINTUAL_WALLET_SIGN &&
            (m.kind === "deposit") === (m.counter != null) &&
            ((m.kind === "buy" || m.kind === "sell") === (m.ticker != null && (m.units != null || m.incomplete != null)))
        ),
      { message: "a Fintual wallet list holds positive dollar movements of its kinds: purchases with their pesos, trades with their ticker and shares" }
    )
    .refine((p) => p.wallet_balance == null || fintualWalletListCents(p.movements) === Math.round(p.wallet_balance * 100), {
      message: "the Fintual wallet list does not add up to the wallet balance — the list is incomplete",
    }),
});

export type BrokerMovementsPayload = z.infer<typeof brokerMovementsKind.payload>;

/** `details` of an applied `broker.movements`. */
export type BrokerMovementsApplyDetails = {
  movements: {
    occurred_on: string;
    kind: BrokerMovement["kind"];
    amount: number;
    currency: "clp" | "usd"; // convention-ok: Racional and Fintual hold broker cash in pesos and dollars only
    legs: string;
    units: string | null;
    /** new | duplicate | manual | conflict | blocked | set_aside | held | waiting */
    state: string;
    detail: string | null;
  }[];
  /**
   * True when a listed movement that must be written cannot be, or a day is partial: nothing new of those days was
   * written, the other days were, and the crawl must list them again.
   */
  movements_blocked: boolean;
  inserted: number;
  duplicates: number;
  /** Dividend breakdowns written or changed. */
  breakdowns_written: number;
  /**
   * Racional only: rows whose account is not on file and could not be created (absent when none). The
   * others were written; the read is not `clean`, and books these when it is sent again with the account on file.
   */
  held?: { occurred_on: string; kind: BrokerMovement["kind"]; ticker: string | null; reason: string }[];
  /**
   * Racional only: rows that must be written and cannot be (absent when none), each with why. The other new rows of
   * their day wait with them; the other days were written.
   */
  set_aside?: { occurred_on: string; kind: BrokerMovement["kind"]; title: string; reason: string }[];
  /**
   * Racional only: rows that name no instrument and wait for the document that says what they were (absent when none).
   * The others were written, as with `held`.
   */
  waiting?: { occurred_on: string; kind: BrokerMovement["kind"]; reason: string }[];
  /** Racional only: the accounts this read created from what it lists (absent when none). */
  accounts_created?: { name: string; account_id: number }[];
  /** Data errors that fail the step: ledger disagreements, a list that could not be planned. */
  problems: string[];
  /** The read applied with nothing to fix (no problem, nothing set aside, held or waiting, no partial day, and the list was read). */
  clean: boolean;
  /** Notifications sent before this instant are answered by a read (the server's coverage after this one). */
  clean_through: string | null;
  /**
   * A Fintual wallet list only: ledger rows of the dollar wallet no listed movement stands for
   * (in the app, not at Fintual).
   */
  ledger_only?: { movement_id: number; occurred_on: string; amount: number; flow_kind: string | null }[];
};
