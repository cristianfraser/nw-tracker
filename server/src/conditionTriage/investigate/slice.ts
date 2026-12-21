/**
 * The slice of one condition (docs/condition-triage-plan.md §2.3): the rows its check depends on,
 * read from the database `db.ts` opened — the real work copy, or a synthetic reproduction. It never
 * leaves the machine: the model sees the bundle built from a reproduction's slice (`bundle.ts`).
 *
 * Every figure the check and the hypotheses read is in the slice, the family's judge included, so
 * the hypotheses (`explain.ts`) and the verdict signature (`signature.ts`) are pure functions of it.
 * The broker families cut their slices with the helpers here (`families/brokerHolding.ts`,
 * `families/brokerBalance.ts`); `cutSlice` in `families/index.ts` picks the key's family.
 */
import type { CashCheckedBroker } from "nw-tracker-contracts";
import { chileWallClockAt } from "../../chileDate.js";
import { db } from "../../db.js";
import { minorAmountSql } from "../../moneySql.js";
import { latestBrokerListCompares, type BrokerListProblem } from "../brokerListCompares.js";

export type Broker = CashCheckedBroker;

/**
 * What an account is to the condition: the broker's cash, the stock judged, another cash account a
 * trade of the stock settled on (or a bank account's counterpart), the bank account judged, the card judged.
 */
export type SliceAccountRole = "broker_cash" | "stock" | "other_cash" | "bank_cash" | "card";

export type SliceAccount = { id: number; role: SliceAccountRole; name: string; ticker: string | null; group_slug: string };

export type SliceMovement = {
  id: number;
  occurred_on: string;
  flow_kind: string | null;
  /** The judged account's own figure: shares for a holding (signed for the stock), its cash for a balance (signed for the cash). */
  effect: number;
  amount: number;
  currency: string;
  counter_amount: number | null;
  counter_currency: string | null;
  units_delta: number | null;
  /** The row's legs, by role (null: no leg there). */
  from_role: SliceAccountRole | null;
  to_role: SliceAccountRole | null;
  account_role: SliceAccountRole | null;
  note: string | null;
  /** A split: the shares held across every broker the day before (its ratio = (held + effect) ÷ held). */
  held_before: number | null;
};

export type SliceRead = {
  id: number;
  read_at: string;
  /** The read's Chile day. */
  day: string;
  /** What the broker or bank stated: shares, cash, or the cupo used. */
  stated: number;
  /** The app's figure the check stored beside it (0 when the check could not compare). */
  app: number;
  diff: number;
  /** `indeterminate`: the bank cupo check could not compare (the feed states another close). */
  status: "ok" | "mismatch" | "indeterminate";
  streak: number;
  list_compared_at: string | null;
};

export type SliceListProblem = { compare_id: number; read_at: string; problem: BrokerListProblem };

type SliceCommon = {
  key: string;
  /** How many days before the last agreeing read the movements start (30, or 90 when widened). */
  window_days: number;
  since: string;
  accounts: SliceAccount[];
  movements: SliceMovement[];
  /** Oldest first; the newest is the read the condition stands on. */
  reads: SliceRead[];
  last_ok_read_at: string | null;
  list_problems: SliceListProblem[];
  /** The family's judge on the ledger as it stands: app − broker, and whether that is within the check's tolerance. */
  diff: number;
  within_tolerance: boolean;
  /** Two figures closer than this are equal (the check's own tolerance). */
  tolerance: number;
};

export type HoldingSlice = SliceCommon & {
  family: "broker-holding:";
  broker: Broker;
  symbol: string;
  /** The stock account (null: no account holds the symbol at the broker). */
  holder: number | null;
  /** The holder's shares at this broker the day before `since`. */
  opening_units: number;
  /** broker ÷ app as a whole ratio when the newest read is one (a split not recorded?), else null. */
  split_ratio: number | null;
};

export type BalanceSlice = SliceCommon & {
  family: "broker-balance:";
  broker: Broker;
  account: number;
  currency: string;
  /** The account's cash the day before `since`. */
  opening_cash: number;
  /** Withdrawals the broker took whose wire is not booked yet (gross, in the account's currency). */
  open_withdrawals: number[];
};

/** `bank-balance:<account>:<currency>`: a bank account's stated balance against its ledger (`families/bankBalance.ts`). No list problems. */
export type BankBalanceSlice = SliceCommon & {
  family: "bank-balance:";
  /** The bank, by its issuer slug (a public name, never the account number). */
  issuer: string;
  account: number;
  currency: string;
  /** The account's ledger balance the day before `since`. */
  opening_cash: number;
};

/**
 * `bank-cupo:<account>:<currency>`: the bank's «cupo utilizado» against what the app says the card
 * owes in that currency (`families/bankCupo.ts`). Movements are the open cycle's lines in the
 * currency (`flow_kind` = the line's stored kind, `note` = its merchant); no list problems.
 */
export type BankCupoSlice = SliceCommon & {
  family: "bank-cupo:";
  /** The card's issuer, by its slug. */
  issuer: string;
  account: number;
  currency: string;
  /** The newest verdict's terms in the currency: the closed bill and the plan cuotas not billed yet. */
  terms: { facturado: number; installment_remainder: number; open_cycle_lines: number };
  /** `terms.facturado + terms.installment_remainder`: what the card owes before its open lines. */
  opening_cash: number;
};

export type ConditionSlice = HoldingSlice | BalanceSlice | BankBalanceSlice | BankCupoSlice;

export type Row = {
  id: number;
  occurred_on: string;
  account_id: number | null;
  from_account_id: number | null;
  to_account_id: number | null;
  amount: number;
  currency: string;
  counter_amount: number | null;
  counter_currency: string | null;
  units_delta: number | null;
  counter_units_delta: number | null;
  flow_kind: string | null;
  note: string | null;
};

export const ROW_SQL = `SELECT id, occurred_on, account_id, from_account_id, to_account_id, ${minorAmountSql("amount_minor", "currency")} AS amount, currency,
       ${minorAmountSql("counter_amount_minor", "counter_currency")} AS counter_amount, counter_currency, units_delta, counter_units_delta, flow_kind, note
  FROM movements`;

export function sliceAccount(id: number, role: SliceAccountRole): SliceAccount {
  const r = db
    .prepare(`SELECT a.name, a.equity_ticker AS ticker, g.slug FROM accounts a JOIN asset_groups g ON g.id = a.asset_group_id WHERE a.id = ?`)
    .get(id) as { name: string; ticker: string | null; slug: string } | undefined;
  if (!r) throw new Error(`slice: account ${id} does not exist`);
  return { id, role, name: r.name, ticker: r.ticker, group_slug: r.slug };
}

export function chileDay(iso: string): string {
  return chileWallClockAt(new Date(iso)).ymd;
}

/** The listed problems of the broker's compares since the last agreeing read (all kept compares when none agreed). */
export function listProblemsSince(broker: Broker, lastOkReadAt: string | null, keep: (p: BrokerListProblem) => boolean): SliceListProblem[] {
  const after = lastOkReadAt == null ? Number.NEGATIVE_INFINITY : Date.parse(lastOkReadAt);
  return latestBrokerListCompares(broker, 50)
    .filter((c) => Date.parse(c.read_at) >= after)
    .reverse()
    .flatMap((c) => c.problems.filter(keep).map((problem) => ({ compare_id: c.id, read_at: c.read_at, problem })));
}

export function roleOf(id: number | null, roles: Map<number, SliceAccountRole>): SliceAccountRole | null {
  if (id == null) return null;
  const role = roles.get(id);
  if (role == null) throw new Error(`slice: account ${id} has no role in the slice`);
  return role;
}
