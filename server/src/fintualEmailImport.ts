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
import type { FintualPlannedMovement } from "./fintualPlannedMovement.js";
import { forgetUnpaidFundSales, fundSaleRowMails, fundSaleRowOfMail, recordFundSale } from "./fintualFundSaleRows.js";
import { FINTUAL_UNITS_TOLERANCE, GOAL_HISTORY_MISMATCH, goalOfMail, isFintualGoalMail, onGoalAlone, planFintualGoalMails, refuseOverdrawnGoals } from "./fintualGoalMails.js";
import { ensureFintualNamedGoalAccount } from "./fintualNamedGoals.js";
import { bankDocumentsCover } from "./bankDataCoverage.js";
import { movementArrival, movementArrivesAs, type FlowArrival } from "./flows/flowFirstSeen.js";
import { minorAmountSql } from "./moneySql.js";
import { marketSymbol } from "./marketSymbols.js";
import { addDaysIso, daysBetweenIso } from "nw-tracker-contracts";
import { accountIdForEquityTicker, accountsWithEquityTicker, accountsWithEquityTickerAtBroker } from "./accountEquityTicker.js";
import { createPanelAccount } from "./createPanelAccount.js";
import { db } from "./db.js";
import { deleteMovements, insertMovement, promoteSingleLegToTransfer } from "./movementWrites.js";
import { checkingAccountId } from "./checkingCartolaImport.js";
import {
  accountOrNull,
  BROKER_SETTLEMENT_WINDOW_DAYS,
  brokerAdapter,
  fintualClpBalanceAccountId,
  fintualUsdAccountId,
  planDepositFromMail,
} from "./brokerAdapter.js";
import { claimLedgerRows } from "./matching/ledgerClaims.js";
import { listMovementBalanceCashAccountIds } from "./movementBalanceCashAccounts.js";
import { isHomeCurrency } from "./displayUnits.js";
import { recordSyntheticRetiroTransfer } from "./fintualSyntheticRetiros.js";
import {
  findSplitBankCredits,
  matchRetiroCredits,
  promoteSplitCredits,
  promoteBankCreditToTransfer,
  releaseContestedRetiros,
  retiroDestinationAccount,
  type RetiroCreditQuery,
} from "./fintualWithdrawalPairing.js";
import type { BrokerNotification } from "nw-tracker-contracts";
import { brokerNotificationIsBookable, byMailTime, notificationChileYmd } from "./brokerNotifications.js";
import { resettleOpenBankHistoryGaps } from "./bankHistoryGaps.js";
import { matchConversionsOnFile, matchDepositsOnFile, matchPartsOnFile, onFileAmbiguousReason, type OnFileVerdict } from "./brokerMoneyOnFile.js";
import { planUntilNothingReleased } from "./brokerLineRelease.js";
import { requireAt } from "./requireAt.js";
import { transferDayOfLine } from "./bankLineDay.js";
import { recordDepositMailClaim, recordPromotedLine, retiroLineDays } from "./brokerMailTransfers.js";
import { claimedMovementId, depositLinesAmbiguousReason, goalRowWaitsForLine, matchDepositCheckingLines, promoteCheckingLineToDeposit, releaseContestedDeposits, type DepositMailQuery, type StatedDeposit } from "./brokerDepositCheckingLines.js";
import { planWithCertificadoPairsApart } from "./fintualCertificadoPairs.js";
import { certificadoRowsRunThrough, replaceableCertificadoRow } from "./fintualCertificadoRows.js";
import { syntheticRetiroMovementIdForMessageId } from "./fintualSyntheticRetiros.js";
import { bookedTradesOfMails, isNamedTrade, tradesOfSameFigures } from "./brokerBookedTrades.js";
import { fundNameIsContradicted, fundNameLookupDue, storedSymbolForFundName } from "./brokerFundNames.js";
import { listedSymbolOfMail, listedSymbolsForFundName, namesTheListSettles } from "./brokerListedTrades.js";
import { brokerInstrumentNameKey, brokerSymbolForFundName, brokerSymbolsForFundName, dividendSymbolsForFundName, NEW_STOCK_BUCKET_SLUG, newStockBucketSlug, symbolKey } from "./brokerInstruments.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

/** The window `fintualCertImport` uses too, for the same reason (`BROKER_SETTLEMENT_WINDOW_DAYS`). */
const EMAIL_MATCH_WINDOW_DAYS = BROKER_SETTLEMENT_WINDOW_DAYS;

/**
 * The funds whose mails printed more than one name for the same fund. Companies are never listed here:
 * a company's name is data (`broker_fund_names`).
 */
const FUND_NAME_TICKERS: [RegExp, string][] = [
  // «State Street SPDR S&P 500 ETF Trust»; its mails up to 2026 leave the manager out.
  [/SPDR S&P 500 ETF Trust/i, "SPY"],
  [/ProShares.*Crude|OILK/i, "OILK"],
  [/Invesco PHLX Semiconductor ETF/i, "SOXQ"],
];

const fundTicker = (fundName: string): string | null => FUND_NAME_TICKERS.find(([re]) => re.test(fundName))?.[1] ?? null;

/** {@link tickerFromFundName} without the dividend mails and the broker's list. */
function tickerBeforeDividends(fundName: string): string | null {
  return storedSymbolForFundName("fintual", fundName) ?? fundTicker(fundName) ?? brokerSymbolForFundName("fintual", fundName);
}

/** {@link tickerFromFundName} without the broker's list. */
function tickerWithoutList(fundName: string, batch: readonly BrokerNotification[]): string | null {
  const dividends = dividendSymbolsForFundName("fintual", fundName, batch);
  const before = tickerBeforeDividends(fundName);
  if (dividends.length === 0 || storedSymbolForFundName("fintual", fundName) != null) return before;
  const symbols = [...(before != null ? [before] : brokerSymbolsForFundName("fintual", fundName)), ...dividends];
  return new Set(symbols.map(symbolKey)).size === 1 ? requireAt(symbols, 0, "the name's ticker") : null;
}

/**
 * The ticker of the name a trade's mail prints: the one on file for it (`brokerFundNames.ts`), else the one Fintual's own
 * list states for every trade of `batch` that waits for it (`brokerListedTrades.ts`), else a fund above or the symbol
 * Fintual's reads print beside that name (its positions, then its catalog), else the one its dividend mails print, those
 * of `batch` too. Null for a name none of them knows, for one a dividend mail prints beside another ticker than the
 * rest unless the list tells which, and for one the list states as a ticker the others do not print: it is looked up and,
 * unless that is certain, asked.
 */
export function tickerFromFundName(fundName: string, batch: readonly BrokerNotification[] = []): string | null {
  const stored = storedSymbolForFundName("fintual", fundName);
  if (stored != null) return stored;
  const without = tickerWithoutList(fundName, batch);
  const stated = listedSymbolsForFundName("fintual", fundName, batch);
  const listed = stated.length === 0 ? undefined : namesTheListSettles("fintual", batch).get(brokerInstrumentNameKey(fundName));
  if (listed == null) return without != null && stated.every((s) => symbolKey(s) === symbolKey(without)) ? without : null;
  const fund = fundTicker(fundName);
  const printed = [fund != null ? [fund] : brokerSymbolsForFundName("fintual", fundName), dividendSymbolsForFundName("fintual", fundName, batch)];
  return printed.every((symbols) => symbols.length === 0 || symbols.some((s) => symbolKey(s) === symbolKey(listed))) ? listed : null;
}

/** Whether only the broker's list says a name's ticker: nothing else does, or not one. */
export function onlyListSaysTicker(fundName: string): boolean {
  return tickerWithoutList(fundName, []) == null && listedSymbolsForFundName("fintual", fundName).length > 0;
}

/** Whether nothing but the dividend mails says a name's ticker. */
export function onlyDividendsSayTicker(fundName: string): boolean {
  return tickerBeforeDividends(fundName) == null && brokerSymbolsForFundName("fintual", fundName).length === 0 && dividendSymbolsForFundName("fintual", fundName).length > 0;
}

/** A trade whose company name has no ticker yet: its refusal, for the feeder's lookup and the app's question. */
function unansweredFundName(event: BrokerNotification) {
  const name = event.fund_name;
  if (name == null) return { requires_manual: `cannot tell which holding "${event.subject}" is: it names no company or fund` };
  return {
    code: "fund_name_unanswered" as const,
    requires_manual: `no one ticker is on file for "${name}": it is looked up, and asked under «Needs attention» unless one listing is certain`,
    unknown_fund: { name, price: event.price ?? null, lookup_due: fundNameLookupDue("fintual", name) },
  };
}

/**
 * The Chile calendar day a mail landed on — the day Fintual booked the event. Mail timestamps
 * are UTC, and a mail that lands late in the Chile evening is already the next day in UTC.
 * Same rule as the Racional importer.
 */
const eventChileYmd = notificationChileYmd;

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
 * what the existing ledger rows encode (`buy=<id>` in their notes), and it identifies the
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

/** The row that already took a retiro's pesos and cuotas out of the goal, wherever it put them (null: a single-leg row, which does not say). */
function retiroSaleOnFile(goalAccountId: number, amount: number, units: string | null, day: string, taken: ReadonlySet<number>): { id: number; occurred_on: string; to_account_id: number | null } | null {
  if (units == null) return null;
  const rows = db
    .prepare(
      `SELECT id, occurred_on, to_account_id FROM movements
       WHERE (from_account_id = ? OR (account_id = ? AND amount_minor < 0)) AND currency = 'clp' AND ROUND(ABS(${minorAmountSql("amount_minor", "currency")})) = ROUND(?)
         AND ABS(ABS(units_delta) - ?) < ? AND occurred_on BETWEEN ? AND ?
       ORDER BY ABS(julianday(occurred_on) - julianday(?)), id`
    )
    .all(goalAccountId, goalAccountId, amount, Number(units), FINTUAL_UNITS_TOLERANCE, addDaysIso(day, -EMAIL_MATCH_WINDOW_DAYS), addDaysIso(day, EMAIL_MATCH_WINDOW_DAYS), day) as { id: number; occurred_on: string; to_account_id: number | null }[];
  return rows.find((r) => !taken.has(r.id)) ?? null;
}

/** Whether the peso balance sent these pesos on to the bank account, in one transfer or in several of one day. */
function balanceSentOn(balanceAccountId: number, bankAccountId: number, amount: number, day: string): boolean {
  const whole = findNearbyTransfers.all(balanceAccountId, bankAccountId, "clp", day, addDaysIso(day, EMAIL_MATCH_WINDOW_DAYS)) as { amount: number }[];
  return whole.some((r) => Math.round(r.amount) === Math.round(amount)) || findSplitBankCredits(bankAccountId, amount, day, balanceAccountId) != null;
}

/** `held`: rows on file another retiro of the batch stands for. */
export function planFintualEmailMovement(
  event: BrokerNotification,
  batch: readonly BrokerNotification[],
  held: ReadonlySet<number> = new Set()
): FintualPlannedMovement {
  // Another mail's recorded sale is never this one's, nor what is left of it a reason to wait.
  const taken = new Set([...held, ...[...fundSaleRowMails()].flatMap(([id, mail]) => (mail === event.message_id ? [] : [id]))]);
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
  /** The sale on file, unless only the certificado says it: the mail's row then takes its place, planned as if it were not there. */
  const saleOrReplaced = (sale: ReturnType<typeof retiroSaleOnFile>) =>
    sale != null && sale.to_account_id == null && replaceableCertificadoRow(sale.id) ? { sale: null, replaces: { replaces_certificado_row: sale.id } } : { sale, replaces: {} };

  /** A withdrawal nothing on file is, on a day the certificado's rows of the goal cover: the certificado lacks it. */
  const mismatch = (goalAccountId: number | null, replaces: { replaces_certificado_row?: number }) =>
    replaces.replaces_certificado_row == null && goalAccountId != null && occurred_on <= (certificadoRowsRunThrough(goalAccountId) ?? "") ? { ...base, requires_manual: GOAL_HISTORY_MISMATCH } : null;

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
      const named = event.fund_name ? tickerFromFundName(event.fund_name, batch) : null;
      const pairedWith = pairedDividendTicker(event, batch);
      // Fintual's list states this very purchase: an inference that says another ticker is none.
      const listed = listedSymbolOfMail("fintual", event.message_id);
      const paired = pairedWith != null && listed != null && symbolKey(listed) !== symbolKey(pairedWith) ? null : pairedWith;
      // Also when the pair's own dividend mail is what leaves the name without one ticker.
      const stated = named ?? (event.fund_name ? tickerBeforeDividends(event.fund_name) : null);
      if (stated && paired && stated !== paired) {
        return {
          ...base,
          requires_manual:
            `"${event.subject}" names ${stated} but pairs by amount with a ${paired} dividend — ` +
            `resolve which holding this bought before importing`,
        };
      }
      const ticker = event.ticker ?? named ?? paired;
      if (!ticker) return { ...base, ...unansweredFundName(event) };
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
      const ticker = event.ticker ?? (event.fund_name ? tickerFromFundName(event.fund_name, batch) : null);
      if (!ticker) return { ...base, ...unansweredFundName(event) };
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
      return {
        ...base,
        currency: "clp" as const,
        ...deposit,
        ...(deposit.from_account_id != null
          ? { checking_line: { account_ids: [deposit.from_account_id], occurred_on, window_end: checking_line_window_end, if_none: "as_planned" as const } }
          : {}),
      };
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
      // «Devolvimos tu saldo disponible» names no goal: the pesos leave Fintual's balance.
      const goal = event.goal_name;
      if (!goal && event.kind === "withdrawal_paid") return { ...base, requires_manual: "the notification names no goal — link it in /panel/mirror-pairs" };
      const meant = goal ? goalOfMail(goal) : { account_id: fintualClpBalanceAccountId() };
      if ("requires_manual" in meant) return { ...base, ...meant };
      // The one account of that name; with none, the goal's account is created from the mail to hold
      // the money it states (`fintualNamedGoals.ts`): its id, fund and earlier history come later.
      const goalAccountId: number | null = meant.account_id;
      const goalLeg =
        goalAccountId == null ? { create_goal_account: { name: goal!, leg: "from" as const, apv_regime: event.goal_apv_regime ?? null } } : {};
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
        const recorded = fundSaleRowOfMail(event.message_id);
        if (recorded != null) return { ...base, duplicate_of: recorded };
        const { sale, replaces } = saleOrReplaced(goalAccountId == null ? null : retiroSaleOnFile(goalAccountId, base.amount, event.units, base.occurred_on, taken));
        const toBalance = { ...base, ...replaces, ...goalLeg, from_account_id: goalAccountId, to_account_id: fintualClpBalanceAccountId(), units_delta: event.units };
        if (sale == null) return mismatch(goalAccountId, replaces) ?? toBalance;
        // The certificado booked the goal's end alone: the mail says where the pesos went.
        if (sale.to_account_id == null) return { ...toBalance, occurred_on: sale.occurred_on, promote_movement_id: sale.id, promote_goal_row: true };
        return { ...toBalance, duplicate_of: sale.id };
      }
      // This exact mail already produced a synthesized transfer: the strongest possible
      // duplicate evidence, and checked first because `fintual_synthetic_retiro_transfers`
      // is UNIQUE on message_id — reaching the insert again would abort the whole batch.
      const synthesized = syntheticRetiroMovementIdForMessageId(event.message_id) ?? fundSaleRowOfMail(event.message_id);
      if (synthesized != null) return { ...base, duplicate_of: synthesized };
      // The goal's pesos and cuotas left it on file already: into any account but the peso balance, that is this retiro.
      const { sale: sold, replaces } = saleOrReplaced(goalAccountId == null ? null : retiroSaleOnFile(goalAccountId, base.amount, event.units, base.occurred_on, taken));
      const balance = accountOrNull(() => fintualClpBalanceAccountId());
      if (sold != null && (sold.to_account_id == null || sold.to_account_id !== balance)) return { ...base, duplicate_of: sold.id };
      // Where the pesos landed: the account number a «Pagamos tu retiro» mail prints (the corriente
      // or the cuenta vista have numbers of their own). A «Devolvimos tu saldo» that prints none went
      // to the corriente.
      let bankAccountIds: readonly number[];
      let unstated: string | null = null;
      if (event.kind === "withdrawal_paid" || event.destination_account != null) {
        const destination = retiroDestinationAccount(event.destination_account);
        if ("account_id" in destination) bankAccountIds = [destination.account_id];
        else if ("unstated" in destination) {
          unstated = destination.requires_manual;
          bankAccountIds = listMovementBalanceCashAccountIds().filter((id) => id !== balance);
        } else return { ...base, requires_manual: destination.requires_manual };
      } else {
        const checking = accountOrNull(() => checkingAccountId());
        if (checking == null) {
          return { ...base, code: "undeclared_account", requires_manual: "no checking account on file to receive the returned balance — import its statements first" };
        }
        bankAccountIds = [checking];
      }
      // Already reconciled on an earlier run (or by hand): the transfer this e-mail describes is
      // in the ledger, so it is a duplicate rather than something still waiting for its bank leg.
      if (goalAccountId != null) {
        const window = [base.currency, addDaysIso(base.occurred_on, -EMAIL_MATCH_WINDOW_DAYS), addDaysIso(base.occurred_on, EMAIL_MATCH_WINDOW_DAYS)] as const;
        for (const bankAccountId of bankAccountIds) {
          const existing = findNearbyTransfers.all(goalAccountId, bankAccountId, ...window) as { id: number; amount: number }[];
          const already = existing.find((r) => Math.round(r.amount) === Math.round(base.amount) && !taken.has(r.id));
          if (already) return { ...base, duplicate_of: already.id };
        }
        for (const bankAccountId of bankAccountIds) {
          const alreadySplit = findSplitBankCredits(bankAccountId, base.amount, base.occurred_on, goalAccountId);
          if (alreadySplit === "ambiguous") {
            return { ...base, requires_manual: "several groups of transfers from the goal on file add up to it — compare them with the goal's retiros" };
          }
          if (alreadySplit != null && !alreadySplit.some((c) => taken.has(c.id))) return { ...base, duplicate_of: alreadySplit[0]!.id };
        }
      }

      // Sold into the peso balance on file: this retiro too, when those pesos went on to the bank.
      if (sold != null && balance != null) {
        if (bankAccountIds.some((id) => balanceSentOn(balance, id, base.amount, base.occurred_on))) return { ...base, duplicate_of: sold.id };
        return { ...base, requires_manual: `the cuotas left the goal for the peso balance on file (movement ${sold.id}), and nothing on file takes those pesos on to the bank — enter that transfer by hand` };
      }

      // A retiro sells cuotas, and the goal's value is cuotas × px — promoting the transfer
      // without the cuota count would keep the goal's cuota ledger (and value) unchanged
      // forever. The e-mail body prints it («… Serie A (962,3128 cuotas)»); the classifier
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
      const lacking = mismatch(goalAccountId, replaces);
      if (lacking != null) return lacking;
      return {
        ...base,
        ...replaces,
        ...goalLeg,
        from_account_id: goalAccountId,
        to_account_id: unstated == null ? requireAt(bankAccountIds, 0, "the retiro's destination") : null,
        units_delta: event.units,
        awaits_credit: true,
        ...(unstated == null ? {} : { destination_unstated: unstated }),
      };
    }
    default:
      return { ...base, requires_manual: `no ledger mapping for kind "${event.kind}"` };
  }
}

/** A paid retiro whose pesos may be a credit of the bank: one that looks for it, or one only a person can place. */
function awaiting(p: FintualPlannedMovement): RetiroCreditQuery | null {
  const query = { amount: p.amount, paid_on: p.occurred_on, from: p.from_account_id ?? p.create_goal_account?.name ?? "", message_id: p.source.message_id };
  if (p.awaits_credit) return { ...query, account_id: p.to_account_id };
  const paidToBank = p.source.kind === "cash_returned" || (p.source.kind === "withdrawal_paid" && p.source.paid_to !== "broker_balance");
  return paidToBank && p.requires_manual != null && p.duplicate_of == null && p.amount > 0 && isHomeCurrency(p.currency) ? { ...query, account_id: null, waits_for_person: true } : null;
}

/**
 * The retiros nothing on file stands for yet, held to the bank's credits, one to one across the batch
 * (`matchRetiroCredits`): the one credit that is it, else the credits of one day that add up to it, else
 * the transfer is written from the mail alone. The mail states the pesos, the payment day, the goal and the
 * cuotas, and a retiro paid in the morning has no credit until the nightly bank session, its NAV drop
 * standing as a loss until then. The bank document that brings the credits decides that transfer
 * with the same verdict (`transferLegAssignment.ts`). A mail that names no destination account is never
 * written alone nor in parts: only the one credit that can be nothing else places it, whenever that is on file.
 */
function bookRetiros(planned: readonly FintualPlannedMovement[]): FintualPlannedMovement[] {
  const verdicts = matchRetiroCredits(planned.map(awaiting));
  return planned.map((p, i): FintualPlannedMovement => {
    const q = awaiting(p);
    if (q == null || !p.awaits_credit) return p;
    const { awaits_credit: _awaits, destination_unstated: unstated, create_goal_account: createGoal, ...row } = p;
    const booked = { ...row, ...(createGoal ? { create_goal_account: createGoal } : {}) };
    const manual = (why: string) => ({ ...row, from_account_id: null, to_account_id: null, units_delta: null, requires_manual: why });
    const match = verdicts[i];
    if (match === "ambiguous") return manual("several unpaired checking credits, or another retiro of the same pesos, match — link it in /panel/mirror-pairs");
    if (match != null) {
      // The payment day is when the money moved; the credit's date may be the bank's next-workday posting.
      return { ...booked, to_account_id: match.account_id, occurred_on: transferDayOfLine(match.occurred_on, q.paid_on), promote_movement_id: match.id, retiro_paid_on: q.paid_on };
    }
    if (q.account_id == null) return manual(unstated ?? "the e-mail names no destination account — link it in /panel/mirror-pairs");
    // The bank caps a transfer, so a large retiro arrives as several credits of one day.
    const parts = findSplitBankCredits(q.account_id, q.amount, q.paid_on);
    if (parts === "ambiguous") return manual("several groups of unpaired checking credits add up to it — link them in /panel/mirror-pairs");
    if (parts != null) return { ...booked, occurred_on: transferDayOfLine(requireAt(parts, 0, "split retiro credits").occurred_on, q.paid_on), promote_split: parts };
    // The bank's documents answer for every day it could have posted: the credit is not theirs to bring.
    if (bankDocumentsCover(q.account_id, q.paid_on, addDaysIso(q.paid_on, EMAIL_MATCH_WINDOW_DAYS))) {
      return manual("the bank's documents of those days list no credit of these pesos — link it in /panel/mirror-pairs");
    }
    return { ...booked, synthesized: true };
  });
}

/**
 * Plans each mail, one row on file standing for one retiro: two of the same pesos (and cuotas) a few days
 * apart both find the nearest row, so the farther mail is planned again without the rows the others
 * hold: its own row, or a retiro that is not on file yet. A row another mail wrote is that mail's.
 */
function planOneRowPerRetiro(events: readonly BrokerNotification[]): FintualPlannedMovement[] {
  const planned = events.map((e) => planFintualEmailMovement(e, events));
  const dayOf = db.prepare(`SELECT occurred_on FROM movements WHERE id = ?`);
  const isRetiro = (p: FintualPlannedMovement) => p.source.kind === "withdrawal_paid" || p.source.kind === "cash_returned";
  const bookedBy = db.prepare(`SELECT message_id FROM movement_event_times WHERE movement_id = ?`);
  /** The mail's own row first (its Message-ID wrote it or took its credit), then the nearest day, then the older mail. */
  const distance = (p: FintualPlannedMovement, id: number): number =>
    syntheticRetiroMovementIdForMessageId(p.source.message_id) === id || (bookedBy.get(id) as { message_id: string } | undefined)?.message_id === p.source.message_id ? -1 : Math.abs(daysBetweenIso(eventChileYmd(p.source), (dayOf.get(id) as { occurred_on: string }).occurred_on));
  const writtenFrom = db.prepare(`SELECT message_id FROM fintual_synthetic_retiro_transfers WHERE movement_id = ?`);
  const holder = new Map<number, number>();
  /** Rows another retiro's mail wrote, in this batch or not. */
  const others = new Set<number>();
  const open = planned.flatMap((p, i) => (isRetiro(p) ? [i] : []));
  while (open.length > 0) {
    const i = open.shift()!;
    const p = planned[i]!;
    const id = p.duplicate_of ?? (p.promote_goal_row ? p.promote_movement_id : null) ?? p.replaces_certificado_row;
    if (id == null || p.requires_manual != null) continue;
    const writer = (writtenFrom.get(id) as { message_id: string } | undefined)?.message_id;
    if (writer != null && writer !== p.source.message_id) {
      others.add(id);
      planned[i] = planFintualEmailMovement(p.source, events, new Set([...holder.keys(), ...others]));
      open.push(i);
      continue;
    }
    const other = holder.get(id);
    if (other == null || distance(p, id) < distance(planned[other]!, id)) holder.set(id, i);
    const loser = other == null ? null : holder.get(id) === i ? other : i;
    if (loser == null) continue;
    planned[loser] = planFintualEmailMovement(planned[loser]!.source, events, new Set([...holder.keys(), ...others]));
    open.push(loser);
  }
  return planned;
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
  mails: readonly FintualPlannedMovement[]
): FintualPlannedMovement[] {
  // A deposit matched to its line is that transfer, wherever the bank dated it: a nearer mail may not take it.
  const planned = mails.map((p) => {
    const claimed = p.checking_line == null || !isOpen(p) ? null : claimedMovementId(p.source.message_id);
    return claimed == null ? p : { ...p, duplicate_of: claimed };
  });
  // The rows of a dated sale are its own mail's, which knows them (`fundSaleRowOfMail`).
  const taken = new Set<number>(fundSaleRowMails().keys());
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

const isOpen = (p: FintualPlannedMovement): boolean => p.duplicate_of == null && p.requires_manual == null;
const stoodFor = (rows: readonly FintualPlannedMovement[]): Set<number> =>
  new Set(rows.flatMap((p) => (p.duplicate_of == null ? [] : (p.duplicate_parts ?? [p.duplicate_of]))));

/** The row as what the ledger holds of its money makes it: that row's duplicate, or a person's. */
function withOnFile(p: FintualPlannedMovement, verdict: OnFileVerdict | null | undefined): FintualPlannedMovement {
  if (verdict == null) return p;
  if ("ambiguous" in verdict) return { ...p, requires_manual: onFileAmbiguousReason(verdict.ambiguous) };
  return { ...p, duplicate_of: verdict.rows[0]!, ...(verdict.rows.length > 1 ? { duplicate_parts: verdict.rows } : {}) };
}

/**
 * The dollar purchases and trades no row of their own accounts stands for, held to the same money
 * booked by another route or in parts (`brokerMoneyOnFile.ts`). The deposits wait for the goal mails
 * ({@link markFintualDepositsOnFile}).
 */
function markFintualTradesOnFile(planned: readonly FintualPlannedMovement[]): FintualPlannedMovement[] {
  const parts = matchPartsOnFile(
    planned.map((p) => {
      const { kind } = p.source;
      if (!isOpen(p) || p.from_account_id == null || p.to_account_id == null) return null;
      const base = { occurred_on: p.occurred_on, from_account_id: p.from_account_id, to_account_id: p.to_account_id, currency: p.currency, amount: p.amount };
      if (kind === "wallet_funded") return { ...base, second: { of: "counter" as const, value: p.counter_amount! } };
      return (kind === "buy" || kind === "sell") && p.units_delta != null ? { ...base, second: { of: "units" as const, value: p.units_delta } } : null;
    }),
    stoodFor(planned)
  );
  const inParts = planned.map((p, i) => withOnFile(p, parts[i]));
  const conversions = matchConversionsOnFile(
    "fintual",
    inParts.map((p) => (isOpen(p) && p.source.kind === "wallet_funded" ? { occurred_on: p.occurred_on, pesos: p.amount, dollars: p.counter_amount! } : null)),
    // A deposit's row may be the funding's too: one wire from checking into the wallet.
    stoodFor(inParts.filter((p) => p.source.kind !== "deposit"))
  );
  return inParts.map((p, i) => withOnFile(p, conversions[i]));
}

/**
 * The rows whose pesos left checking, held to the transfers from checking into any account of Fintual.
 * A wire that a mail says went straight to a goal, on file as pesos into the peso balance, is the
 * goal's inflow from there; on file into another account, it is a person's.
 */
function markFintualDepositsOnFile(planned: readonly FintualPlannedMovement[]): FintualPlannedMovement[] {
  const fromChecking = (p: FintualPlannedMovement) => p.source.kind === "deposit" || p.source.funded_from === "deposit";
  const verdicts = matchDepositsOnFile("fintual", planned.map(depositQuery), stoodFor(planned.filter(fromChecking)), stoodFor(planned.filter((p) => !fromChecking(p))));
  const balance = accountOrNull(() => fintualClpBalanceAccountId());
  const marked = planned.map((p, i): FintualPlannedMovement => {
    const verdict = verdicts[i];
    if (verdict == null || "ambiguous" in verdict || p.checking_line?.if_none !== "goal_alone" || verdict.to_account_id === p.to_account_id) return withOnFile(p, verdict);
    if (verdict.to_account_id !== balance || verdict.elsewhere != null) return withOnFile(p, { ambiguous: [...verdict.rows, ...(verdict.elsewhere ?? [])].sort((a, b) => a - b) });
    const { checking_line: _line, ...row } = p;
    return { ...row, from_account_id: balance };
  });
  // The parts of a split deposit follow the deposit's own row to a person.
  const refused = new Map(marked.flatMap((p) => (p.checking_line?.if_none === "drop" && p.requires_manual != null ? [[p.source.message_id, p.requires_manual] as const] : [])));
  return marked.map((p) => (p.split_deposit && isOpen(p) && refused.has(p.source.message_id) ? { ...p, requires_manual: refused.get(p.source.message_id)! } : p));
}

/** The goal's own row a deposit is on, with nothing saying what paid it. */
const waitingGoalRow = (p: FintualPlannedMovement): number | null =>
  p.checking_line?.if_none === "goal_alone" && p.requires_manual == null && p.duplicate_of != null && p.duplicate_is_single_leg && goalRowWaitsForLine(p.duplicate_of) ? p.duplicate_of : null;

function depositQuery(p: FintualPlannedMovement): DepositMailQuery | null {
  if (p.checking_line == null || !isOpen(p)) return null;
  return lineQuery(p, p.checking_line);
}

function lineQuery(p: FintualPlannedMovement, line: NonNullable<FintualPlannedMovement["checking_line"]>): DepositMailQuery {
  return { broker: "fintual", message_id: p.source.message_id, occurred_on: line.occurred_on, amount: p.amount, checking_account_ids: line.account_ids, window_end: line.window_end, arrived_in: p.to_account_id ?? p.create_goal_account?.name ?? "" };
}

/** Every deposit that looks for its line, the ones on their goal alone included. */
function openLineQuery(p: FintualPlannedMovement): DepositMailQuery | null {
  const row = waitingGoalRow(p);
  return row == null || p.checking_line == null ? depositQuery(p) : { ...lineQuery(p, p.checking_line), on_goal_row: row };
}

/**
 * A goal's inflow the certificado booked on the goal alone, once its mail says it came from the peso
 * balance and the deposit that paid it is booked there: it becomes the transfer from the balance, or
 * those pesos would count in the balance and in the goal.
 */
function joinGoalRowsToTheirBalance(planned: readonly FintualPlannedMovement[]): FintualPlannedMovement[] {
  if (!planned.some((p) => p.duplicate_is_single_leg && p.funded_by != null)) return [...planned];
  const balance = fintualClpBalanceAccountId();
  const arrivesOn = db.prepare(`SELECT to_account_id, occurred_on FROM movements WHERE id = ?`);
  const inBalance = new Set(
    planned
      .filter((p) => {
        if (p.source.kind !== "deposit" || p.requires_manual != null) return false;
        const to = p.duplicate_of == null ? p.to_account_id : (arrivesOn.get(p.duplicate_of) as { to_account_id: number | null }).to_account_id;
        return to === balance;
      })
      .map((p) => p.source.message_id)
  );
  return planned.map((p) => {
    if (!p.duplicate_is_single_leg || p.duplicate_of == null || p.funded_by == null || !inBalance.has(p.funded_by)) return p;
    return fromTheBalance(p, p.duplicate_of);
  });
}

/**
 * A credit that is a part of one retiro and of another, or the whole of another: the ones it is only a part
 * of are for a person, as when the mails came first (`judgeOverdueRetiros`). Promoted twice, the second
 * write would throw and roll back the batch.
 */
function refusePartCollisions(planned: readonly FintualPlannedMovement[]): FintualPlannedMovement[] {
  const claims = new Map<number, number>();
  for (const p of planned) {
    if (!isOpen(p)) continue;
    for (const id of p.promote_split?.map((c) => c.id) ?? (p.promote_movement_id != null ? [p.promote_movement_id] : [])) claims.set(id, (claims.get(id) ?? 0) + 1);
  }
  return planned.map((p) => {
    const shared = isOpen(p) ? p.promote_split?.find((c) => (claims.get(c.id) ?? 0) > 1) : undefined;
    if (shared == null) return p;
    return { ...p, requires_manual: `checking credit ${shared.id} may be another retiro's too — link it in /panel/mirror-pairs` };
  });
}

/**
 * The rows whose pesos left checking, held to the plain lines it lists (`brokerDepositCheckingLines.ts`):
 * the one line that is a row becomes its transfer. Lines the batch cannot choose between leave a deposit
 * mail for a person, and a goal's inflow on the goal alone, for the mirror pairs to join.
 */
function matchFintualDepositLines(planned: readonly FintualPlannedMovement[]): FintualPlannedMovement[] {
  const verdicts = matchDepositCheckingLines(planned.map(openLineQuery));
  const goalRow = db.prepare(`SELECT account_id, units_delta FROM movements WHERE id = ?`);
  const matched = planned.flatMap((p, index): FintualPlannedMovement[] => {
    const waiting = waitingGoalRow(p);
    if (p.checking_line == null || (p.duplicate_of != null && waiting == null) || p.requires_manual != null) return [p];
    const verdict = verdicts[index] ?? null;
    if (waiting != null) {
      if (verdict == null || !("promote_movement_id" in verdict)) return [p];
      // The goal and the cuotas are the row's: they may have matched the mail under another name.
      const { account_id, units_delta } = goalRow.get(waiting) as { account_id: number; units_delta: number | null };
      const { create_goal_account: _created, duplicate_is_single_leg: _alone, ...row } = p;
      return [
        {
          ...row,
          from_account_id: verdict.checking_account_id,
          to_account_id: account_id,
          units_delta: units_delta == null ? p.units_delta : String(units_delta),
          occurred_on: verdict.occurred_on,
          duplicate_of: null,
          promote_movement_id: verdict.promote_movement_id,
          joins_goal_row: waiting,
        },
      ];
    }
    if (verdict != null && "duplicate_of" in verdict) return [{ ...p, duplicate_of: verdict.duplicate_of }];
    if (verdict != null && "promote_movement_id" in verdict) {
      return [{ ...p, from_account_id: verdict.checking_account_id, occurred_on: verdict.occurred_on, promote_movement_id: verdict.promote_movement_id }];
    }
    // With no line, or several, the row waits on its goal for the one that is it.
    if (p.checking_line.if_none === "goal_alone") return [{ ...onGoalAlone(p), checking_line: p.checking_line }];
    if (p.checking_line.if_none === "drop" && verdict == null) return [];
    return verdict == null ? [p] : [{ ...p, code: "checking_line_ambiguous" as const, requires_manual: depositLinesAmbiguousReason(verdict.ambiguous) }];
  });
  const arrived = new Set(matched.filter((p) => p.checking_line?.if_none === "drop" && p.requires_manual == null).map((p) => p.source.message_id));
  return matched.map((p) => {
    if (!p.split_deposit || p.requires_manual != null) return p;
    if (!arrived.has(p.source.message_id)) return p.duplicate_of == null ? onGoalAlone(p) : p;
    return p.duplicate_of != null && p.duplicate_is_single_leg ? fromTheBalance(p, p.duplicate_of) : p;
  });
}

/** A goal's row on file becomes the transfer from the peso balance: it stays on the goal it is booked on, whose cuotas may have matched it under another name. */
function fromTheBalance(p: FintualPlannedMovement, goalRowId: number): FintualPlannedMovement {
  const { account_id, occurred_on } = db.prepare(`SELECT account_id, occurred_on FROM movements WHERE id = ?`).get(goalRowId) as { account_id: number; occurred_on: string };
  const { create_goal_account: _created, ...row } = p;
  return { ...row, from_account_id: fintualClpBalanceAccountId(), to_account_id: account_id, occurred_on, duplicate_of: null, promote_movement_id: goalRowId, promote_goal_row: true };
}

export type FintualEmailBatchPlan = {
  planned: FintualPlannedMovement[];
  /** Mails another mail's movement stands for: nothing of their own to book or to ask about. */
  covered: BrokerNotification[];
  /** The deposits that look for their bank line. */
  open_deposits: DepositMailQuery[];
  /** The deposits to goals, with a line or without. */
  stated_deposits: StatedDeposit[];
  /** The retiros that look for their credit. */
  open_retiros: RetiroCreditQuery[];
};

/**
 * The trades whose mail is booked already, on the accounts of the row it was booked as, wherever its name
 * leads today: the row is then found like any other's, before a new mail of the same dollars can take it.
 */
function onBookedLegs(planned: readonly FintualPlannedMovement[], booked: ReturnType<typeof bookedTradesOfMails>): FintualPlannedMovement[] {
  return planned.map((p) => {
    const row = booked.get(p.source.message_id);
    if (row == null || p.duplicate_of != null || (p.requires_manual == null && p.from_account_id === row.from_account_id && p.to_account_id === row.to_account_id)) return p;
    const { code: _code, unknown_fund: _unknown, ...rest } = p;
    const legs = { ...rest, from_account_id: row.from_account_id, to_account_id: row.to_account_id, units_delta: p.source.units, create_account: null, requires_manual: null };
    // No trade of a position any more: nothing to match, and still never booked again.
    return row.symbol == null ? { ...legs, duplicate_of: row.movement_id } : legs;
  });
}

/**
 * A trade no row was found for is still not booked when its mail is on file (its row was edited since), nor,
 * without a person, when a row no mail is known for holds its dollars and shares on another ticker.
 */
function neverBookedTwice(planned: readonly FintualPlannedMovement[], booked: ReturnType<typeof bookedTradesOfMails>): FintualPlannedMovement[] {
  const taken = stoodFor(planned);
  return planned.map((p) => {
    if (!isOpen(p)) return p;
    const row = booked.get(p.source.message_id);
    if (row != null) return { ...p, create_account: null, duplicate_of: row.movement_id };
    if (!isNamedTrade(p.source)) return p;
    const same = tradesOfSameFigures("fintual", p.source, { exact: false }).filter((r) => !taken.has(r.movement_id));
    if (same.length === 0) return p;
    return { ...p, requires_manual: `"${p.source.fund_name}" would be booked beside a row of the same dollars and shares on another ticker (${same.map((r) => `movement ${r.movement_id} on ${r.symbol}`).join(", ")}): move or delete that row if it is this trade, else enter this one by hand` };
  });
}

/**
 * A new trade of a name whose ticker something on file contradicts waits for the person; one on file stays, and one the
 * broker's list itself states on that ticker books.
 */
function holdContradictedNames(planned: readonly FintualPlannedMovement[]): FintualPlannedMovement[] {
  return planned.map((p) => {
    if (!isOpen(p) || !isNamedTrade(p.source) || !fundNameIsContradicted("fintual", p.source.fund_name)) return p;
    const [listed, stored] = [listedSymbolOfMail("fintual", p.source.message_id), storedSymbolForFundName("fintual", p.source.fund_name)];
    if (listed != null && stored != null && symbolKey(listed) === symbolKey(stored)) return p;
    return { ...p, code: "fund_name_contradicted" as const, requires_manual: `the ticker on file for "${p.source.fund_name}" is contradicted by what Fintual prints or by its trades on file: answer which it is under «Needs attention»` };
  });
}

/** Plans every bookable notification, oldest first so the ledger reads chronologically; the rest are nudges the caller reports. */
export function planFintualEmailMails(events: readonly BrokerNotification[]): FintualEmailBatchPlan {
  const fintual = events.filter((e) => brokerNotificationIsBookable(e) && !isFintualGoalMail(e));
  const ordered = [...fintual].sort(byMailTime);
  const booked = bookedTradesOfMails("fintual", ordered);
  const retiros = planOneRowPerRetiro(ordered);
  const moves = holdContradictedNames(neverBookedTwice(markFintualTradesOnFile(markFintualDuplicates(onBookedLegs(bookRetiros(retiros), booked))), booked));
  // The deposits come after: a wire checking → goal on file is the arrival's row and its investment's too.
  const goals = planFintualGoalMails(events, stoodFor(moves));
  const deposits = markFintualDepositsOnFile([...moves, ...goals.rows]);
  const planned = refuseOverdrawnGoals(refusePartCollisions(joinGoalRowsToTheirBalance(matchFintualDepositLines(deposits)))).sort((a, b) =>
    byMailTime(a.source, b.source)
  );
  // A deposit mail with no amount that found its line is told by it.
  const told = planned.filter((p) => p.requires_manual == null && !brokerNotificationIsBookable(p.source)).map((p) => p.source);
  return { planned, covered: [...goals.covered, ...told], open_deposits: deposits.flatMap((p) => openLineQuery(p) ?? []), stated_deposits: goals.deposits.flatMap((p) => (p.checking_line == null ? [] : [lineQuery(p, p.checking_line)])), open_retiros: retiros.flatMap((p) => awaiting(p) ?? []) };
}

/** {@link planFintualEmailMails} for a send about to be written: the matches its mails would not make together are taken back first. */
export function settleAndPlanFintualMails(events: readonly BrokerNotification[]): FintualEmailBatchPlan {
  forgetUnpaidFundSales();
  const messageIds = new Set(events.map((e) => e.message_id));
  const unplaced = events.filter((e) => e.kind === "withdrawal_paid" && !e.destination_account).map((e) => ({ message_id: e.message_id, paid_on: eventChileYmd(e) }));
  return planWithCertificadoPairsApart(events, () =>
    planUntilNothingReleased(
      () => planFintualEmailMails(events),
      (plan, released) =>
        releaseContestedDeposits("fintual", plan.open_deposits, messageIds, released, plan.stated_deposits) + releaseContestedRetiros(plan.open_retiros, messageIds, unplaced, released)
    )
  );
}

export function planFintualEmailBatch(events: readonly BrokerNotification[]): FintualPlannedMovement[] {
  return planFintualEmailMails(events).planned;
}

/** Joins a goal's single-leg row to the peso balance, in place: its day and note stay. */
function promoteGoalRow(movementId: number, fromAccountId: number, toAccountId: number, unitsDelta: string | null): void {
  const row = db.prepare(`SELECT note, units_delta FROM movements WHERE id = ?`).get(movementId) as { note: string | null; units_delta: number | null };
  const units = row.units_delta == null ? unitsDelta : Math.abs(row.units_delta);
  if (!promoteSingleLegToTransfer(movementId, { fromAccountId, toAccountId, note: row.note, evidence: "kept", unitsDelta: units, occurredOn: null })) {
    throw new Error(`Movement ${movementId} is no longer a goal's single-leg row — not joined to the peso balance`);
  }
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
  /** What the certificado's row had arrived as, by the index of the mail's row in its place. */
  const replacedArrivals = new Map<number, FlowArrival>();
  db.transaction(() => {
    for (const [index, p] of planned.entries()) {
      if (p.duplicate_of != null || p.requires_manual != null) continue;
      if (p.replaces_certificado_row != null) {
        replacedArrivals.set(index, movementArrival(p.replaces_certificado_row));
        deleteMovements([p.replaces_certificado_row]);
      }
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
      let accountId = p.account_id;
      if (p.create_goal_account) {
        const goal = ensureFintualNamedGoalAccount(p.create_goal_account.name, p.create_goal_account.apv_regime);
        if (p.create_goal_account.leg === "from") fromAccountId = goal;
        else if (p.create_goal_account.leg === "to") toAccountId = goal;
        else accountId = goal;
      }
      if (accountId != null) {
        const goalRowId = insertMovement({
          accountId,
          amount: p.amount,
          currency: p.currency,
          occurredOn: p.occurred_on,
          note: p.note,
          unitsDelta: p.units_delta,
          flowKind: p.flow_kind,
          evidence: APP_EVIDENCE,
        });
        movement_ids[index] = goalRowId;
        if (p.checking_line != null) {
          const unlisted = { mail_day: p.checking_line.occurred_on, window_end: p.checking_line.window_end };
          recordDepositMailClaim({ broker: "fintual", message_id: p.source.message_id, movement_id: goalRowId, unlisted });
        }
        continue;
      }
      if (fromAccountId == null || toAccountId == null) {
        throw new Error(`planned ${p.source.kind} on ${p.occurred_on} has unresolved legs`);
      }
      if (p.promote_movement_id != null && p.promote_goal_row) {
        promoteGoalRow(p.promote_movement_id, fromAccountId, toAccountId, p.units_delta);
        movement_ids[index] = p.promote_movement_id;
        continue;
      }
      // A withdrawal that found its bank leg rewrites that row instead of inserting: the money is
      // already in the ledger once, and a second row would be the double count this avoids.
      if (p.promote_movement_id != null && p.checking_line != null) {
        promoteCheckingLineToDeposit({
          broker: "fintual",
          message_id: p.source.message_id,
          movement_id: p.promote_movement_id,
          checking_account_id: fromAccountId,
          broker_account_id: toAccountId,
          occurred_on: p.occurred_on,
          mail_day: p.checking_line.occurred_on,
          window_end: p.checking_line.window_end,
          units_delta: p.units_delta,
          ...(p.joins_goal_row == null ? {} : { goal_row: p.joins_goal_row }),
        });
        movement_ids[index] = p.promote_movement_id;
        continue;
      }
      if (p.promote_split != null) {
        movement_ids[index] = promoteSplitCredits(p.promote_split, { fromAccountId, toAccountId, note: p.note, units: p.units_delta, occurredOn: p.occurred_on });
        continue;
      }
      if (p.promote_movement_id != null) {
        if (p.retiro_paid_on == null) throw new Error(`retiro ${p.source.message_id}: promoted with no payment day`);
        recordPromotedLine(p.promote_movement_id, { account_id: toAccountId, broker: "fintual", mail_day: p.retiro_paid_on, ...retiroLineDays(p.retiro_paid_on) });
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
        evidence: APP_EVIDENCE,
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
      if (p.checking_line != null) {
        recordDepositMailClaim({
          broker: "fintual",
          message_id: p.source.message_id,
          movement_id: movementId,
          unlisted: { mail_day: p.checking_line.occurred_on, window_end: p.checking_line.window_end },
        });
        resettleOpenBankHistoryGaps([fromAccountId], `deposit mail:${p.source.message_id}`);
      }
    }
    for (const [index, p] of planned.entries()) {
      const id = movement_ids[index];
      if (id == null || p.duplicate_of != null) continue;
      // The goal's own row, joined to the balance in place, is dated already.
      if (p.source.kind === "withdrawal_paid" && p.units_delta != null && !p.promote_goal_row) {
        recordFundSale(
          { message_id: p.source.message_id, paid_to: p.source.paid_to === "broker_balance" ? "balance" : "bank", paid_on: p.retiro_paid_on ?? eventChileYmd(p.source) },
          p.promote_split?.map((c) => c.id) ?? [id]
        );
      }
      movementArrivesAs(id, p.known_arrival);
      movementArrivesAs(id, replacedArrivals.get(index));
    }
  })();
  return { written: writable.length, movement_ids };
}
