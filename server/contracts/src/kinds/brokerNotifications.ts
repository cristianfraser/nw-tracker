import { z } from "zod";
import { currencyCodeSchema } from "../formats/index.js";
import { defineIngestKind } from "../defineKind.js";
import type { IncomingWireBookingReport } from "./bankAccountIncomingWires.js";
import type { PendingArrivalsApplyReport } from "./pendingArrivalsReport.js";

/** One line of a fund investment: what one goal bought of one fund, as the notification prints it. */
export const goalAllocationSchema = z
  .object({
    /** Null when the notification names no goal (Fintual's mails of 2018 and early 2019). */
    goal_name: z.string().min(1).max(200).nullable(),
    fund_name: z.string().min(1).max(200),
    /** The fund's serie as printed («A», «APV»), when it is. */
    serie: z.string().min(1).max(20).nullable(),
    /** The APV régimen the notification prints with the goal («… APV-A»). */
    apv_regime: z.enum(["a", "b"]).nullable(),
    amount: z.number().positive(),
    units: z.string().regex(/^\d+(?:\.\d+)?$/),
  })
  .strict();

export type GoalAllocation = z.infer<typeof goalAllocationSchema>;

/** What a managed portfolio's purchase put in each fund and left in its caja, as the notification lists it (no shares). */
export const portfolioPurchaseSchema = z
  .object({
    positions: z.array(z.object({ ticker: z.string().regex(/^[A-Z][A-Z0-9.]{0,9}$/), amount: z.number().positive() }).strict()).min(1),
    cash: z.number().nonnegative(),
  })
  .strict();

export type PortfolioPurchase = z.infer<typeof portfolioPurchaseSchema>;

/**
 * One broker notification about money that moved, as the notification states it. Each field
 * is filled only when the notification prints it; the server decides whether what is stated
 * is enough to book a movement (a notification without its amount is a nudge: proof of
 * activity, not a movement).
 */
export const brokerNotificationSchema = z
  .object({
    /** The notification's own identity (an e-mail's Message-ID). Unique within a payload. */
    message_id: z.string().min(1).max(512),
    /** When the notification was sent; the server books the movement on its Chile day. */
    occurred_at: z.iso.datetime({ offset: true }),
    /** The notification's title, kept as the movement's human note. Never parsed by the server. */
    subject: z.string().min(1).max(512),
    kind: z.enum([
      "dividend",
      "buy",
      "sell",
      "deposit",
      "withdrawal_paid",
      "cash_returned",
      "wallet_funded",
      "portfolio_buy",
      // A withdrawal the broker was asked for and will pay: not money moving yet. In dollars
      // (Fintual's «Retiro en dólares confirmado») the server keeps it until the wire's own mail
      // arrives (`bank_account.incoming_wires`) and books both together; in pesos (Fintual's
      // «Pediste retirar …») it is a pending arrival (`pendingArrivals.ts`) until the paid
      // retiro's transfer lands it.
      "withdrawal_requested",
      // A requested withdrawal the broker cancelled (Fintual's «Solicitud de retiro cancelada»):
      // `goal_name`, `amount` and `requested_at` name the request; the server cancels its arrival.
      "withdrawal_cancelled",
      // A stock split the broker applied to the holder's shares: `units` before, `units_after`
      // after; the server records the split (`equitySplits.ts`).
      "stock_split",
      // Pesos that bought cuotas of one or more goals (Fintual's «Invertimos tu …»): `allocations`
      // says of which, `funded_from` where the template says the pesos came from.
      "goal_investment",
      // Pesos moved from `goal_name` to `to_goal_name` (Fintual's «Movimos …»): `units` left the first.
      "goal_transfer",
      // A deposit or bank transfer the broker acknowledged before investing it (assigned to a goal, asking for one,
      // asked of the bank): no movement of its own once the investment or the arrival is on file.
      "deposit_announced",
    ]),
    ticker: z.string().regex(/^[A-Z][A-Z0-9.]{0,9}$/).nullable(),
    /** The company or fund it names: alone in a trade («… acciones de <fund name>»), beside `ticker` in a dividend. */
    fund_name: z.string().min(1).max(200).nullable(),
    /** The goal a withdrawal was paid from («Pagamos tu retiro de <goal>»). */
    goal_name: z.string().min(1).max(200).nullable(),
    /** What the broker moved (credited, paid, bought). Null when the notification states only a gross figure. */
    amount: z.number().positive().nullable(),
    /** A gross figure the broker never credits in full (a dividend before withholding). Never booked. */
    gross_amount: z.number().positive().nullable(),
    currency: currencyCodeSchema.nullable(),
    /** Shares or cuotas, as a decimal string (counts run to 9 decimals). */
    units: z.string().regex(/^\d+(?:\.\d+)?$/).nullable(),
    price: z.number().positive().nullable(),
    /** The pesos a dollar amount was bought with, when stated. */
    clp_amount: z.number().positive().nullable(),
    /** Where a withdrawal's pesos went: a bank account, or the broker's own cash balance. */
    paid_to: z.enum(["bank", "broker_balance"]).nullable(),
    /** The account number a requested withdrawal is to be wired to, as printed. */
    destination_account: z.string().regex(/^\d+$/).nullable().optional(),
    /** The day the broker says it will pay a requested withdrawal. */
    due_on: z.iso.date().nullable().optional(),
    /** A split's share count after it (`units` is the count before). */
    units_after: z.string().regex(/^\d+(?:\.\d+)?$/).nullable().optional(),
    /**
     * The minute a withdrawal was requested, as the request or cancellation states it (Chile
     * wall clock with its offset). A cancellation names its request by goal, amount and this.
     */
    requested_at: z.iso.datetime({ offset: true }).nullable().optional(),
    /** Until when the request can still be cancelled, as stated. */
    cancel_until: z.iso.datetime({ offset: true }).nullable().optional(),
    /**
     * Whether a requested withdrawal's amount is final: false when the notification says the
     * paid amount may still vary with the fund's closing price («El monto final podría variar»).
     */
    amount_final: z.boolean().nullable().optional(),
    /** The broker's order number a cancellation prints. */
    order_number: z.string().regex(/^\d+$/).nullable().optional(),
    /** What a `goal_investment` bought, one entry per goal and fund. */
    allocations: z.array(goalAllocationSchema).min(1).nullable().optional(),
    /** Where a `goal_investment`'s pesos came from: a wire, the broker's peso balance, the State's APV bonus. */
    funded_from: z.enum(["deposit", "broker_balance", "state_bonus"]).nullable().optional(),
    /** The day the event happened, when the notification prints one (its own day otherwise). */
    executed_on: z.iso.date().nullable().optional(),
    /** The minute it happened, as printed: two notifications of one minute and the same allocations are one event. */
    executed_at: z.iso.datetime({ offset: true }).nullable().optional(),
    /** The APV régimen printed with `goal_name` («… APV-A»). */
    goal_apv_regime: z.enum(["a", "b"]).nullable().optional(),
    /** The goal a `goal_transfer`'s pesos went to. */
    to_goal_name: z.string().min(1).max(200).nullable().optional(),
    /** What a `portfolio_buy` bought, when the notification lists it; it adds up to `amount`. */
    portfolio: portfolioPurchaseSchema.nullable().optional(),
  })
  .strict();

export type BrokerNotification = z.infer<typeof brokerNotificationSchema>;

/**
 * A mail from the broker that the feeder's classifier fits to no template, money or not: a new
 * template, or a mail nobody has looked at yet. The server counts them by subject pattern
 * (`unrecognised_templates` of the details), which the feeder lists in the broker's one notice.
 */
/** The longest preview an unclassified mail carries. */
export const UNCLASSIFIED_SNIPPET_MAX = 2000;

export const unclassifiedBrokerMailSchema = z
  .object({
    message_id: z.string().min(1).max(512),
    occurred_at: z.iso.datetime({ offset: true }),
    subject: z.string().min(1).max(512),
    /** The mail's preview as the feeder read it (null: none). */
    snippet: z.string().min(1).max(UNCLASSIFIED_SNIPPET_MAX).nullable(),
    /** The subject names money or a trade (an amount, «vendiste», «acciones», …): a missed movement is likely. */
    money_words: z.boolean(),
  })
  .strict();

export type UnclassifiedBrokerMail = z.infer<typeof unclassifiedBrokerMailSchema>;

/** The most listings one name lookup carries. */
export const FUND_NAME_LISTINGS_MAX = 40;

/**
 * What a public symbol lookup answered for the company or fund name of a trade that states no ticker:
 * every US-listed share or fund it found and, where exactly one prints that name
 * (`formats/securityName.ts`), what that listing traded at on the trades' days. Facts only: the server
 * decides whether they settle which listing the name is (`brokerFundNames.ts`).
 */
export const brokerFundNameLookupSchema = z
  .object({
    /** The name as the notification prints it. */
    name: z.string().min(1).max(200),
    looked_up_at: z.iso.datetime({ offset: true }),
    result: z.discriminatedUnion("status", [
      z
        .object({
          status: z.literal("answered"),
          /** False when the lookup may have found more than it returned, or found a line it cannot judge. */
          complete: z.boolean(),
          listings: z
            .array(
              z
                .object({
                  symbol: z.string().regex(/^[A-Z0-9][A-Z0-9.\-]{0,14}$/),
                  /** What it prints as its name, the full one first. */
                  names: z.array(z.string().min(1).max(300)).max(4),
                  exchange: z.string().min(1).max(40),
                  /** Listed on a US exchange, or only quoted over the counter. */
                  venue: z.enum(["us_exchange", "us_otc"]),
                })
                .strict()
            )
            .max(FUND_NAME_LISTINGS_MAX),
          /** The matching listing's days, in New York, at the prices of the day itself (later splits undone). */
          traded: z
            .object({
              symbol: z.string().min(1).max(15),
              currency: currencyCodeSchema.nullable(),
              days: z.array(z.object({ day: z.iso.date(), low: z.number().positive(), high: z.number().positive() }).strict()),
            })
            .strict()
            .nullable(),
        })
        .strict(),
      z.object({ status: z.literal("failed"), error: z.string().min(1).max(500) }).strict(),
    ]),
  })
  .strict();

export type BrokerFundNameLookup = z.infer<typeof brokerFundNameLookupSchema>;

/**
 * Every money notification a broker has sent that the feeder still holds — the whole set each
 * time, not only new ones: the server books what is complete and not yet in the ledger, so a
 * notification that could not be booked yet (its bank leg not imported, an unknown fund) is
 * retried simply by being sent again. A dry run (the envelope's `dry_run`) plans and reports without writing.
 */
export const brokerNotificationsKind = defineIngestKind({
  kind: "broker.notifications",
  schema_version: 3,
  description: "A broker's money notifications (every one the feeder holds).",
  ref: "read",
  payload: z
    .object({
      broker: z.enum(["fintual", "racional"]),
      notifications: z.array(brokerNotificationSchema),
      /**
       * Every staged mail of the broker the feeder could not classify (the whole set each send,
       * like `notifications`). Optional: an older feeder sends none, and then the details carry
       * no `unrecognised_templates`.
       */
      unclassified: z.array(unclassifiedBrokerMailSchema).optional(),
      /** Lookups of the names an earlier send's plan asked for (`unknown_fund.lookup_due`). */
      fund_name_lookups: z.array(brokerFundNameLookupSchema).min(1).optional(),
    })
    .strict()
    .refine((p) => new Set(p.notifications.map((n) => n.message_id)).size === p.notifications.length, {
      message: "message_id must be unique within a payload",
    })
    .refine((p) => p.unclassified == null || new Set(p.unclassified.map((n) => n.message_id)).size === p.unclassified.length, {
      message: "unclassified message_id must be unique within a payload",
    }),
});

export type BrokerNotificationsPayload = z.infer<typeof brokerNotificationsKind.payload>;

/** One planned movement, as the feeder prints it. */
export type BrokerNotificationPlanRow = {
  occurred_on: string;
  kind: BrokerNotification["kind"];
  amount: number;
  currency: "clp" | "usd"; // convention-ok: Racional and Fintual hold broker cash in pesos and dollars only
  /** `from → to` account ids, `→ account` for a row of one account, null when nothing names one yet. */
  legs: string | null;
  units: string | null;
  /** new | synthesized | promoted | creates_account | duplicate | manual | conflict */
  state: string;
  detail: string | null;
  /**
   * Why a `manual` row cannot be placed, when it is one of the typed refusals: the mail is fine,
   * stays staged and books by itself once the install has what it lacks.
   * `position_history_missing`: a split of shares no account holds, or of more than the ledger holds yet (bought before the first
   * document on file; a dividend or a sale of such shares is booked and its position created). `undeclared_account`: it names an account the install
   * does not have and no mail can create (the bank account a deposit left). `goal_name_ambiguous`: it names a Fintual
   * goal by a name two accounts carry. `goal_name_unconfirmed`: by one that may be another name of a tracked goal, until the
   * person says whose it is. `checking_line_ambiguous`: a deposit that checking lists, where amount and day
   * cannot say which of several lines (or of several mails) is which. `fund_name_unanswered`: a trade of a company
   * name no ticker is on file for: looked up, and asked in the app if that settles nothing. `fund_name_contradicted`: the broker prints that name beside another
   * ticker than the one on file. `portfolio_shares_unstated`: a managed portfolio's purchase, whose mail states a fund's
   * pesos and not its shares, until the portfolio's liquidation proves them: it has a notice of its own. The first two wait for the install
   * ({@link BROKER_PLAN_WAITING_CODES}); the others, and a `manual` row with no code, need a person.
   */
  code?: "position_history_missing" | "undeclared_account" | "goal_name_ambiguous" | "goal_name_unconfirmed" | "checking_line_ambiguous" | "fund_name_unanswered" | "fund_name_contradicted" | "portfolio_shares_unstated";
  /** A buy or sale whose fund name no ticker is known for. `lookup_due`: the feeder looks the name up and sends again. */
  unknown_fund?: { name: string; price: number | null; lookup_due?: boolean } | null;
};

/** The refusals that end by themselves once the install has what the mail needs: nobody is asked to act on them. */
export const BROKER_PLAN_WAITING_CODES: readonly NonNullable<BrokerNotificationPlanRow["code"]>[] = ["position_history_missing", "undeclared_account"];

/** The refusals a person ends by answering in the app: the mails are sent again until then, since nothing tells the feeder. */
export const BROKER_PLAN_ANSWERED_CODES: readonly NonNullable<BrokerNotificationPlanRow["code"]>[] = ["fund_name_unanswered", "fund_name_contradicted"];

/** `details` of an applied `broker.notifications`. */
export type BrokerNotificationsApplyDetails = {
  broker: "fintual" | "racional";
  planned: BrokerNotificationPlanRow[];
  written: number;
  /** Notifications the server cannot book (no amount stated) and no crawl answers. */
  incomplete: { occurred_at: string; kind: string; subject: string }[];
  /** Notifications another one's movement stands for: a repeated mail, an announcement of an investment on file, a deposit whose amount its investment states. */
  covered?: { occurred_at: string; kind: string; subject: string }[];
  /** Racional only: whether a browser crawl must answer a notification. */
  fetch: { needed: boolean; reasons: string[]; nudges: number; answered: number } | null;
  /** Fintual only: retiros synthesized from a mail whose bank credit never appeared. */
  overdue_synthetic_retiros: { movement_id: number; paid_on: string; amount_clp: number; deadline: string | null }[];
  /** Fintual only: requested dollar withdrawals and the wires that paid them. */
  usd_withdrawals: IncomingWireBookingReport | null;
  /** Broker cash accounts this send created, each from the first notification that states it (absent when none). */
  accounts_created?: { name: string; import_key: string; account_id: number }[];
  /** Names whose ticker this send's lookups settled (absent when none). */
  fund_names_resolved?: { name: string; symbol: string }[];
  /** Fintual only: a trade waits for its name's ticker and the broker's own list (`broker.listed_trades`) was not read since: the feeder reads it. */
  listed_trades_wanted?: true;
  /** Fintual only: movements stamped with their mail's send time (`movement_event_times`). */
  event_times_stamped?: number;
  /** Fintual only: money requested and not landed yet (`pending_arrivals`). */
  pending_arrivals?: PendingArrivalsApplyReport | null;
  /**
   * The payload's unclassified mails counted by subject pattern, the most mails first (absent when
   * the payload carried no list): what no template reads, for the broker's one notice.
   */
  unrecognised_templates?: UnrecognisedBrokerTemplate[];
  /**
   * The broker's positions whose shares start before their first document on file, as they stand
   * after this send (absent when none): recorded states, never a failure. `implied_units`: the
   * shares a sale proves were held and no purchase states.
   */
  position_openings?: { account_id: number; known_from_day: string | null; implied_units: number | null }[];
  /**
   * The broker's cash accounts that spent money no document on file brought in, as they stand after
   * this send (absent when none): recorded states, never a failure. `implied_amount`: the least the
   * documents prove was held before, in the account's currency (null once a read or a person states it).
   */
  cash_openings?: { account_id: number; currency: string; first_day: string; implied_amount: number | null }[];
};

/** Unclassified mails of one subject pattern (the subject with its numbers, dates and quoted text taken out). */
export type UnrecognisedBrokerTemplate = {
  pattern: string;
  count: number;
  /** One of them names money or a trade in its subject: a movement template may be missing. */
  money_words: boolean;
  /** The Chile day of the newest of them. */
  latest_on: string;
};
