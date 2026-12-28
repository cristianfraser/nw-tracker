/**
 * Racional movements from its notifications (`broker.notifications`, read from Racional's
 * e-mails by ingest) — the incremental path that needs no browser.
 *
 * Five mail kinds become ledger rows (all others report only):
 * - «Tu depósito de CLP $X está listo para invertir» → checking → Racional CLP transfer. The
 *   mail is Racional confirming the money ARRIVED, so unlike an inbound wire there is no
 *   promised-but-missing risk; the bank's own listing of the debit is absorbed later by the
 *   checking importers' `superseded_by_transfer` skip (same mechanism as Fintual retiros).
 * - «Agregaste USD $Y a tu Billetera» → Racional CLP → Racional USD `fx_exchange`
 *   transfer (CLP from-leg from the body, USD counter leg from the subject). This event exists
 *   NOWHERE else — the app's movements list never shows conversions — so the mail is the only
 *   automatic source.
 * - «Invertiste en <name> (TICKER)» → Racional USD → equity transfer with `units_delta` and
 *   `stock_buy`. A ticker with no account yet is auto-created through the same
 *   `createPanelAccount` path the panel uses (bare-ticker name, sibling bucket), so
 *   `accounts.equity_ticker` resolution, nav seeding and EOD/live-quote sync enrolment all
 *   happen exactly as for a hand-created position.
 * - «Vendiste <name> (TICKER)» (first seen 2026-11-23) → equity → Racional USD transfer with
 *   `units_delta` and `stock_sell`, on the trade day. Racional pays the dollars a day later (T+1)
 *   and the mail names no settlement day; the ledger has no receivable, so the proceeds count as
 *   Racional USD from the trade. Only a position the ledger already holds is sold from.
 * - «Invertiste $X en tu Portafolio …» → the managed portfolio's purchase, in pesos: Racional CLP → its caja and
 *   → its fund (`racionalPortfolioPurchase.ts`).
 * Dividends are deliberately NOT booked from mail. «Recibiste USD $X en dividendos de TICKER»
 * (template since 2026-09-18) states the GROSS dividend, while Racional credits the net after
 * the 15% US withholding and the body carries no amount — booking the subject figure once left
 * Racional USD above the wallet by the withheld tax. Both dividend templates are therefore nudges for the browser crawl, whose dividends
 * API prints gross, tax and net (`import:racional-movements` books the net and stores the
 * breakdown in `movement_dividend_details`).
 *
 * Dedupe is ledger-based (scans are re-read every run, like the Fintual import): a transfer of
 * the same legs/amount on the mail's own day is the same event, one row per mail (two same-day
 * mails of equal money are two events, each booked once). Mail dates are authoritative — there
 * is no bank-date skew on this side — so the window is same-day only. Money booked by another route or
 * in several rows is found by `brokerMoneyOnFile.ts`.
 */
import { movementArrivesAs, type FlowArrival } from "./flows/flowFirstSeen.js";
import { minorAmountSql } from "./moneySql.js";
import { marketSymbol } from "./marketSymbols.js";
import { accountsWithEquityTicker } from "./accountEquityTicker.js";
import { db } from "./db.js";
import { insertMovement } from "./movementWrites.js";
import { claimLedgerRows, type LedgerCandidate } from "./matching/ledgerClaims.js";
import {
  accountOrNull,
  brokerAdapter,
  planDepositFromMail,
  racionalCashAccountId,
  racionalEquityAccountId,
} from "./brokerAdapter.js";
import type { BrokerNotification } from "nw-tracker-contracts";
import type { BrokerPlanRefusalCode } from "./brokerAccountsFromMail.js";
import { byMailTime, notificationChileYmd } from "./brokerNotifications.js";
import { ensureRacionalPosition, portfolioCajaClpAccountId, racionalNewPositionBucket } from "./racionalPortfolio.js";
import { portfolioPurchaseOnFile, portfolioSharesNeverProven, provenPurchaseShares } from "./racionalPortfolioPurchase.js";
import { matchConversionsOnFile, matchDepositsOnFile, matchPartsOnFile, onFileAmbiguousReason, type OnFileVerdict } from "./brokerMoneyOnFile.js";
import { resettleOpenBankHistoryGaps } from "./bankHistoryGaps.js";
import { planUntilNothingReleased, type ReleasedArrivals } from "./brokerLineRelease.js";
import { recordDepositMailClaim } from "./brokerMailTransfers.js";
import { claimedMovementId, depositLinesAmbiguousReason, matchDepositCheckingLines, promoteCheckingLineToDeposit, releaseContestedDeposits, type DepositMailQuery } from "./brokerDepositCheckingLines.js";
import { GENERATED_EVIDENCE } from "./flows/movementEvidence.js";

/** Same sanity band as the CC divisas mirror tier: an implied CLP/USD far outside is a parse bug. */
const FX_SANITY_MIN_CLP_PER_USD = 300;
const FX_SANITY_MAX_CLP_PER_USD = 2000;

const AMOUNT_TOLERANCE = 0.005;

export type RacionalEmailPlannedMovement = {
  source: BrokerNotification;
  /** A portfolio's purchase is one row per line of its mail, or one row whole (`portfolio_buy`) when it is on file or states no lines. */
  kind: "deposit" | "conversion" | "buy" | "sell" | "portfolio_buy" | "portfolio_fund" | "portfolio_cash";
  occurred_on: string;
  amount: number;
  currency: "clp" | "usd"; // convention-ok: Racional holds broker cash in pesos and dollars only
  counter_amount: number | null;
  counter_currency: "usd" | null;
  from_account_id: number | null;
  to_account_id: number | null;
  units_delta: string | null;
  flow_kind: string | null;
  note: string;
  /**
   * Set when the ticker has no account yet — applied atomically with the movement. A sale creates
   * its position as the leg the shares leave (`leg`): the proceeds are a fact the mail states, and
   * the shares no document states are recorded as missing (`positionOpeningHoldings.ts`).
   */
  create_account: { ticker: string; name: string; bucket_slug: string; leg?: "from" } | null;
  duplicate_of: number | null;
  /** The rows on file that add up to it, when it is stored in parts (`duplicate_of` is the first). */
  duplicate_parts?: number[];
  requires_manual: string | null;
  /** The typed refusal of a row left for later (`BrokerNotificationPlanRow.code`). */
  code?: BrokerPlanRefusalCode;
  /** A portfolio's fund whose sale is on file: the day from which a read of Racional's list proves its shares. */
  list_read_needed_from?: string;
  /** A deposit: the last day a plain checking line dated after the mail may be it (`brokerDepositCheckingLines.ts`). */
  checking_line_window_end?: string;
  /** A deposit's mail day, when it takes its line's day. */
  checking_line_mail_day?: string;
  /** A deposit checking already lists as a plain line: that line becomes the transfer, in place. */
  promote_movement_id?: number;
  /** What the money had arrived as, when its transfer was taken back in this same send (`brokerLineRelease.ts`). */
  known_arrival?: FlowArrival;
};

function tryRacionalCashAccountId(currency: "clp" | "usd"): number | null { // convention-ok: Racional holds broker cash in pesos and dollars only
  return accountOrNull(() => racionalCashAccountId(currency));
}

const mailChileYmd = notificationChileYmd;

const stmtSameDayTransfers = db.prepare(
  `SELECT id, ${minorAmountSql("amount_minor", "currency")} AS amount, ${minorAmountSql("counter_amount_minor", "counter_currency")} AS counter_amount FROM movements
   WHERE occurred_on = ? AND from_account_id = ? AND to_account_id = ? AND currency = ?`
);

/** Transfers of the row's legs and amount on its own day: what may already stand for its mail. */
function sameDayCandidates(p: RacionalEmailPlannedMovement): LedgerCandidate[] {
  if (p.requires_manual != null || p.from_account_id == null || p.to_account_id == null) return [];
  const rows = stmtSameDayTransfers.all(
    p.occurred_on,
    p.from_account_id,
    p.to_account_id,
    p.currency
  ) as { id: number; amount: number }[];
  return rows
    .filter((r) => Math.abs(Number(r.amount) - p.amount) <= AMOUNT_TOLERANCE)
    .map((r) => ({ id: r.id, distance: 0 }));
}

function planDeposit(event: BrokerNotification): { row: RacionalEmailPlannedMovement; candidates: LedgerCandidate[] } {
  const occurredOn = mailChileYmd(event);
  const base: RacionalEmailPlannedMovement = {
    source: event,
    kind: "deposit",
    occurred_on: occurredOn,
    amount: event.amount ?? 0,
    currency: "clp",
    counter_amount: null,
    counter_currency: null,
    from_account_id: null,
    to_account_id: null,
    units_delta: null,
    flow_kind: null,
    note: `Racional e-mail: depósito desde cuenta corriente (${occurredOn})`,
    create_account: null,
    duplicate_of: null,
    requires_manual: null,
  };
  if (event.amount == null || !(event.amount > 0)) {
    return { row: { ...base, requires_manual: "deposit mail carries no amount" }, candidates: [] };
  }
  const { ledger_candidates, ...deposit } = planDepositFromMail(brokerAdapter("racional"), occurredOn, event.amount);
  return { row: { ...base, ...deposit }, candidates: deposit.requires_manual == null ? ledger_candidates : [] };
}

function planConversion(event: BrokerNotification): RacionalEmailPlannedMovement {
  const occurredOn = mailChileYmd(event);
  const base: RacionalEmailPlannedMovement = {
    source: event,
    kind: "conversion",
    occurred_on: occurredOn,
    amount: event.clp_amount ?? 0,
    currency: "clp",
    counter_amount: event.amount,
    counter_currency: "usd",
    from_account_id: null,
    to_account_id: null,
    units_delta: null,
    flow_kind: "fx_exchange",
    note: `Racional e-mail: compra de dólares (${occurredOn})`,
    create_account: null,
    duplicate_of: null,
    requires_manual: null,
  };
  if (event.amount == null || !(event.amount > 0)) {
    return { ...base, requires_manual: "conversion mail carries no USD amount" };
  }
  if (event.clp_amount == null || !(event.clp_amount > 0)) {
    return {
      ...base,
      requires_manual:
        "conversion mail preview carries no CLP leg — enter the compra by hand with the pesos " +
        "shown in the mail",
    };
  }
  const impliedFx = event.clp_amount / event.amount;
  if (impliedFx < FX_SANITY_MIN_CLP_PER_USD || impliedFx > FX_SANITY_MAX_CLP_PER_USD) {
    return {
      ...base,
      requires_manual: `implied fx ${impliedFx.toFixed(2)} CLP/USD is outside the sanity band`,
    };
  }
  const racionalClp = tryRacionalCashAccountId("clp");
  const racionalUsd = tryRacionalCashAccountId("usd");
  if (racionalClp == null || racionalUsd == null) {
    return { ...base, requires_manual: "Racional cash accounts not found" };
  }
  base.from_account_id = racionalClp;
  base.to_account_id = racionalUsd;
  return base;
}

function planBuy(event: BrokerNotification): RacionalEmailPlannedMovement {
  const occurredOn = mailChileYmd(event);
  const base: RacionalEmailPlannedMovement = {
    source: event,
    kind: "buy",
    occurred_on: occurredOn,
    amount: event.amount ?? 0,
    currency: "usd",
    counter_amount: null,
    counter_currency: null,
    from_account_id: null,
    to_account_id: null,
    units_delta: event.units,
    flow_kind: "stock_buy",
    note: `Racional e-mail: compra ${event.units ?? "?"} ${event.ticker ?? "?"} (${occurredOn})`,
    create_account: null,
    duplicate_of: null,
    requires_manual: null,
  };
  if (!event.ticker) return { ...base, requires_manual: "buy mail carries no ticker" };
  if (event.amount == null || !(event.amount > 0) || !event.units) {
    return { ...base, requires_manual: "buy mail carries no amount/units (body not parsed)" };
  }
  if (event.price != null && event.price > 0) {
    const implied = Number(event.units) * event.price;
    if (Math.abs(implied - event.amount) > Math.max(1, event.amount * 0.01)) {
      return {
        ...base,
        requires_manual:
          `units × price = ${implied.toFixed(2)} disagrees with amount ${event.amount.toFixed(2)}`,
      };
    }
  }
  const racionalUsd = tryRacionalCashAccountId("usd");
  if (racionalUsd == null) return { ...base, requires_manual: "Racional USD account not found" };
  base.from_account_id = racionalUsd;

  const holders = accountsWithEquityTicker(event.ticker);
  if (holders.length > 1) {
    return {
      ...base,
      requires_manual: `ticker ${event.ticker} matches ${holders.length} accounts — resolve first`,
    };
  }
  if (holders.length === 1) {
    base.to_account_id = holders[0]!;
  } else {
    // No Racional position yet (a first buy): Brokerage › Acciones, where every broker's new stock is filed.
    const bucket = racionalNewPositionBucket(racionalUsd);
    if (!bucket) {
      return {
        ...base,
        requires_manual:
          `no account for ticker ${event.ticker} and no unambiguous sibling bucket to create it ` +
          `in — create the position in the panel first`,
      };
    }
    if (marketSymbol(event.ticker) == null) {
      return {
        ...base,
        requires_manual: `ticker ${event.ticker} is not registered in market_symbols — run \`npm run register:market-symbols -w nw-tracker-server\``,
      };
    }
    base.create_account = { ticker: event.ticker, name: event.ticker, bucket_slug: bucket };
  }
  return base;
}

function planSell(event: BrokerNotification): RacionalEmailPlannedMovement {
  const occurredOn = mailChileYmd(event);
  const base: RacionalEmailPlannedMovement = {
    source: event,
    kind: "sell",
    occurred_on: occurredOn,
    amount: event.amount ?? 0,
    currency: "usd",
    counter_amount: null,
    counter_currency: null,
    from_account_id: null,
    to_account_id: null,
    units_delta: event.units,
    flow_kind: "stock_sell",
    note: `Racional e-mail: venta ${event.units ?? "?"} ${event.ticker ?? "?"} (${occurredOn})`,
    create_account: null,
    duplicate_of: null,
    requires_manual: null,
  };
  if (!event.ticker) return { ...base, requires_manual: "sell mail carries no ticker" };
  if (event.amount == null || !(event.amount > 0) || !event.units) {
    return { ...base, requires_manual: "sell mail carries no amount/units (body not parsed)" };
  }
  if (event.price != null && event.price > 0) {
    const implied = Number(event.units) * event.price;
    if (Math.abs(implied - event.amount) > Math.max(1, event.amount * 0.01)) {
      return {
        ...base,
        requires_manual:
          `units × price = ${implied.toFixed(2)} disagrees with amount ${event.amount.toFixed(2)}`,
      };
    }
  }
  const racionalUsd = tryRacionalCashAccountId("usd");
  if (racionalUsd == null) return { ...base, requires_manual: "Racional USD account not found" };
  base.to_account_id = racionalUsd;
  const ticker = event.ticker;
  let holder: number | null;
  try {
    holder = accountOrNull(() => racionalEquityAccountId(ticker));
  } catch (e) {
    return { ...base, requires_manual: `cannot tell which position sold ${ticker}: ${(e as Error).message}` };
  }
  if (holder == null) {
    const bucket = racionalNewPositionBucket(racionalUsd);
    if (!bucket) {
      return { ...base, requires_manual: `no account for ticker ${ticker} and no unambiguous sibling bucket to create it in — create the position in the panel first` };
    }
    if (marketSymbol(ticker) == null) {
      return { ...base, requires_manual: `ticker ${ticker} is not registered in market_symbols — run \`npm run register:market-symbols -w nw-tracker-server\`` };
    }
    return { ...base, create_account: { ticker, name: ticker, bucket_slug: bucket, leg: "from" } };
  }
  base.from_account_id = holder;
  return base;
}

/** The rows of a portfolio's purchase mail. `taken`: movements another purchase mail of the batch stands for. */
function planPortfolioBuy(event: BrokerNotification, taken: Set<number>): RacionalEmailPlannedMovement[] {
  const occurredOn = mailChileYmd(event);
  const row = (kind: RacionalEmailPlannedMovement["kind"], amount: number, what: string): RacionalEmailPlannedMovement => ({
    source: event,
    kind,
    occurred_on: occurredOn,
    amount,
    currency: "clp",
    counter_amount: null,
    counter_currency: null,
    from_account_id: null,
    to_account_id: null,
    units_delta: null,
    flow_kind: null,
    note: `Racional e-mail: ${what} (${occurredOn})`,
    create_account: null,
    duplicate_of: null,
    requires_manual: null,
  });
  if (event.amount == null || !(event.amount > 0)) return [{ ...row("portfolio_buy", 0, "inversión en portafolio"), requires_manual: "portfolio mail carries no amount" }];
  const whole = row("portfolio_buy", event.amount, "inversión en portafolio");
  const racionalClp = tryRacionalCashAccountId("clp");
  if (racionalClp == null) return [{ ...whole, requires_manual: "Racional CLP account not found" }];
  const caja = portfolioCajaClpAccountId();
  const onFile = portfolioPurchaseOnFile(racionalClp, caja, occurredOn, event.amount, taken);
  if (onFile != null) {
    for (const id of onFile) taken.add(id);
    return [{ ...whole, from_account_id: racionalClp, duplicate_of: onFile[0]!, ...(onFile.length > 1 ? { duplicate_parts: onFile } : {}) }];
  }
  if (event.portfolio == null) return [{ ...whole, requires_manual: "the mail's body gives no list of funds and caja that adds up to it — enter the purchase by hand" }];
  const rows = event.portfolio.positions.map((p): RacionalEmailPlannedMovement => {
    const bought = { ...row("portfolio_fund", p.amount, `compra ${p.ticker} del portafolio`), from_account_id: racionalClp, flow_kind: "stock_buy" };
    try {
      return { ...bought, to_account_id: accountOrNull(() => racionalEquityAccountId(p.ticker)) };
    } catch (e) {
      return { ...bought, requires_manual: `cannot tell which position holds ${p.ticker}: ${(e as Error).message}` };
    }
  });
  if (event.portfolio.cash > 0) {
    rows.push({
      ...row("portfolio_cash", event.portfolio.cash, "caja del portafolio"),
      from_account_id: racionalClp,
      to_account_id: caja,
      ...(caja == null ? { requires_manual: "no single portafolio caja account to put the money in" } : {}),
    });
  }
  return rows;
}

/** The fund rows of the batch's portfolio purchases, with the shares the documents prove or waiting for them. */
function withPortfolioShares(rows: readonly RacionalEmailPlannedMovement[]): RacionalEmailPlannedMovement[] {
  const purchases = [...new Set(rows.filter((r) => r.source.kind === "portfolio_buy").map((r) => r.source))];
  return rows.map((r) => {
    if (r.kind !== "portfolio_fund" || r.duplicate_of != null || r.requires_manual != null) return r;
    const cash = rows.find((c) => c.kind === "portfolio_cash" && c.source === r.source && c.requires_manual == null);
    const proof =
      r.to_account_id == null || r.from_account_id == null || cash?.to_account_id == null
        ? null
        : provenPurchaseShares({
            purchases,
            day: r.occurred_on,
            positionId: r.to_account_id,
            racionalClpId: r.from_account_id,
            cajaId: cash.to_account_id,
            cajaRowId: cash.duplicate_of,
          });
    if (proof != null && "shares" in proof) return { ...r, units_delta: proof.shares, note: `${r.note}: ${proof.shares} acciones, las que vendió su liquidación` };
    return {
      ...r,
      ...(proof != null ? { list_read_needed_from: proof.list_read_needed_from } : {}),
      code: "portfolio_shares_unstated" as const,
      requires_manual: portfolioSharesNeverProven(purchases)
        ? "the mail states the pesos and not the shares, and with several purchases or funds no sale proves which bought how many: enter the purchase by hand"
        : "the mail states the pesos and not the shares: it books by itself about a month after the whole portfolio is sold, or enter the purchase by hand",
    };
  });
}

/** The row as what the ledger holds of its money makes it: that row's duplicate, or a person's. */
function withOnFile(row: RacionalEmailPlannedMovement, verdict: OnFileVerdict | null | undefined): RacionalEmailPlannedMovement {
  if (verdict == null) return row;
  if ("ambiguous" in verdict) return { ...row, requires_manual: onFileAmbiguousReason(verdict.ambiguous) };
  return { ...row, duplicate_of: verdict.rows[0]!, ...(verdict.rows.length > 1 ? { duplicate_parts: verdict.rows } : {}) };
}

const stoodFor = (rows: readonly RacionalEmailPlannedMovement[]): Set<number> =>
  new Set(rows.flatMap((r) => (r.duplicate_of == null ? [] : (r.duplicate_parts ?? [r.duplicate_of]))));

/** The rows no transfer of their own accounts stands for, held to the same money booked by another route or in parts. */
function markOnFileByAnyRoute(rows: readonly RacionalEmailPlannedMovement[]): RacionalEmailPlannedMovement[] {
  const open = (r: RacionalEmailPlannedMovement) => r.duplicate_of == null && r.requires_manual == null && r.from_account_id != null && r.to_account_id != null;
  const isDeposit = (r: RacionalEmailPlannedMovement) => r.kind === "deposit";
  const parts = matchPartsOnFile(
    rows.map((r) =>
      open(r) && !isDeposit(r) && r.source.kind !== "portfolio_buy"
        ? {
            occurred_on: r.occurred_on,
            from_account_id: r.from_account_id!,
            to_account_id: r.to_account_id!,
            currency: r.currency,
            amount: r.amount,
            second: r.kind === "conversion" ? { of: "counter", value: r.counter_amount! } : { of: "units", value: r.units_delta! },
          }
        : null
    ),
    stoodFor(rows.filter((r) => !isDeposit(r)))
  );
  const inParts = rows.map((r, i) => withOnFile(r, parts[i]));
  const conversions = matchConversionsOnFile(
    "racional",
    inParts.map((r) => (open(r) && r.kind === "conversion" ? { occurred_on: r.occurred_on, pesos: r.amount, dollars: r.counter_amount! } : null)),
    stoodFor(inParts.filter((r) => !isDeposit(r)))
  );
  const converted = inParts.map((r, i) => withOnFile(r, conversions[i]));
  const deposits = matchDepositsOnFile(
    "racional",
    converted.map(depositQuery),
    stoodFor(converted.filter(isDeposit)),
    stoodFor(converted.filter((r) => r.kind === "conversion"))
  );
  return converted.map((r, i) => withOnFile(r, deposits[i]));
}

function depositQuery(row: RacionalEmailPlannedMovement): DepositMailQuery | null {
  if (row.kind !== "deposit" || row.duplicate_of != null || row.requires_manual != null || row.from_account_id == null || row.checking_line_window_end == null) return null;
  return { broker: "racional", message_id: row.source.message_id, occurred_on: row.occurred_on, amount: row.amount, checking_account_ids: [row.from_account_id], window_end: row.checking_line_window_end, arrived_in: row.to_account_id ?? "" };
}

/**
 * Plan the writable Racional notifications (mail order — deposit → conversion → buy / sell).
 *
 * A row already in the ledger is a duplicate, one ledger row standing for one mail across the
 * whole batch (`claimLedgerRows`): two real same-day conversions or buys of the same money are
 * two rows, and a deposit's transfer is claimed by the nearest deposit mail only. A deposit no
 * transfer stands for keeps its own verdict (a debit checking already lists is for a human).
 */
export function planRacionalEmailMovements(
  events: readonly BrokerNotification[]
): RacionalEmailPlannedMovement[] {
  return planRacionalMails(events).planned;
}

/** {@link planRacionalEmailMovements} for a send about to be written: the matches its mails would not make together are taken back first. */
export function settleAndPlanRacionalMails(events: readonly BrokerNotification[], known: ReleasedArrivals = new Map()): RacionalEmailPlannedMovement[] {
  const messageIds = new Set(events.map((e) => e.message_id));
  return planUntilNothingReleased(
    () => planRacionalMails(events),
    (plan, released) => releaseContestedDeposits("racional", plan.open_deposits, messageIds, released),
    known
  ).planned;
}

function planRacionalMails(events: readonly BrokerNotification[]): { planned: RacionalEmailPlannedMovement[]; open_deposits: DepositMailQuery[] } {
  const rows: RacionalEmailPlannedMovement[] = [];
  const candidates: LedgerCandidate[][] = [];
  const portfolioRowsOnFile = new Set<number>();
  const sorted = [...events].sort(byMailTime);
  for (const e of sorted) {
    if (e.kind === "deposit") {
      const { row, candidates: onFile } = planDeposit(e);
      // A deposit matched to its line is that transfer, wherever the bank dated it: a nearer mail may not take it.
      const claimed = claimedMovementId(e.message_id);
      if (claimed != null) {
        rows.push({ ...row, duplicate_of: claimed, requires_manual: null });
        candidates.push([]);
        continue;
      }
      rows.push(row);
      candidates.push(onFile);
      continue;
    }
    if (e.kind === "portfolio_buy") {
      for (const line of planPortfolioBuy(e, portfolioRowsOnFile)) {
        rows.push(line);
        candidates.push(line.duplicate_of == null ? sameDayCandidates(line) : []);
      }
      continue;
    }
    let row: RacionalEmailPlannedMovement;
    if (e.kind === "wallet_funded") row = planConversion(e);
    else if (e.kind === "buy") row = planBuy(e);
    else if (e.kind === "sell") row = planSell(e);
    // A dividend mail is a nudge for the browser crawl (its subject amount is gross — see the
    // module comment).
    else continue;
    rows.push(row);
    candidates.push(sameDayCandidates(row));
  }
  const claimed = claimLedgerRows(candidates, stoodFor(rows));
  const settled = markOnFileByAnyRoute(
    rows.map((row, i) => {
      const id = claimed[i];
      return id == null ? row : { ...row, duplicate_of: id, requires_manual: null, code: undefined };
    })
  );
  const withShares = withPortfolioShares(settled);
  // A deposit no transfer stands for, held to the plain lines checking lists.
  const queries = withShares.map(depositQuery);
  const lines = matchDepositCheckingLines(queries);
  const planned = withShares.map((row, i) => {
    const verdict = lines[i];
    if (verdict == null) return row;
    if ("duplicate_of" in verdict) return { ...row, duplicate_of: verdict.duplicate_of };
    if ("ambiguous" in verdict) return { ...row, code: "checking_line_ambiguous" as const, requires_manual: depositLinesAmbiguousReason(verdict.ambiguous) };
    return { ...row, occurred_on: verdict.occurred_on, checking_line_mail_day: row.occurred_on, promote_movement_id: verdict.promote_movement_id };
  });
  return { planned, open_deposits: queries.flatMap((q) => q ?? []) };
}

export type RacionalEmailApplyResult = {
  inserted: number;
  duplicates: number;
  accounts_created: { ticker: string; account_id: number }[];
  movement_ids: number[];
};

export function applyRacionalEmailMovements(
  planned: readonly RacionalEmailPlannedMovement[]
): RacionalEmailApplyResult {
  const result: RacionalEmailApplyResult = {
    inserted: 0,
    duplicates: 0,
    accounts_created: [],
    movement_ids: [],
  };
  for (const p of planned) {
    if (p.duplicate_of != null) {
      result.duplicates += 1;
      continue;
    }
    if (p.requires_manual != null) continue;

    let toAccountId = p.to_account_id;
    let fromAccountId = p.from_account_id;
    if (p.create_account) {
      // Re-check inside the apply: an earlier planned row in this same batch may have created it.
      const { account_id: position, created } = ensureRacionalPosition(p.create_account.ticker, p.create_account.name, p.create_account.bucket_slug);
      if (created) result.accounts_created.push({ ticker: p.create_account.ticker, account_id: position });
      if (p.create_account.leg === "from") fromAccountId = position;
      else toAccountId = position;
    }
    if (fromAccountId == null || toAccountId == null) {
      throw new Error(`planned ${p.kind} on ${p.occurred_on} has unresolved legs`);
    }
    if (p.promote_movement_id != null) {
      if (p.checking_line_mail_day == null || p.checking_line_window_end == null) throw new Error(`deposit ${p.source.message_id}: promoted with no mail day or window`);
      promoteCheckingLineToDeposit({
        broker: "racional",
        message_id: p.source.message_id,
        movement_id: p.promote_movement_id,
        checking_account_id: fromAccountId,
        broker_account_id: toAccountId,
        occurred_on: p.occurred_on,
        mail_day: p.checking_line_mail_day,
        window_end: p.checking_line_window_end,
      });
      movementArrivesAs(p.promote_movement_id, p.known_arrival);
      result.inserted += 1;
      result.movement_ids.push(p.promote_movement_id);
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
      evidence: GENERATED_EVIDENCE,
    });
    if (p.checking_line_window_end != null) {
      recordDepositMailClaim({
        broker: "racional",
        message_id: p.source.message_id,
        movement_id: movementId,
        unlisted: { mail_day: p.occurred_on, window_end: p.checking_line_window_end },
      });
      resettleOpenBankHistoryGaps([fromAccountId], `deposit mail:${p.source.message_id}`);
    }
    movementArrivesAs(movementId, p.known_arrival);
    result.inserted += 1;
    result.movement_ids.push(movementId);
  }
  return result;
}
