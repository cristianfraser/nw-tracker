/**
 * Fintual notifications (`broker.notifications`, read from Fintual's e-mails by ingest) →
 * ledger movements.
 *
 * Fintual is e-mail-only here: there is no scraper, and its notifications describe a movement
 * completely (the subject carries the amount AND the share count), so this replaces the manual
 * certificado download for keeping up to date. The certificado stays useful as the periodic
 * full reconcile — this is the incremental path.
 *
 * Shapes are copied from the DRIP rows already in the ledger, not invented: a dividend is a
 * transfer `<equity account> → Fintual USD` with no units, and its reinvestment is the reverse
 * carrying `units_delta`.
 *
 * **Dates**: e-mails carry the PAYMENT date — when cash and shares actually moved — while the
 * certificado dates a dividend at its accrual date, up to five days earlier. Duplicate
 * detection therefore matches within the same ±5-day window `fintualCertImport` uses, so an
 * e-mail-dated row and a certificado-dated one for the same event recognise each other.
 */
import { goalIdsByInvestmentName } from "./fintualCertV2.js";
import { ensureFintualNamedGoalAccount, fintualGoalAccountsNamed } from "./fintualNamedGoals.js";
import { minorAmountSql } from "./moneySql.js";
import { marketSymbol } from "./marketSymbols.js";
import { addDaysIso, daysBetweenIso } from "nw-tracker-contracts";
import { accountIdForEquityTicker, accountsWithEquityTicker, accountsWithEquityTickerAtBroker } from "./accountEquityTicker.js";
import { createPanelAccount } from "./createPanelAccount.js";
import { db } from "./db.js";
import { insertMovement } from "./movementWrites.js";
import { checkingAccountId } from "./checkingCartolaImport.js";
import type { BrokerPlanRefusalCode } from "./brokerAccountsFromMail.js";
import {
  accountOrNull,
  BROKER_SETTLEMENT_WINDOW_DAYS,
  brokerAdapter,
  fintualClpBalanceAccountId,
  fintualUsdAccountId,
  planDepositFromMail,
} from "./brokerAdapter.js";
import { bankDateMatchesTransferDate } from "./checkingTransferLegReconcile.js";
import { claimLedgerRows } from "./matching/ledgerClaims.js";
import { recordSyntheticRetiroTransfer } from "./fintualSyntheticRetiros.js";
import {
  findUnpairedBankCredit,
  promoteBankCreditToTransfer,
  retiroDestinationAccount,
} from "./fintualWithdrawalPairing.js";
import type { BrokerNotification } from "nw-tracker-contracts";
import { brokerNotificationIsBookable, notificationChileYmd } from "./brokerNotifications.js";
import { resettleOpenBankHistoryGaps } from "./bankHistoryGaps.js";
import { depositLinesAmbiguousReason, matchDepositCheckingLines, promoteCheckingLineToDeposit } from "./brokerDepositCheckingLines.js";
import { syntheticRetiroMovementIdForMessageId } from "./fintualSyntheticRetiros.js";
import { brokerSymbolForFundName, NEW_STOCK_BUCKET_SLUG, newStockBucketSlug } from "./brokerInstruments.js";

/** The window `fintualCertImport` uses too, for the same reason (`BROKER_SETTLEMENT_WINDOW_DAYS`). */
const EMAIL_MATCH_WINDOW_DAYS = BROKER_SETTLEMENT_WINDOW_DAYS;

/**
 * Fund name → ticker, for the buy e-mails.
 *
 * A purchase subject names the fund ("… acciones de State Street SPDR S&P 500 ETF Trust") while
 * a dividend subject names the ticker (the feeder sends the name as `fund_name`). Reinvestments
 * are resolved by pairing with their
 * dividend (below), which needs no table at all; this map covers the names known before
 * Fintual's positions were read. Any other name resolves to the symbol Fintual prints beside it in
 * its positions read (`broker_instruments`, `brokerInstruments.ts`; the read runs before the mail
 * import), else in its catalog (`broker_catalog_assets`, read monthly) when exactly one asset carries
 * it; a name none of them knows is reported rather than guessed: booking shares against the wrong
 * holding is not a recoverable mistake.
 */
const FUND_NAME_TICKERS: [RegExp, string][] = [
  [/State Street SPDR S&P 500 ETF Trust/i, "SPY"],
  [/Linde/i, "LIN"],
  [/Cameco/i, "CCJ"],
  [/ProShares.*Crude|OILK/i, "OILK"],
  [/Invesco PHLX Semiconductor ETF/i, "SOXQ"],
];

export function tickerFromFundName(fundName: string): string | null {
  for (const [re, ticker] of FUND_NAME_TICKERS) {
    if (re.test(fundName)) return ticker;
  }
  // The symbol Fintual itself prints beside that name: its positions read, else its catalog.
  return brokerSymbolForFundName("fintual", fundName);
}

/**
 * The Chile calendar day a mail landed on — the day Fintual booked the event. Mail timestamps
 * are UTC, and a 23:06 Chile mail (the 2026-09-17 LIN dividend) is already the next day in UTC.
 * Same rule as the Racional importer.
 */
const eventChileYmd = notificationChileYmd;

export type FintualPlannedMovement = {
  /**
   * Existing checking line to turn into this transfer, instead of inserting a new row: the credit
   * of a withdrawal e-mail that found its bank leg, the debit of a deposit checking already lists.
   */
  promote_movement_id?: number;
  /**
   * Transfer written from the mail alone — the checking credit is not in the ledger yet (the
   * daily xlsx only arrives with the nightly bank session). Recorded in
   * `fintual_synthetic_retiro_transfers`; the checking importers skip the bank's later listing
   * as `superseded_by_transfer` and stamp it confirmed.
   */
  synthesized?: boolean;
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
  /** The goal a withdrawal's mail names when no account carries the name: created on apply as its from-leg (`fintualNamedGoals.ts`). */
  create_goal_account?: { name: string };
  units_delta: string | null;
  flow_kind: string | null;
  note: string;
  duplicate_of: number | null;
  requires_manual: string | null;
  /** The typed refusal of a row left for later (`BrokerNotificationPlanRow.code`). */
  code?: BrokerPlanRefusalCode;
  /** A deposit: the last day a plain checking line dated after the mail may be it (`brokerDepositCheckingLines.ts`). */
  checking_line_window_end?: string;
  /** A buy or sale whose fund name `FUND_NAME_TICKERS` does not know: the feeder looks it up. */
  unknown_fund?: { name: string; price: number | null } | null;
};

/** Same band as the Racional conversion: a rate outside it is a misread mail, not a trade. */
const FX_SANITY_MIN_CLP_PER_USD = 300;
const FX_SANITY_MAX_CLP_PER_USD = 2000;


const findNearbyTransfers = db.prepare(
  `SELECT id, occurred_on, ${minorAmountSql("amount_minor", "currency")} AS amount, ${minorAmountSql("counter_amount_minor", "counter_currency")} AS counter_amount, counter_currency FROM movements
   WHERE from_account_id = ? AND to_account_id = ? AND currency = ?
     AND occurred_on BETWEEN ? AND ?`
);

/**
 * Resolve the instrument for a reinvestment by pairing it with its dividend.
 *
 * A DRIP is one dividend and one purchase of the SAME amount on the same day — that pairing is
 * what the existing ledger rows encode (`buy=10791` in their notes), and it identifies the
 * holding without needing to recognise the fund's marketing name.
 */
export function pairedDividendTicker(
  event: BrokerNotification,
  batch: readonly BrokerNotification[]
): string | null {
  if (event.kind !== "buy") return null;
  const day = eventChileYmd(event);
  const match = batch.find(
    (e) =>
      e.kind === "dividend" &&
      e.ticker != null &&
      e.amount != null &&
      event.amount != null &&
      Math.abs(e.amount - event.amount) < 0.005 &&
      eventChileYmd(e) === day
  );
  return match?.ticker ?? null;
}

/** The position a mail of a ticker no account holds creates (as its from-leg), or why it cannot be created. */
function positionToCreate(ticker: string): { create_account: { ticker: string; bucket_slug: string; leg: "from" } } | { requires_manual: string } {
  const bucket = newStockBucketSlug();
  if (!bucket) {
    return { requires_manual: `no account for ticker ${ticker} and no ${NEW_STOCK_BUCKET_SLUG} bucket to file it under — create the position in the panel first` };
  }
  if (marketSymbol(ticker) == null) {
    return { requires_manual: `ticker ${ticker} is not registered in market_symbols — run \`npm run register:market-symbols -w nw-tracker-server\`` };
  }
  return { create_account: { ticker, bucket_slug: bucket, leg: "from" } };
}

export function planFintualEmailMovement(
  event: BrokerNotification,
  batch: readonly BrokerNotification[]
): FintualPlannedMovement {
  const occurred_on = eventChileYmd(event);
  const base = {
    source: event,
    occurred_on,
    from_account_id: null as number | null,
    to_account_id: null as number | null,
    account_id: null as number | null,
    amount: event.amount ?? 0,
    currency: (event.currency ?? "usd") as "clp" | "usd", // convention-ok: Fintual's mails state pesos or dollars only
    counter_amount: null as number | null,
    counter_currency: null as "usd" | null,
    create_account: null as { ticker: string; bucket_slug: string } | null,
    units_delta: null as string | null,
    flow_kind: null as string | null,
    note: `Fintual · ${event.subject}`.slice(0, 300),
    duplicate_of: null as number | null,
    requires_manual: null as string | null,
  };

  switch (event.kind) {
    case "dividend": {
      if (!event.ticker) throw new Error(`Fintual dividend without a ticker: ${event.subject}`);
      const ticker = event.ticker;
      const dividendBase = { ...base, to_account_id: fintualUsdAccountId(), flow_kind: "dividend_payout" };
      // Two accounts may hold the ticker (a Roth IRA's SPY beside the brokerage's): the one
      // that trades against Fintual's dollar wallet is Fintual's.
      const holder = accountOrNull(() => accountIdForEquityTicker(ticker, { brokerCashAccountId: fintualUsdAccountId() }));
      // A dividend says the shares are held, never how many: its cash is booked on a position
      // created for it, whose missing shares are recorded (`positionOpeningHoldings.ts`).
      if (holder == null) return { ...dividendBase, ...positionToCreate(ticker) };
      return { ...dividendBase, from_account_id: holder };
    }
    case "buy": {
      // Order matters. The fund NAME is direct evidence of what was bought; the dividend
      // pairing is only an inference from "same amount, same day". They agree for an automatic
      // reinvestment — but if dividend reinvestment is switched off and that cash is spent on a
      // DIFFERENT instrument that happens to cost the same, the inference points at the wrong
      // holding. So name first, pairing only when the fund is unrecognised, and a disagreement
      // between the two is refused rather than resolved by precedence.
      const named = event.fund_name ? tickerFromFundName(event.fund_name) : null;
      const paired = pairedDividendTicker(event, batch);
      if (named && paired && named !== paired) {
        return {
          ...base,
          requires_manual:
            `"${event.subject}" names ${named} but pairs by amount with a ${paired} dividend — ` +
            `resolve which holding this bought before importing`,
        };
      }
      const ticker = event.ticker ?? named ?? paired;
      if (!ticker) {
        return {
          ...base,
          requires_manual: `cannot tell which holding "${event.subject}" is — neither Fintual's positions read nor its catalog names "${event.fund_name ?? "none stated"}" as one symbol (else add it to FUND_NAME_TICKERS)`,
          unknown_fund: event.fund_name ? { name: event.fund_name, price: event.price ?? null } : null,
        };
      }
      const buyBase = { ...base, from_account_id: fintualUsdAccountId(), units_delta: event.units, flow_kind: "stock_buy" };
      const holders = accountsWithEquityTicker(ticker);
      if (holders.length > 1) {
        // Several accounts hold the ticker: the one whose shares trade against Fintual's dollar
        // wallet is Fintual's; none or several of them is for a human.
        const atFintual = accountsWithEquityTickerAtBroker(ticker, fintualUsdAccountId());
        if (atFintual.length !== 1) {
          return {
            ...buyBase,
            requires_manual: `ticker ${ticker} matches ${holders.length} accounts, ${atFintual.length} of them traded against Fintual USD — resolve first`,
          };
        }
        return { ...buyBase, to_account_id: atFintual[0]! };
      }
      if (holders.length === 1) return { ...buyBase, to_account_id: holders[0]! };
      const position = positionToCreate(ticker);
      if ("requires_manual" in position) return { ...buyBase, ...position };
      return { ...buyBase, create_account: { ticker, bucket_slug: position.create_account.bucket_slug } };
    }
    case "sell": {
      // «Vendiste US $X dólares de N acciones de <fund>»: the shares leave the holding and the
      // proceeds land in the Fintual dollar wallet (the mirror of the buy).
      const ticker = event.ticker ?? (event.fund_name ? tickerFromFundName(event.fund_name) : null);
      if (!ticker) {
        return {
          ...base,
          requires_manual: `cannot tell which holding "${event.subject}" sold — neither Fintual's positions read nor its catalog names "${event.fund_name ?? "none stated"}" as one symbol (else add it to FUND_NAME_TICKERS)`,
          unknown_fund: event.fund_name ? { name: event.fund_name, price: event.price ?? null } : null,
        };
      }
      const sellBase = { ...base, to_account_id: fintualUsdAccountId(), units_delta: event.units, flow_kind: "stock_sell" };
      const holders = accountsWithEquityTicker(ticker);
      // Shares sold that no account holds: the proceeds are booked, the shares recorded as held before the documents.
      if (holders.length === 0) return { ...sellBase, ...positionToCreate(ticker) };
      if (holders.length !== 1) {
        return { ...sellBase, requires_manual: `ticker ${ticker} matches ${holders.length} accounts — cannot sell from it` };
      }
      return { ...sellBase, from_account_id: holders[0]! };
    }
    case "deposit": {
      // «Recibimos tu depósito»: a wire from checking landed in the Fintual balance, to be
      // invested from there (or returned after 7 days). Written from the mail, like Racional's
      // deposit; the bank's listing of the debit dedupes against this transfer's checking leg
      // (`superseded_by_transfer`) and brings its posting day.
      if (event.currency !== "clp") { // convention-ok: a Fintual deposit mail is a peso deposit
        return { ...base, currency: "clp" as const, requires_manual: `deposit in ${event.currency ?? "no currency"} — only peso deposits are mapped` };
      }
      // Fintual's adapter declares no lead days: its deposits are found on file by
      // `markFintualDuplicates`, like every other row of the batch.
      const { ledger_candidates: _none, checking_line_window_end, ...deposit } = planDepositFromMail(brokerAdapter("fintual"), occurred_on, base.amount);
      return { ...base, currency: "clp" as const, ...deposit, checking_line_window_end };
    }
    case "wallet_funded": {
      // «Compraste dólares»: pesos of the Fintual balance → dollars, the shape of the hand-entered
      // compras (CLP from-leg, USD counter leg).
      const fxBase = {
        ...base,
        amount: event.clp_amount ?? 0,
        currency: "clp" as const,
        counter_amount: event.amount,
        counter_currency: "usd" as const,
        from_account_id: fintualClpBalanceAccountId(),
        to_account_id: fintualUsdAccountId(),
        flow_kind: "fx_exchange",
      };
      if (event.amount == null || event.clp_amount == null) {
        return { ...fxBase, requires_manual: "the mail does not state both the dollars and the pesos — enter the compra by hand" };
      }
      const impliedFx = event.clp_amount / event.amount;
      if (impliedFx < FX_SANITY_MIN_CLP_PER_USD || impliedFx > FX_SANITY_MAX_CLP_PER_USD) {
        return { ...fxBase, requires_manual: `implied fx ${impliedFx.toFixed(2)} CLP/USD is outside the sanity band` };
      }
      return fxBase;
    }
    case "withdrawal_paid":
    case "cash_returned": {
      // Money leaving Fintual for a bank account: exactly ONE ledger row, whichever side lands
      // first. Credit already imported → it is PROMOTED into the transfer (never a second row).
      // Credit not imported yet → the transfer is SYNTHESIZED from the mail below, and the
      // checking importers skip the bank's later listing as `superseded_by_transfer`.
      const goal = event.goal_name;
      if (!goal) return { ...base, requires_manual: "the notification names no goal — link it in /panel/mirror-pairs" };
      const named = fintualGoalAccountsNamed(goal);
      if (named.length > 1) {
        return {
          ...base,
          code: "goal_name_ambiguous" as const,
          requires_manual: `${named.length} Fintual goal accounts are named "${goal}" — the mail does not say which one paid`,
        };
      }
      // A tracked goal goes by this name in the certificado while its account is called otherwise: a second account
      // would hold that goal's withdrawals with nothing behind them, so a person says which it is.
      if (named.length === 0 && goalIdsByInvestmentName(goal).length > 0) {
        return {
          ...base,
          code: "undeclared_account" as const,
          requires_manual: `no Fintual goal account is named "${goal}", but the certificado files that name on a tracked goal — link it in /panel/mirror-pairs`,
        };
      }
      // The one account of that name; with none, the goal's account is created from the mail to hold
      // the money it states (`fintualNamedGoals.ts`): its id, fund and earlier history come later.
      const goalAccountId: number | null = named[0] ?? null;
      const goalLeg = goalAccountId == null ? { create_goal_account: { name: goal } } : {};
      // A retiro to the Fintual balance («quedaron disponibles para invertir en Fintual»,
      // 2026-09-29): no bank leg exists yet, so the transfer lands in the Fintual CLP balance
      // account, in Efectivo like the goal. If Fintual wires it back after 7 days, that
      // «Devolvimos tu saldo» mail and its bank credit are a separate movement.
      if (event.kind === "withdrawal_paid" && event.paid_to === "broker_balance") {
        if (!event.units) {
          return {
            ...base,
            requires_manual:
              "the e-mail body does not name a single cuota count — enter the retiro by hand with its cuotas",
          };
        }
        return {
          ...base,
          ...goalLeg,
          from_account_id: goalAccountId,
          to_account_id: fintualClpBalanceAccountId(),
          units_delta: event.units,
        };
      }
      // This exact mail already produced a synthesized transfer: the strongest possible
      // duplicate evidence, and checked first because `fintual_synthetic_retiro_transfers`
      // is UNIQUE on message_id — reaching the insert again would abort the whole batch.
      const synthesized = syntheticRetiroMovementIdForMessageId(event.message_id);
      if (synthesized != null) return { ...base, duplicate_of: synthesized };
      // Where the pesos landed: the account number a «Pagamos tu retiro» mail prints (the corriente
      // or the cuenta vista have numbers of their own). «Devolvimos tu saldo» prints none and has
      // always gone to the corriente.
      let bankAccountId: number;
      if (event.kind === "withdrawal_paid") {
        const destination = retiroDestinationAccount(event.destination_account);
        if ("requires_manual" in destination) return { ...base, requires_manual: destination.requires_manual };
        bankAccountId = destination.account_id;
      } else {
        const checking = accountOrNull(() => checkingAccountId());
        if (checking == null) {
          return { ...base, code: "undeclared_account", requires_manual: "no checking account on file to receive the returned balance — import its statements first" };
        }
        bankAccountId = checking;
      }
      // Already reconciled on an earlier run (or by hand): the transfer this e-mail describes is
      // in the ledger, so it is a duplicate rather than something still waiting for its bank leg.
      const existing = (goalAccountId == null ? [] : findNearbyTransfers.all(
        goalAccountId,
        bankAccountId,
        base.currency,
        addDaysIso(base.occurred_on, -EMAIL_MATCH_WINDOW_DAYS),
        addDaysIso(base.occurred_on, EMAIL_MATCH_WINDOW_DAYS)
      )) as { id: number; amount: number }[];
      const already = existing.find((r) => Math.round(r.amount) === Math.round(base.amount));
      if (already) return { ...base, duplicate_of: already.id };

      // A retiro sells cuotas, and the goal's value is cuotas × px — promoting the transfer
      // without the cuota count would keep the goal's cuota ledger (and value) unchanged
      // forever. The e-mail body prints it («… Serie A (900,3208 cuotas)»); the classifier
      // leaves units null when the body names zero or several funds, and either way the
      // pairing needs a human. cash_returned is money that never bought cuotas, so it is
      // exempt.
      if (event.kind === "withdrawal_paid" && !event.units) {
        return {
          ...base,
          requires_manual:
            "the e-mail body does not name a single cuota count — promote it by hand with the retiro's cuotas",
        };
      }
      const match = findUnpairedBankCredit(bankAccountId, base.amount, base.occurred_on);
      if (match === "ambiguous") {
        return {
          ...base,
          requires_manual: "several unpaired checking credits match — link it in /panel/mirror-pairs",
        };
      }
      if (!match) {
        // No bank leg yet — the daily «últimos movimientos» xlsx only arrives with the nightly
        // daily bank session, so a retiro paid in the morning has no credit to promote for
        // hours and its NAV drop would strand in the day's P/L. The mail alone is stronger
        // evidence than the generic matchers ever get (exact amount, payment date, goal AND
        // cuota count), so the transfer is SYNTHESIZED from it, dated the payment day. No
        // second row can appear later: both checking importers skip a bank credit represented
        // by a transfer leg (`findMatchingInternalTransferLegId`, signed amount + posting
        // window) — the same rule that absorbs the nightly re-listing of a PROMOTED credit —
        // and that skip stamps the confirmation row this synthesis records, plus the bank's
        // posting day (`movement_bank_postings`) when it lands in the next month.
        return {
          ...base,
          ...goalLeg,
          from_account_id: goalAccountId,
          to_account_id: bankAccountId,
          units_delta: event.units,
          synthesized: true,
        };
      }
      // The e-mail's payment date is when the money ACTUALLY moved (cuotas sold, cash paid);
      // the credit's date is the bank's next-workday POSTING date when the wire beat the 14:00
      // cutoff. Prefer the payment date when the bank date is its posting
      // (`bankDateMatchesTransferDate`), across a month boundary too: the promotion keeps the
      // bank date as the transfer's posting day on checking, which the cartola checks read.
      const paymentYmd = base.occurred_on;
      const useDate =
        paymentYmd < match.occurred_on && bankDateMatchesTransferDate(match.occurred_on, paymentYmd)
          ? paymentYmd
          : match.occurred_on;
      return {
        ...base,
        ...goalLeg,
        occurred_on: useDate,
        from_account_id: goalAccountId,
        to_account_id: bankAccountId,
        units_delta: event.units,
        promote_movement_id: match.id,
      };
    }
    default:
      return { ...base, requires_manual: `no ledger mapping for kind "${event.kind}"` };
  }
}

type NearbyTransferRow = {
  id: number;
  occurred_on: string;
  amount: number;
  counter_amount: number | null;
  counter_currency: string | null;
};

/** Same money to the cent: both legs when the mail states a counter leg (a «Compraste dólares»). */
function nearbyTransferMatches(p: FintualPlannedMovement, r: NearbyTransferRow): boolean {
  if (Math.abs(Number(r.amount) - p.amount) >= 0.005) return false;
  if (p.counter_amount == null) return true;
  return (
    r.counter_amount != null &&
    r.counter_currency === p.counter_currency &&
    Math.abs(Number(r.counter_amount) - p.counter_amount) < 0.005
  );
}

/**
 * Flag anything already in the ledger, tolerating the accrual-vs-payment date gap.
 *
 * One ledger row stands for one mail: two dollar purchases of the same pesos a few days apart are
 * two events, so a row claimed by one mail (the nearest in date first, then the older mail) is
 * not a duplicate for another. A row the planner already named (`duplicate_of`) is claimed too.
 */
export function markFintualDuplicates(
  planned: readonly FintualPlannedMovement[]
): FintualPlannedMovement[] {
  const taken = new Set<number>();
  for (const p of planned) if (p.duplicate_of != null) taken.add(p.duplicate_of);

  const candidates = planned.map((p) => {
    if (p.duplicate_of != null || p.from_account_id == null || p.to_account_id == null) return null;
    const rows = findNearbyTransfers.all(
      p.from_account_id,
      p.to_account_id,
      p.currency,
      addDaysIso(p.occurred_on, -EMAIL_MATCH_WINDOW_DAYS),
      addDaysIso(p.occurred_on, EMAIL_MATCH_WINDOW_DAYS)
    ) as NearbyTransferRow[];
    return rows
      .filter((r) => nearbyTransferMatches(p, r))
      .map((r) => ({ id: r.id, distance: Math.abs(daysBetweenIso(p.occurred_on, r.occurred_on)) }));
  });
  const claimed = claimLedgerRows(candidates, taken);
  return planned.map((p, index) => {
    const id = claimed[index];
    return id == null ? p : { ...p, duplicate_of: id };
  });
}

/**
 * Two rows in one batch that would promote the SAME checking credit cannot both be right: the
 * first rewrites the row into a transfer and the second's UPDATE matches nothing and throws,
 * rolling back the whole batch. Unique message ids per payload remove the duplicated-mail cause;
 * this guards the remaining one — two distinct retiro mails whose only candidate credit is
 * one and the same row — by keeping the first and sending the rest to a human.
 */
function refusePromoteCollisions(
  planned: readonly FintualPlannedMovement[]
): FintualPlannedMovement[] {
  const claimed = new Set<number>();
  return planned.map((p) => {
    if (p.promote_movement_id == null || p.duplicate_of != null || p.requires_manual != null) {
      return p;
    }
    if (claimed.has(p.promote_movement_id)) {
      return {
        ...p,
        requires_manual:
          `checking credit ${p.promote_movement_id} is already claimed by another retiro in this ` +
          "batch — link it in /panel/mirror-pairs",
      };
    }
    claimed.add(p.promote_movement_id);
    return p;
  });
}

/**
 * A deposit no transfer on file stands for, held to the plain lines checking lists
 * (`brokerDepositCheckingLines.ts`): the one line that is it becomes the transfer, and lines the
 * batch cannot choose between leave the mail for a person.
 */
function matchFintualDepositLines(planned: readonly FintualPlannedMovement[]): FintualPlannedMovement[] {
  const verdicts = matchDepositCheckingLines(
    planned.map((p) =>
      p.source.kind === "deposit" && p.duplicate_of == null && p.requires_manual == null && p.from_account_id != null && p.checking_line_window_end != null
        ? { message_id: p.source.message_id, occurred_on: p.occurred_on, amount: p.amount, checking_account_id: p.from_account_id, window_end: p.checking_line_window_end }
        : null
    )
  );
  return planned.map((p, index) => {
    const verdict = verdicts[index];
    if (verdict == null) return p;
    if ("duplicate_of" in verdict) return { ...p, duplicate_of: verdict.duplicate_of };
    if ("ambiguous" in verdict) return { ...p, code: "checking_line_ambiguous" as const, requires_manual: depositLinesAmbiguousReason(verdict.ambiguous) };
    return { ...p, occurred_on: verdict.occurred_on, promote_movement_id: verdict.promote_movement_id };
  });
}

/** Plans every bookable notification; the rest are nudges the caller reports. */
export function planFintualEmailBatch(
  events: readonly BrokerNotification[]
): FintualPlannedMovement[] {
  const fintual = events.filter(brokerNotificationIsBookable);
  // Oldest first so the ledger reads chronologically when applied.
  const ordered = [...fintual].sort((a, b) => a.occurred_at.localeCompare(b.occurred_at));
  return refusePromoteCollisions(
    matchFintualDepositLines(markFintualDuplicates(ordered.map((e) => planFintualEmailMovement(e, fintual))))
  );
}

export function applyFintualEmailMovements(planned: readonly FintualPlannedMovement[]): number {
  return applyFintualEmailMovementsWithIds(planned).written;
}

/**
 * {@link applyFintualEmailMovements}, also returning the movement each planned row stands for
 * after the apply, index-aligned with `planned`: the inserted row, the promoted credit, the
 * matched duplicate; null for a row left for a human.
 */
export function applyFintualEmailMovementsWithIds(planned: readonly FintualPlannedMovement[]): {
  written: number;
  movement_ids: (number | null)[];
} {
  const movement_ids: (number | null)[] = planned.map((p) =>
    p.requires_manual != null ? null : (p.duplicate_of ?? null)
  );
  const writable = planned.filter((p) => p.duplicate_of == null && p.requires_manual == null);
  db.transaction(() => {
    for (const [index, p] of planned.entries()) {
      if (p.duplicate_of != null || p.requires_manual != null) continue;
      let toAccountId = p.to_account_id;
      let fromAccountId = p.from_account_id;
      if (p.create_account) {
        // Re-checked here: an earlier row of this batch may already have created it.
        const holders = accountsWithEquityTicker(p.create_account.ticker);
        if (holders.length > 1) throw new Error(`ticker ${p.create_account.ticker} became ambiguous during apply`);
        const position =
          holders[0] ??
          createPanelAccount({
            account: {
              account_type: "equity",
              name: p.create_account.ticker,
              bucket_slug: p.create_account.bucket_slug,
              ticker: p.create_account.ticker,
              exclude_from_group_totals: false,
            },
          }).account_id;
        if (p.create_account.leg === "from") fromAccountId = position;
        else toAccountId = position;
      }
      if (p.create_goal_account) fromAccountId = ensureFintualNamedGoalAccount(p.create_goal_account.name);
      if (fromAccountId == null || toAccountId == null) {
        throw new Error(`planned ${p.source.kind} on ${p.occurred_on} has unresolved legs`);
      }
      // A withdrawal that found its bank leg rewrites that row instead of inserting: the money is
      // already in the ledger once, and a second row would be the double count this avoids.
      if (p.promote_movement_id != null && p.source.kind === "deposit") {
        promoteCheckingLineToDeposit({
          broker: "fintual",
          message_id: p.source.message_id,
          movement_id: p.promote_movement_id,
          checking_account_id: fromAccountId,
          broker_account_id: toAccountId,
          occurred_on: p.occurred_on,
        });
        movement_ids[index] = p.promote_movement_id;
        continue;
      }
      if (p.promote_movement_id != null) {
        promoteBankCreditToTransfer(
          p.promote_movement_id,
          fromAccountId,
          toAccountId,
          p.note,
          p.units_delta,
          p.occurred_on
        );
        movement_ids[index] = p.promote_movement_id;
        continue;
      }
      const movementId = insertMovement({
        fromAccountId,
        toAccountId,
        amount: p.amount,
        currency: p.currency,
        counterAmount: p.counter_amount,
        counterCurrency: p.counter_currency,
        occurredOn: p.occurred_on,
        note: p.note,
        unitsDelta: p.units_delta,
        flowKind: p.flow_kind,
      });
      movement_ids[index] = movementId;
      if (p.synthesized) {
        // Provenance + confirmation state. `message_id` is UNIQUE, so even a duplicate-guard
        // miss cannot synthesize the same mail twice — this insert would abort the transaction.
        recordSyntheticRetiroTransfer(
          movementId,
          p.source.message_id,
          p.amount,
          p.occurred_on
        );
        resettleOpenBankHistoryGaps([toAccountId], `withdrawal mail:${p.source.message_id}`);
      }
    }
  })();
  return { written: writable.length, movement_ids };
}
