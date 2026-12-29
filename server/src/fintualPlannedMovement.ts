/** One ledger row a Fintual mail plans (`fintualEmailImport.ts`, `fintualGoalMails.ts`): what the apply writes, or why it does not. */
import type { SplitCredit } from "./fintualWithdrawalPairing.js";
import type { BrokerNotification, BrokerNotificationPlanRow } from "nw-tracker-contracts";
import type { BrokerPlanRefusalCode } from "./brokerAccountsFromMail.js";
import type { FlowArrival } from "./flows/flowFirstSeen.js";

export type FintualPlannedMovement = {
  /**
   * Existing checking line to turn into this transfer, instead of inserting a new row: the credit
   * of a withdrawal e-mail that found its bank leg, the debit of a deposit checking already lists.
   */
  promote_movement_id?: number;
  /**
   * `promote_movement_id` is a goal's own single-leg row, not a checking line: the certificado booked the
   * goal's end first, and the mail says the other end is the peso balance.
   */
  promote_goal_row?: boolean;
  /** The goal's row an automatic certificado import wrote for it: this row takes its place (`fintualCertificadoRows.ts`). */
  replaces_certificado_row?: number;
  /** The arrival mail whose pesos an investment from the balance spent. */
  funded_by?: string;
  /** `duplicate_of` is a single-leg row of the goal: nothing on file says where its pesos came from. */
  duplicate_is_single_leg?: boolean;
  /** The goal's own row that `promote_movement_id`, its bank line, takes the place of: the transfer is one row. */
  joins_goal_row?: number;
  /** A withdrawal the bank received as several credits of one day: each becomes a transfer with its share of the cuotas. */
  promote_split?: SplitCredit[];
  /** A retiro nothing on file stands for, before it is held to the bank's credits. */
  awaits_credit?: boolean;
  /** Its mail names no destination account: what a person is told when no single credit can be it. */
  destination_unstated?: string;
  /** The payment day its mail states, when the retiro takes its credit's day. */
  retiro_paid_on?: string;
  /**
   * Transfer written from the mail alone — the checking credit is not in the ledger yet (the
   * daily xlsx only arrives with the nightly bank session). Recorded in
   * `fintual_synthetic_retiro_transfers`; the checking importers skip the bank's later listing
   * as `superseded_by_transfer` and stamp it confirmed.
   */
  synthesized?: boolean;
  /** What the money had arrived as, when its transfer was taken back in this same send (`brokerLineRelease.ts`). */
  known_arrival?: FlowArrival;
  source: BrokerNotification;
  occurred_on: string;
  from_account_id: number | null;
  to_account_id: number | null;
  account_id: number | null;
  amount: number;
  currency: "clp" | "usd"; // convention-ok: Fintual's mails state pesos or dollars only
  /** The dollars of a peso → dollar conversion (`fx_exchange`); null otherwise. */
  counter_amount: number | null;
  counter_currency: "usd" | null;
  /**
   * A buy of a ticker no account holds yet: the apply creates the stock account first, in the
   * bucket the other Fintual stocks sit in (one account per ticker, whatever the broker). A
   * dividend or a sale of a ticker no account holds creates it too, as the leg the money comes
   * from (`leg`): its cash is a fact the mail states, and the shares no document states are
   * recorded as missing (`positionOpeningHoldings.ts`).
   */
  create_account: { ticker: string; bucket_slug: string; leg?: "from" } | null;
  /**
   * The goal a mail names when no account carries the name: created on apply (`fintualNamedGoals.ts`) as
   * the leg the money leaves, the one it goes to, or the account of a single-leg row.
   */
  create_goal_account?: { name: string; leg: "from" | "to" | "single"; apv_regime: "a" | "b" | null };
  units_delta: string | null;
  flow_kind: string | null;
  note: string;
  duplicate_of: number | null;
  /** The rows on file that add up to it, when it is stored in parts (`duplicate_of` is the first). */
  duplicate_parts?: number[];
  requires_manual: string | null;
  /** The typed refusal of a row left for later (`BrokerNotificationPlanRow.code`). */
  code?: BrokerPlanRefusalCode;
  /**
   * A row whose pesos left checking: the lines that may be it (`brokerDepositCheckingLines.ts`), and what
   * the row is when none is: the transfer as planned, the goal's inflow alone, or nothing.
   */
  checking_line?: { account_ids: readonly number[]; occurred_on: string; window_end: string; if_none: "as_planned" | "goal_alone" | "drop" };
  /** A goal's part of a deposit split over several: from the peso balance when the deposit's own row is booked, else on the goal alone. */
  split_deposit?: boolean;
  /** The goal a `goal_name_ambiguous` or `goal_name_unconfirmed` row could not place, when the mail names several. */
  refused_goal?: string;
  /** A buy or sale whose fund name no ticker is on file for (`BrokerNotificationPlanRow.unknown_fund`). */
  unknown_fund?: BrokerNotificationPlanRow["unknown_fund"];
};
