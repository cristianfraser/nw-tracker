/**
 * What every broker importer needs to know about a broker, in one place: where its cash and its
 * holdings live, how a deposit announced by its mail is planned against checking, and how far a
 * printed dividend may sit from the ledger row it describes. The Fintual and Racional importers
 * (`fintualEmailImport`, `racionalEmailImport`, `racionalMovementsImport`,
 * `brokerDividendStatementApply`, `brokerNotificationsApply`, `brokerSplitNotifications`) read the
 * broker through it and share the two rules written once below: {@link planDepositFromMail} and
 * {@link pairDividendPayout}. A new broker is a new adapter.
 */
import { minorAmountSql } from "./moneySql.js";
import { daysBetweenIso, type BrokerNotificationPlanRow, type CashCheckedBroker } from "nw-tracker-contracts";
import { accountIdForEquityTicker, accountsWithEquityTicker } from "./accountEquityTicker.js";
import type { BrokerSlug } from "./brokerSlug.js";
import { chileCalendarAddDays } from "./chileDate.js";
import { checkingAccountId } from "./checkingCartolaImport.js";
import { AccountNotFoundError, accountWithRole } from "./accountRoles.js";
import { db } from "./db.js";
import type { LedgerCandidate } from "./matching/ledgerClaims.js";
import { MATCH_WINDOWS } from "./matching/windows.js";
import { nextChileBankDayYmd } from "./marketHolidays.js";

/**
 * The settlement skew between a broker's document and the ledger, in days: mails carry the
 * payment date, the certificado the accrual or settlement date, a reinvested dividend its DRIP
 * day, a retiro's wire the bank's posting day — up to five days apart. The one window every
 * Fintual match uses (mail vs certificado, dividend details, retiro pairing, cert reconcile).
 */
export const BROKER_SETTLEMENT_WINDOW_DAYS = MATCH_WINDOWS.broker_settlement.daysAfter;

/** Money amounts compared to the cent (pesos and dollars alike). */
const AMOUNT_TOLERANCE = 0.005;

export type { BrokerSlug };
export type BrokerCurrency = "clp" | "usd"; // convention-ok: Fintual and Racional hold broker cash in pesos and dollars only

/** A broker's cash account in a currency: the account holding `broker_cash` `<broker>|<currency>`. */
function brokerCashAccountId(broker: BrokerSlug, currency: BrokerCurrency): number {
  return accountWithRole("broker_cash", `${broker}|${currency}`);
}

/**
 * A broker's cash account in any currency, by its declared role (`broker_cash`
 * `<broker>|<currency>`); throws when the broker holds no cash account in it.
 */
export function brokerCashAccountIdIn(broker: CashCheckedBroker, currency: string): number {
  return accountWithRole("broker_cash", `${broker}|${currency}`);
}

/* ------------------------------------- Fintual ------------------------------------- */

export function fintualUsdAccountId(): number {
  return brokerCashAccountId("fintual", "usd");
}

/** «Fintual CLP», the Efectivo account holding Fintual's peso balance (a retiro left in Fintual). */
export function fintualClpBalanceAccountId(): number {
  return brokerCashAccountId("fintual", "clp");
}

/* ------------------------------------- Racional ------------------------------------ */

export function racionalCashAccountId(currency: BrokerCurrency): number {
  return brokerCashAccountId("racional", currency);
}

/**
 * The account holding a ticker as Racional prints it. Racional lists a Chilean instrument by its
 * bare Bolsa symbol («CFIETFIPSA»), while the app keys the account on the provider's symbol
 * (`CFIETFIPSA.SN`): the exact ticker, or the account whose registered instrument shows that
 * display symbol (`market_symbols.display_symbol`) — exactly one, never both.
 */
export function racionalEquityAccountId(ticker: string): number {
  const symbol = String(ticker ?? "").trim().toUpperCase();
  const exact = accountsWithEquityTicker(symbol);
  const byDisplay = (
    db
      .prepare(
        `SELECT a.id FROM accounts a JOIN market_symbols m ON m.ticker = upper(trim(a.equity_ticker))
         WHERE m.display_symbol = ? AND m.ticker <> ? ORDER BY a.id`
      )
      .all(symbol, symbol) as { id: number }[]
  ).map((r) => r.id);
  if (exact.length + byDisplay.length !== 1) {
    // None is absence (`accountOrNull`); several is ambiguity and stays a plain error.
    throw new (exact.length + byDisplay.length === 0 ? AccountNotFoundError : Error)(
      `Expected exactly one account with equity_ticker "${symbol}" or a registered instrument displayed as "${symbol}", found ${exact.length + byDisplay.length}. ` +
        `Create the position in the panel first (it sets accounts.equity_ticker).`
    );
  }
  return (exact[0] ?? byDisplay[0])!;
}

/* -------------------------------------- adapter ------------------------------------ */

export type BrokerAdapter = {
  broker: BrokerSlug;
  /** The name the reports print («Fintual USD»). */
  label: string;
  /** The broker's cash account in a currency; throws when it does not exist. */
  cashAccountId(currency: BrokerCurrency): number;
  /** The one account holding the ticker as the broker prints it; throws otherwise. */
  equityAccountId(ticker: string): number;
  /** How far a printed dividend may sit from its `dividend_payout` row, in days either way. */
  dividendPairingWindowDays: number;
  /** A deposit mail: where the ledger may already hold it (see {@link planDepositFromMail}). */
  depositFromMail: {
    /**
     * Days before the mail a checking → broker transfer of the same pesos is this deposit (written
     * from the bank's own receipt first); null when the importer dedupes it on its own.
     */
    duplicateLeadDays: number | null;
    /** The last day a plain checking line dated after the mail may be this deposit (the bank's posting day). */
    debitWindowEnd(occurredOn: string): string;
  };
};

const ADAPTERS: Record<BrokerSlug, BrokerAdapter> = {
  fintual: {
    broker: "fintual",
    label: "Fintual",
    cashAccountId: (currency) => (currency === "usd" ? fintualUsdAccountId() : fintualClpBalanceAccountId()), // convention-ok: Fintual and Racional hold broker cash in pesos and dollars only
    // Among several holders of a ticker, the one trading against Fintual's dollar wallet.
    equityAccountId: (ticker) => accountIdForEquityTicker(ticker, { brokerCashAccountId: fintualUsdAccountId() }),
    dividendPairingWindowDays: BROKER_SETTLEMENT_WINDOW_DAYS,
    depositFromMail: {
      duplicateLeadDays: null,
      debitWindowEnd: (occurredOn) => chileCalendarAddDays(occurredOn, BROKER_SETTLEMENT_WINDOW_DAYS),
    },
  },
  racional: {
    broker: "racional",
    label: "Racional",
    cashAccountId: racionalCashAccountId,
    equityAccountId: racionalEquityAccountId,
    // The crawl and the mail path both date rows on the Chile day: the window only absorbs a UTC
    // evening credit.
    dividendPairingWindowDays: 2,
    depositFromMail: {
      // Santander mails its receipt the moment the wire leaves, Racional its mail once the money
      // is credited, which can be the next business day.
      duplicateLeadDays: 5,
      // The bank feed may list the debit before the mail lands (mail lagging a day).
      debitWindowEnd: (occurredOn) => {
        const nextBiz = nextChileBankDayYmd(occurredOn);
        return nextChileBankDayYmd(nextBiz ?? occurredOn) ?? occurredOn;
      },
    },
  },
};

export function brokerAdapter(broker: BrokerSlug): BrokerAdapter {
  return ADAPTERS[broker];
}

/* ---------------------------------- deposit from mail ------------------------------- */

export type DepositFromMailPlan = {
  from_account_id: number | null;
  to_account_id: number | null;
  /**
   * Transfers of the same pesos within the adapter's lead days that this deposit may already be.
   * Which one it is, if any, is decided across the whole batch (`claimLedgerRows`): one transfer
   * stands for one mail, so a second deposit of the same pesos days later is not its duplicate.
   */
  ledger_candidates: LedgerCandidate[];
  /** The last day a plain checking line of the same pesos may be this deposit (`brokerDepositCheckingLines.ts`). */
  checking_line_window_end: string;
  /** Why the row waits when the install lacks an account the deposit needs. */
  requires_manual: string | null;
  code?: "undeclared_account";
};

const stmtRecentCheckingTransfers = db.prepare(
  `SELECT id, ${minorAmountSql("amount_minor", "currency")} AS amount, occurred_on FROM movements
   WHERE occurred_on BETWEEN ? AND ? AND from_account_id = ? AND to_account_id = ? AND currency = ?`
);

/** The resolved account, or null when the resolver found none; several accounts or any other error propagate. */
export function accountOrNull(resolve: () => number): number | null {
  try {
    return resolve();
  } catch (e) {
    if (e instanceof AccountNotFoundError) return null;
    throw e;
  }
}

/**
 * A broker's «your deposit arrived» mail: a checking → broker-pesos transfer. Already in the
 * ledger when a transfer of the same pesos sits within the adapter's lead days (a re-sent mail, or
 * the wire written from the bank's receipt). A plain line checking already lists for the debit is
 * that same money: the batch matches the two one to one and the line becomes the transfer
 * (`brokerDepositCheckingLines.ts`), never a second row. With neither on file the transfer is
 * written from the mail, and the bank's own listing of the debit later dedupes against its
 * checking leg (`superseded_by_transfer`) and brings its posting day. With no checking account on
 * file the row waits (`undeclared_account`): the mail cannot say which account the money left.
 */
export function planDepositFromMail(adapter: BrokerAdapter, occurredOn: string, amount: number): DepositFromMailPlan {
  const plan: DepositFromMailPlan = {
    from_account_id: null,
    to_account_id: null,
    ledger_candidates: [],
    checking_line_window_end: adapter.depositFromMail.debitWindowEnd(occurredOn),
    requires_manual: null,
  };
  const checking = accountOrNull(() => checkingAccountId());
  const brokerClp = accountOrNull(() => adapter.cashAccountId("clp"));
  if (checking == null) {
    return { ...plan, code: "undeclared_account", requires_manual: "no checking account on file for the deposit to have left: it waits for that account's statements" };
  }
  if (brokerClp == null) return { ...plan, requires_manual: `${adapter.label} CLP account not found` };
  plan.from_account_id = checking;
  plan.to_account_id = brokerClp;
  const lead = adapter.depositFromMail.duplicateLeadDays;
  if (lead != null) {
    plan.ledger_candidates = (
      stmtRecentCheckingTransfers.all(chileCalendarAddDays(occurredOn, -lead), occurredOn, checking, brokerClp, "clp") as {
        id: number;
        amount: number;
        occurred_on: string;
      }[]
    )
      .filter((r) => Math.abs(Number(r.amount) - amount) <= AMOUNT_TOLERANCE)
      .map((r) => ({ id: r.id, distance: Math.abs(daysBetweenIso(occurredOn, r.occurred_on)) }));
  }
  return plan;
}

/* ----------------------------------- dividend pairing ------------------------------- */

const stmtDividendPayouts = db.prepare(
  `SELECT id, ${minorAmountSql("amount_minor", "currency")} AS amount, occurred_on FROM movements
   WHERE from_account_id = ? AND to_account_id = ? AND currency = 'usd'
     AND flow_kind = 'dividend_payout'
     AND occurred_on BETWEEN ? AND ?
   ORDER BY occurred_on, id`
);

const stmtDividendPayoutsAnyAccount = db.prepare(
  `SELECT id, from_account_id, ${minorAmountSql("amount_minor", "currency")} AS amount, occurred_on FROM movements
   WHERE currency = 'usd' AND flow_kind = 'dividend_payout'
     AND (to_account_id = @brokerUsdId OR from_account_id IN (SELECT value FROM json_each(@holderIds)))
     AND occurred_on BETWEEN @from AND @to
   ORDER BY occurred_on, id`
);

/**
 * The `dividend_payout` rows a printed dividend with no row of its own may be booked as: the same net
 * in the pairing window, from another account into the broker's dollars (the ticker is spelled
 * otherwise in the ledger) or from its holder into another cash account. `explained`: accounts whose
 * own dividend of that net and those days the same document prints, so their row is not this one.
 */
export function dividendPayoutsElsewhere(
  adapter: BrokerAdapter,
  p: { ymd: string; net: number; holderIds: readonly number[]; brokerUsdId: number | null; amountTolerance: number; explained: ReadonlySet<number> }
): { id: number; occurred_on: string }[] {
  const window = adapter.dividendPairingWindowDays;
  const rows = stmtDividendPayoutsAnyAccount.all({
    brokerUsdId: p.brokerUsdId,
    holderIds: JSON.stringify(p.holderIds),
    from: chileCalendarAddDays(p.ymd, -window),
    to: chileCalendarAddDays(p.ymd, window),
  }) as { id: number; from_account_id: number; amount: number; occurred_on: string }[];
  return rows.filter((r) => Math.abs(Number(r.amount) - p.net) <= p.amountTolerance && !p.explained.has(r.from_account_id));
}

/**
 * Pair a dividend a broker printed (its net credit, on its day) with the ledger's
 * `dividend_payout` row: holder → broker dollars, the net to the cent, on the printed day or
 * within the adapter's window of it (the same day first). Exactly one match is the movement;
 * none or several is a conflict — a dividend the broker paid that the ledger lacks, or two rows
 * claiming it. `no_row` says this holder has no dividend at all in the window (rather than one that
 * disagrees); the ledger may still hold it under another account ({@link dividendPayoutsElsewhere}).
 */
export function pairDividendPayout(
  adapter: BrokerAdapter,
  p: {
    symbol: string;
    ymd: string;
    net: number;
    holderId: number;
    brokerUsdId: number;
    /** A document's amounts each rounded to the cent may land one cent off the ledger's net. */
    amountTolerance?: number;
    /** How the conflict names the printed figure («the document prints net», «Racional credited»). */
    printedAs: string;
  }
): { movement_id: number; conflict: null } | { movement_id: null; conflict: string; no_row: boolean } {
  const window = adapter.dividendPairingWindowDays;
  const rows = stmtDividendPayouts.all(
    p.holderId,
    p.brokerUsdId,
    chileCalendarAddDays(p.ymd, -window),
    chileCalendarAddDays(p.ymd, window)
  ) as { id: number; amount: number; occurred_on: string }[];
  const tolerance = p.amountTolerance ?? AMOUNT_TOLERANCE;
  const byAmount = rows.filter((r) => Math.abs(Number(r.amount) - p.net) <= tolerance);
  const sameDay = byAmount.filter((r) => r.occurred_on === p.ymd);
  const candidates = sameDay.length > 0 ? sameDay : byAmount;
  if (candidates.length === 0) {
    return {
      movement_id: null,
      no_row: rows.length === 0,
      conflict:
        rows.length === 0
          ? `no dividend_payout of ${p.symbol} → ${adapter.label} USD in the ledger within ±${window} days of ${p.ymd}`
          : `ledger dividend(s) of ${p.symbol} near ${p.ymd} read ${rows
              .map((r) => `${r.amount} (movement ${r.id}, ${r.occurred_on})`)
              .join(", ")} but ${p.printedAs} ${p.net} — reconcile before importing`,
    };
  }
  if (candidates.length > 1) {
    return {
      movement_id: null,
      no_row: false,
      conflict: `several ledger dividends of ${p.symbol} match ${p.net} near ${p.ymd} (movements ${candidates.map((r) => r.id).join(", ")})`,
    };
  }
  return { movement_id: candidates[0]!.id, conflict: null };
}

/* ------------------------------------ plan rows ------------------------------------- */

/** The fields of a planned broker movement a report row reads (both brokers' planners share them). */
export type BrokerPlannedMovementView = {
  source: { kind: string };
  occurred_on: string;
  amount: number;
  currency: string;
  from_account_id: number | null;
  to_account_id: number | null;
  units_delta: string | null;
  counter_amount: number | null;
  duplicate_of: number | null;
  /** The rows on file that add up to it, when it is stored in parts (`duplicate_of` is the first). */
  duplicate_parts?: number[];
  requires_manual: string | null;
  create_account: { ticker: string; bucket_slug: string } | null;
  create_goal_account?: { name: string };
  /** A single-leg row's account. */
  account_id?: number | null;
  /** The typed refusal of a row left for later (`BrokerNotificationPlanRow.code`). */
  code?: BrokerNotificationPlanRow["code"];
  synthesized?: boolean;
  promote_movement_id?: number;
  promote_goal_row?: boolean;
  promote_split?: { id: number }[];
  unknown_fund?: BrokerNotificationPlanRow["unknown_fund"];
};

function legs(from: number | null, to: number | null): string | null {
  return from != null || to != null ? `${from ?? "?"} → ${to ?? "?"}` : null;
}

/** One planned movement as the `broker.notifications` report shows it. */
export function brokerPlanRow(p: BrokerPlannedMovementView): BrokerNotificationPlanRow {
  const state =
    p.duplicate_of != null
      ? "duplicate"
      : p.requires_manual != null
        ? "manual"
        : p.create_account || p.create_goal_account
          ? "creates_account"
          : p.synthesized
            ? "synthesized"
            : p.promote_movement_id != null || p.promote_split != null
              ? "promoted"
              : "new";
  const detail =
    p.duplicate_of != null
      ? `already in the ledger as movement${(p.duplicate_parts?.length ?? 1) > 1 ? "s" : ""} ${(p.duplicate_parts ?? [p.duplicate_of]).join(", ")}`
      : p.requires_manual ??
        (p.synthesized
          ? "synthesized from the mail; the bank's listing of the credit will dedupe as superseded_by_transfer"
          : p.promote_movement_id != null
            ? `${p.promote_goal_row ? "the goal's own row" : "checking line"} ${p.promote_movement_id} becomes the transfer`
          : p.promote_split != null
            ? `checking lines ${p.promote_split.map((c) => c.id).join(", ")} become transfers`
            : p.create_account
              ? `creates the ${p.create_account.ticker} position in ${p.create_account.bucket_slug}`
              : p.create_goal_account
                ? `creates the account of the goal «${p.create_goal_account.name}», known only by this name until Fintual's signed-in read lists it`
              : p.counter_amount != null
                ? `US$${p.counter_amount} counter leg`
                : null);
  return {
    occurred_on: p.occurred_on,
    kind: p.source.kind as BrokerNotificationPlanRow["kind"],
    amount: p.amount,
    currency: p.currency as BrokerNotificationPlanRow["currency"],
    legs: legs(p.from_account_id, p.to_account_id) ?? (p.account_id != null ? `→ ${p.account_id}` : null),
    units: p.units_delta,
    state,
    detail,
    ...(p.requires_manual != null && p.code ? { code: p.code } : {}),
    ...(p.requires_manual != null && p.unknown_fund ? { unknown_fund: p.unknown_fund } : {}),
  };
}
