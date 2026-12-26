/**
 * Racional movements from its notifications (`broker.notifications`, read from Racional's
 * e-mails by ingest) — the incremental path that needs no browser.
 *
 * Four mail kinds become ledger rows (all others report only):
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
 * Dividends are deliberately NOT booked from mail. «Recibiste USD $X en dividendos de TICKER»
 * (template since 2026-09-18) states the GROSS dividend, while Racional credits the net after
 * the 15% US withholding and the body carries no amount — booking the subject figure left
 * Racional USD 2,08 above the wallet on 2026-09-22 (SOXX 2,94 vs 2,50 credited, VEA 10,94 vs
 * 9,30). Both dividend templates are therefore nudges for the browser crawl, whose dividends
 * API prints gross, tax and net (`import:racional-movements` books the net and stores the
 * breakdown in `movement_dividend_details`).
 *
 * Dedupe is ledger-based (scans are re-read every run, like the Fintual import): a transfer of
 * the same legs/amount on the mail's own day is the same event, one row per mail (two same-day
 * mails of equal money are two events, each booked once). Mail dates are authoritative — there
 * is no bank-date skew on this side — so the window is same-day only. Money booked by another route or
 * in several rows is found by `brokerMoneyOnFile.ts`.
 */
import { minorAmountSql } from "./moneySql.js";
import { marketSymbol } from "./marketSymbols.js";
import { accountsWithEquityTicker } from "./accountEquityTicker.js";
import { createPanelAccount } from "./createPanelAccount.js";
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
import { newStockBucketSlug } from "./brokerInstruments.js";
import { notificationChileYmd } from "./brokerNotifications.js";
import { matchConversionsOnFile, matchDepositsOnFile, matchPartsOnFile, onFileAmbiguousReason, type OnFileVerdict } from "./brokerMoneyOnFile.js";
import { resettleOpenBankHistoryGaps } from "./bankHistoryGaps.js";
import { planUntilNothingReleased } from "./brokerLineRelease.js";
import { recordDepositMailClaim } from "./brokerMailTransfers.js";
import { claimedMovementId, depositLinesAmbiguousReason, matchDepositCheckingLines, promoteCheckingLineToDeposit, releaseContestedDeposits, type DepositMailQuery } from "./brokerDepositCheckingLines.js";

/** Same sanity band as the CC divisas mirror tier: an implied CLP/USD far outside is a parse bug. */
const FX_SANITY_MIN_CLP_PER_USD = 300;
const FX_SANITY_MAX_CLP_PER_USD = 2000;

const AMOUNT_TOLERANCE = 0.005;

export type RacionalEmailPlannedMovement = {
  source: BrokerNotification;
  kind: "deposit" | "conversion" | "buy" | "sell";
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
  /** A deposit: the last day a plain checking line dated after the mail may be it (`brokerDepositCheckingLines.ts`). */
  checking_line_window_end?: string;
  /** A deposit's mail day, when it takes its line's day. */
  checking_line_mail_day?: string;
  /** A deposit checking already lists as a plain line: that line becomes the transfer, in place. */
  promote_movement_id?: number;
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

/**
 * Bucket for an auto-created position: the one bucket every equity account bought through
 * Racional USD lives in. Zero or several distinct buckets → refuse (never guess placement).
 */
function racionalEquityBucketSlug(racionalUsdId: number): string | null {
  const rows = db
    .prepare(
      `SELECT DISTINCT pg.slug AS slug
       FROM movements m
       JOIN accounts a ON a.id = m.to_account_id
       JOIN portfolio_groups pg ON pg.id = a.primary_portfolio_group_id
       WHERE m.from_account_id = ? AND m.units_delta IS NOT NULL`
    )
    .all(racionalUsdId) as { slug: string }[];
  return rows.length === 1 ? rows[0]!.slug : null;
}

function racionalHoldsNoPosition(racionalUsdId: number): boolean {
  return db.prepare(`SELECT 1 FROM movements WHERE from_account_id = ? AND units_delta IS NOT NULL LIMIT 1`).get(racionalUsdId) === undefined;
}

/** Where a new Racional position is filed: Brokerage › Acciones for the first one, else beside its siblings. */
function racionalNewPositionBucket(racionalUsdId: number): string | null {
  return racionalHoldsNoPosition(racionalUsdId) ? newStockBucketSlug() : racionalEquityBucketSlug(racionalUsdId);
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
      open(r) && !isDeposit(r)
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
export function settleAndPlanRacionalMails(events: readonly BrokerNotification[]): RacionalEmailPlannedMovement[] {
  const messageIds = new Set(events.map((e) => e.message_id));
  return planUntilNothingReleased(
    () => planRacionalMails(events),
    (plan) => releaseContestedDeposits("racional", plan.open_deposits, messageIds)
  ).planned;
}

function planRacionalMails(events: readonly BrokerNotification[]): { planned: RacionalEmailPlannedMovement[]; open_deposits: DepositMailQuery[] } {
  const rows: RacionalEmailPlannedMovement[] = [];
  const candidates: LedgerCandidate[][] = [];
  const sorted = [...events].sort((a, b) => a.occurred_at.localeCompare(b.occurred_at));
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
    let row: RacionalEmailPlannedMovement;
    if (e.kind === "wallet_funded") row = planConversion(e);
    else if (e.kind === "buy") row = planBuy(e);
    else if (e.kind === "sell") row = planSell(e);
    // A dividend mail is a nudge for the browser crawl (its subject amount is gross — see the
    // module comment); portfolio_buy (CLP portafolio) is unmapped here.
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
  // A deposit no transfer stands for, held to the plain lines checking lists.
  const queries = settled.map(depositQuery);
  const lines = matchDepositCheckingLines(queries);
  const planned = settled.map((row, i) => {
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
      const holders = accountsWithEquityTicker(p.create_account.ticker);
      let position: number;
      if (holders.length === 1) {
        position = holders[0]!;
      } else if (holders.length === 0) {
        const created = createPanelAccount({
          account: {
            account_type: "equity",
            name: p.create_account.name,
            bucket_slug: p.create_account.bucket_slug,
            ticker: p.create_account.ticker,
            exclude_from_group_totals: false,
          },
        });
        position = created.account_id;
        result.accounts_created.push({
          ticker: p.create_account.ticker,
          account_id: created.account_id,
        });
      } else {
        throw new Error(`ticker ${p.create_account.ticker} became ambiguous during apply`);
      }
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
    result.inserted += 1;
    result.movement_ids.push(movementId);
  }
  return result;
}
