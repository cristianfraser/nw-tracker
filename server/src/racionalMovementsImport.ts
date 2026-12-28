/**
 * Racional's movement list (`broker.movements`, decoded from the crawl by ingest) → ledger.
 *
 * Report-first like every other document importer here; `apply` writes. The shapes it
 * produces were taken from the movements Racional trades already have in the ledger, not
 * invented — a buy is a transfer `Racional USD → <equity account>` carrying `units_delta`
 * (for example: a dollar amount of one ticker and its share count), a dividend is the same
 * transfer reversed with no units, and a CLP deposit lands on Racional CLP.
 *
 * **Incremental by design.** The app lists movements newest-first, so the crawl stops at the
 * first row of the last read the server applied (ingest's crawl cursor). Content dedupe is still
 * applied as a safety net: a read sent again must not double-import.
 *
 * **One read never blocks another.** Ingest sends each staged read on its own and keeps the
 * ones that did not apply cleanly for the next run, so a read that cannot be imported (a trade
 * listed without its share count that the ledger does not already hold, an unmapped kind) is
 * reported and fails the step while later reads still apply — until
 * 2026-09-27 one unopened row threw in planning and blocked everything behind it every night.
 *
 * **A row that lacks its account holds back only itself** (`held`): the position or caja the list states is
 * created first (`racionalPortfolio.ts`), and a row whose instrument nothing resolves waits, with the rest of
 * its own «Retiro», while the others are written. The read is not clean until it books, so it stays staged and is sent again.
 * So does a corporate event, which names no instrument, until its split is on the ledger (`waiting`).
 */
import { minorAmountSql } from "./moneySql.js";
import type {
  BrokerDividend,
  BrokerMovement,
  BrokerMovementsApplyDetails,
  BrokerMovementsPayload,
} from "nw-tracker-contracts";
import { chileCalendarTodayYmd, chileWallClockAt } from "./chileDate.js";
import { recordUnbookedCash, type BrokerUnbookedCash, type UnbookedCashKind } from "./brokerUnbookedCash.js";
import { clpCashBalanceLive } from "./clpCashAccounts.js";
import { brokerCleanThrough, recordBrokerCleanRead } from "./brokerReadCoverage.js";
import { db } from "./db.js";
import { insertMovement } from "./movementWrites.js";
import { recordFlowEventTimeForMovement } from "./flows/flowEventTimes.js";
import { ensureBrokerCashAccounts } from "./brokerAccountsFromMail.js";
import { racionalCashAccountId, racionalEquityAccountId } from "./brokerAdapter.js";
import {
  dividendMovementCurrency,
  upsertMovementDividendDetail,
  type DividendDetailUpsertOutcome,
  type MovementDividendDetailInput,
} from "./movementDividendDetails.js";
import { pesosOrDollars } from "./ingestCurrencies.js";
import { ensureListedAccounts, portfolioCajaClpAccountId, type ListedInstrumentRegistration } from "./racionalPortfolio.js";
import { claimLedgerRows } from "./matching/ledgerClaims.js";
import { daysBetweenIso } from "nw-tracker-contracts/formats/dates";
import { isHomeCurrency } from "./displayUnits.js";
import { GENERATED_EVIDENCE } from "./flows/movementEvidence.js";

type RacionalMovement = BrokerMovement;
type RacionalScrapedDividend = BrokerDividend;

export type RacionalPlannedMovement = {
  source: RacionalMovement;
  /** Null for kinds that are recorded as a single-leg row rather than a transfer. */
  from_account_id: number | null;
  to_account_id: number | null;
  account_id: number | null;
  amount: number;
  currency: "clp" | "usd"; // convention-ok: Racional lists amounts in pesos or dollars only
  units_delta: string | null;
  flow_kind: string | null;
  note: string;
  duplicate_of: number | null;
  /**
   * Reported but never written automatically. Cash in and out of Racional has a counterpart on
   * a real bank account (the ledger models it as a checking→Racional transfer),
   * and that side arrives through the checking importer. Writing this half here would
   * either double-count the checking leg or invent a transfer from an account the feed never
   * names — so these are surfaced for the existing mirror-pairs flow to link instead, unless
   * the ledger already holds them (`markCashLegDuplicate`: Racional's mails book most of them).
   */
  requires_manual: string | null;
  /**
   * The ledger and the feed DISAGREE about a movement that exists on both sides (same day,
   * same legs, different amount). Unlike `requires_manual`, which is by design for cash legs,
   * a conflict is a data error and fails the import step so it surfaces as a notification —
   * a dividend booked gross from mail against the feed's net once sat as an «ok» log line for
   * four days.
   */
  conflict: string | null;
  /**
   * The movement would have to be WRITTEN, and cannot be: it is incomplete (a trade listed
   * without its share count, a dividend without its paying position — see
   * `RacionalMovement.incomplete`) and no ledger movement already covers it. Fails the whole
   * file: nothing from it is written and the watermark does not move past it.
   */
  blocked: string | null;
  /** The row's account is not on file and could not be created: nothing is written for it, the other rows are. */
  held?: string;
  /** What the row waits for: a document that says what it was. Nothing is written for it, the other rows are. */
  waiting?: string;
};

/**
 * Every ledger transfer on the same day between the same two accounts.
 *
 * Matching a single row by exact amount is not enough: one purchase the feed reports as a single
 * line can exist in the ledger as TWO rows that add up to it, and another can be recorded at a
 * figure slightly off the feed's. An exact-row check misses both and would happily import a second
 * copy of each. Summing the day instead recognises a split, and any leftover difference becomes a
 * review flag rather than a silent duplicate.
 */
const findTransfersOnDay = db.prepare(
  `SELECT id, ${minorAmountSql("amount_minor", "currency")} AS amount, units_delta FROM movements
   WHERE occurred_on = ? AND from_account_id = ? AND to_account_id = ? AND currency = ?`
);

/**
 * Map one Racional movement onto the ledger's own shape.
 *
 * Deposits/withdrawals deliberately produce a SINGLE-LEG row on the Racional cash account: the
 * counterpart is a checking-account movement that arrives through its own cartola import, and
 * inventing the transfer here would double-count it. The mirror-pairs tool is what links the
 * two legs afterwards, exactly as it does for every other historical transfer.
 */
/** Holders' split rows within three days of a day (a list row's day vs the ex-date). */
const stmtSplitRowsNear = db.prepare(
  `SELECT id FROM movements WHERE flow_kind = 'stock_split'
     AND ABS(julianday(occurred_on) - julianday(?)) <= 3 ORDER BY id`
);

export function planRacionalMovement(movement: RacionalMovement): RacionalPlannedMovement {
  // Racional's cash accounts are pesos and dollars.
  const currency = pesosOrDollars(movement.currency, "broker.movements (racional)");
  const note = [
    `Racional ${movement.title}`,
    movement.order_id ? `orden ${movement.order_id}` : null,
    movement.price != null ? `${movement.units} @ ${currency === "usd" ? "US$" : "$"}${movement.price}` : null, // convention-ok: Racional lists amounts in pesos or dollars only
  ]
    .filter(Boolean)
    .join(" · ");

  const base = {
    source: movement,
    amount: movement.amount,
    currency: currency,
    units_delta: null as string | null,
    flow_kind: null as string | null,
    from_account_id: null as number | null,
    to_account_id: null as number | null,
    account_id: null as number | null,
    note,
    duplicate_of: null as number | null,
    requires_manual: null as string | null,
    conflict: null as string | null,
    blocked: null as string | null,
  };

  // A trade or dividend without its instrument keeps only the leg it knows (Racional cash): the
  // row can still be recognised in the ledger, and is never written (`blocked`).
  if (movement.ticker != null && (movement.kind === "buy" || movement.kind === "sell" || movement.kind === "dividend")) {
    try {
      racionalEquityAccountId(movement.ticker);
    } catch (e) {
      return { ...base, account_id: racionalCashAccountId(currency), held: e instanceof Error ? e.message : String(e) };
    }
  }
  const equityAccount = () => (movement.ticker ? racionalEquityAccountId(movement.ticker) : null);
  switch (movement.kind) {
    case "buy":
      return {
        ...base,
        from_account_id: racionalCashAccountId(currency),
        to_account_id: equityAccount(),
        units_delta: movement.units,
        flow_kind: "stock_buy",
      };
    case "sell":
      return {
        ...base,
        from_account_id: equityAccount(),
        to_account_id: racionalCashAccountId(currency),
        units_delta: movement.units,
        flow_kind: "stock_sell",
      };
    case "dividend":
      // The list row is just "Dividendo" — the paying instrument comes from the row's own
      // dividend record (its detail). Attributing it to the wrong position would misstate that holding's
      // return, so a dividend without one is never booked against cash alone.
      return {
        ...base,
        from_account_id: equityAccount(),
        to_account_id: racionalCashAccountId(currency),
        flow_kind: "dividend_payout",
      };
    case "interest":
      return {
        ...base,
        account_id: racionalCashAccountId(currency),
        flow_kind: "savings_earnings",
      };
    case "fee": {
      // Racional's monthly comisión is charged to the PORTAFOLIO caja (the app's fee detail says
      // «Distribución por portafolios»), not the Stocks wallet — and it is a P/L cost, so it
      // carries `cash_fee` (nets against interest; never reads as a capital withdrawal).
      if (currency === "clp") { // convention-ok: Racional lists amounts in pesos or dollars only
        const caja = portfolioCajaClpAccountId();
        if (caja == null) {
          return {
            ...base,
            account_id: racionalCashAccountId("clp"),
            amount: -Math.abs(movement.amount),
            flow_kind: "cash_fee",
            held: "no single portafolio caja account to charge the comisión to",
          };
        }
        return {
          ...base,
          account_id: caja,
          amount: -Math.abs(movement.amount),
          flow_kind: "cash_fee",
        };
      }
      // USD single-leg rows are stored positive with direction in flow_kind.
      return {
        ...base,
        account_id: racionalCashAccountId("usd"),
        amount: Math.abs(movement.amount),
        flow_kind: "cash_fee",
      };
    }
    case "deposit":
      return {
        ...base,
        account_id: racionalCashAccountId(currency),
        requires_manual:
          "cash from a bank account — link it to the checking side in /panel/mirror-pairs",
      };
    case "withdrawal":
      return {
        ...base,
        account_id: racionalCashAccountId(currency),
        amount: -Math.abs(movement.amount),
        requires_manual:
          "cash to a bank account — link it to the checking side in /panel/mirror-pairs",
      };
    case "portfolio_cash_withdrawal": {
      // A liquidated portfolio's caja goes back to the wallet: a plain transfer caja → Racional
      // CLP, the mirror of the transfer that funded the caja when the portfolio was bought.
      // The ETF's sale rides beside it as the `sell` of the same row.
      if (currency !== "clp") { // convention-ok: Racional lists amounts in pesos or dollars only
        throw new Error(
          `Racional portfolio caja withdrawal (${movement.occurred_on}, ${movement.title}) is in ${currency} — ` +
            `only a CLP caja is mapped`
        );
      }
      const caja = portfolioCajaClpAccountId();
      if (caja == null) {
        return {
          ...base,
          to_account_id: racionalCashAccountId("clp"),
          held: "no single portafolio caja account to return the money from",
        };
      }
      return { ...base, from_account_id: caja, to_account_id: racionalCashAccountId("clp") };
    }
    case "corporate_action": {
      // The list row names no instrument. The only corporate event Racional has listed is a
      // split, which its mail or Yahoo records with each holder's `stock_split` row
      // (`equitySplits.ts`): the row is that split when exactly one is on the ledger near its day.
      const splits = stmtSplitRowsNear.all(movement.occurred_on) as { id: number }[];
      if (splits.length === 1) return { ...base, duplicate_of: splits[0]!.id };
      if (splits.length === 0) {
        return {
          ...base,
          waiting:
            "a corporate event with no split recorded near its day: its mail or the price provider records it; else " +
            "record it (npm run equity:record-split -w nw-tracker-server) or check what Racional did",
        };
      }
      return { ...base, blocked: `${splits.length} split rows near its day (movements ${splits.map((s) => s.id).join(", ")}) — which one is it?` };
    }
  }
}

/** USD line amounts are exact 2-decimal values; a cent of slack absorbs float noise only. */
const AMOUNT_TOLERANCE = 0.005;

const findSingleLegOnDay = db.prepare(
  `SELECT id, ${minorAmountSql("amount_minor", "currency")} AS amount FROM movements
   WHERE occurred_on = ? AND account_id = ? AND currency = ?
     AND COALESCE(flow_kind, '') = COALESCE(?, '')`
);

const findOneLegTransfersOnDay = {
  from: db.prepare(
    `SELECT id, ${minorAmountSql("amount_minor", "currency")} AS amount FROM movements
     WHERE occurred_on = ? AND from_account_id = ? AND currency = ? AND flow_kind = ?`
  ),
  to: db.prepare(
    `SELECT id, ${minorAmountSql("amount_minor", "currency")} AS amount FROM movements
     WHERE occurred_on = ? AND to_account_id = ? AND currency = ? AND flow_kind = ?`
  ),
};

/**
 * Every ledger movement on a day that moves money into (`in`) or out of (`out`) one account, with
 * both legs' amounts: a cross-currency transfer carries the other side in `counter_*`. Single-leg
 * rows on the account count either way (a dollar row's direction is in its flow kind, not its
 * sign): a same-amount pair in and out on one day is two hits, which stays manual.
 */
const findCashMovementsOnDay = {
  in: db.prepare(
    `SELECT id, ${minorAmountSql("amount_minor", "currency")} AS amount, currency, ${minorAmountSql("counter_amount_minor", "counter_currency")} AS counter_amount, counter_currency FROM movements
     WHERE occurred_on = ? AND (to_account_id = ? OR account_id = ?)`
  ),
  out: db.prepare(
    `SELECT id, ${minorAmountSql("amount_minor", "currency")} AS amount, currency, ${minorAmountSql("counter_amount_minor", "counter_currency")} AS counter_amount, counter_currency FROM movements
     WHERE occurred_on = ? AND (from_account_id = ? OR account_id = ?)`
  ),
};

/**
 * A Racional «Depósito» or «Retiro» to a bank is never written here (`requires_manual`), but the
 * ledger usually holds it already: Racional's own mails book a bank deposit as the transfer from
 * cuenta corriente and a dollar purchase as the CLP → USD `fx_exchange` the app lists as a USD
 * «Depósito». Exactly one same-day movement into (deposit)
 * or out of (withdrawal) the Racional cash account with that amount on either leg, not
 * claimed by an earlier row of the plan, is it; none or several stay manual. Each ledger row is
 * claimed once (`claimed`): two same-day deposits of one amount against one booked transfer leave
 * the second for mirror pairs. An unopened «Retiro» is not matched: whether it sold a portfolio
 * is what its detail decides (`blockedReason`).
 */
function markCashLegDuplicate(p: RacionalPlannedMovement, claimed: Set<number>): RacionalPlannedMovement {
  if (p.account_id == null || p.source.incomplete != null) return p;
  const stmt = p.source.kind === "deposit" ? findCashMovementsOnDay.in : findCashMovementsOnDay.out;
  const rows = stmt.all(p.source.occurred_on, p.account_id, p.account_id) as {
    id: number;
    amount: number;
    currency: string;
    counter_amount: number | null;
    counter_currency: string | null;
  }[];
  const want = Math.abs(p.amount);
  const legMatches = (amount: number | null, currency: string | null) =>
    amount != null && currency === p.currency && Math.abs(Math.abs(Number(amount)) - want) <= AMOUNT_TOLERANCE;
  const hits = rows.filter(
    (r) => !claimed.has(r.id) && (legMatches(r.amount, r.currency) || legMatches(r.counter_amount, r.counter_currency))
  );
  if (hits.length !== 1) return p;
  claimed.add(hits[0]!.id);
  return { ...p, duplicate_of: hits[0]!.id, requires_manual: null };
}

/** How far from its listed day a portfolio commission may stand in the ledger. */
const COMMISSION_DAY_WINDOW = 3;

const findCommissionsNear = db.prepare(
  `SELECT id, occurred_on, ${minorAmountSql("amount_minor", "currency")} AS amount FROM movements
   WHERE account_id = ? AND currency = ? AND flow_kind = 'cash_fee' AND ABS(julianday(occurred_on) - julianday(?)) <= ?`
);

/**
 * The ledger row each portfolio commission of the list is, one row per commission. The app has shown the
 * same charge a day apart (its instant is UTC midnight, the list prints Chile's day), so one entered by hand
 * may stand beside its listed day. Safe because the charge is monthly: two never fall within the window.
 */
function commissionsOnFile(planned: readonly RacionalPlannedMovement[]): (number | null)[] {
  return claimLedgerRows(
    planned.map((p) => {
      if (p.source.kind !== "fee" || p.held != null || !isHomeCurrency(p.currency)) return null;
      const rows = findCommissionsNear.all(p.account_id, p.currency, p.source.occurred_on, COMMISSION_DAY_WINDOW) as { id: number; occurred_on: string; amount: number }[];
      return rows
        .filter((r) => Math.abs(r.amount - p.amount) <= AMOUNT_TOLERANCE)
        .map((r) => ({ id: r.id, distance: Math.abs(daysBetweenIso(p.source.occurred_on, r.occurred_on)) }));
    })
  );
}

export function markDuplicates(planned: RacionalPlannedMovement[]): RacionalPlannedMovement[] {
  const claimedCashLegs = new Set<number>();
  const commissions = commissionsOnFile(planned);
  return planned.map((p, i) => {
    if (p.held != null) return p;
    if (commissions[i] != null) return { ...p, duplicate_of: commissions[i]! };
    if (p.source.kind === "deposit" || p.source.kind === "withdrawal") return markCashLegDuplicate(p, claimedCashLegs);
    // A transfer that knows only its Racional cash leg — the paying position of an unopened
    // dividend whose detail was never read, the instrument of a trade whose title named none — is
    // recognised by that leg alone: exactly one same-day movement of its kind and amount there.
    // The day sum below would add up different positions' movements; several hits are ambiguous.
    if (p.account_id == null && (p.from_account_id == null) !== (p.to_account_id == null)) {
      const [stmt, leg] =
        p.from_account_id != null
          ? [findOneLegTransfersOnDay.from, p.from_account_id]
          : [findOneLegTransfersOnDay.to, p.to_account_id];
      const hits = (
        stmt.all(p.source.occurred_on, leg, p.currency, p.flow_kind) as { id: number; amount: number }[]
      ).filter((r) => Math.abs(Number(r.amount) - p.amount) <= AMOUNT_TOLERANCE);
      return hits.length === 1 ? { ...p, duplicate_of: hits[0]!.id } : p;
    }
    // Single-leg rows (interest, fees): staged files are never archived and re-runs re-plan
    // them, so an exact same-day twin in the ledger is this row already imported.
    if (p.from_account_id == null || p.to_account_id == null) {
      if (p.account_id == null || p.requires_manual != null) return p;
      const existing = findSingleLegOnDay.all(
        p.source.occurred_on,
        p.account_id,
        p.currency,
        p.flow_kind
      ) as { id: number; amount: number }[];
      const twin = existing.find((r) => Math.abs(Number(r.amount) - p.amount) <= AMOUNT_TOLERANCE);
      return twin ? { ...p, duplicate_of: twin.id } : p;
    }
    const existing = findTransfersOnDay.all(
      p.source.occurred_on,
      p.from_account_id,
      p.to_account_id,
      p.currency
    ) as { id: number; amount: number; units_delta: number | null }[];
    if (existing.length === 0) return p;

    const sum = existing.reduce((acc, r) => acc + Number(r.amount ?? 0), 0);
    const ids = existing.map((r) => r.id);
    if (Math.abs(sum - p.amount) <= AMOUNT_TOLERANCE) {
      // Already represented — as one row, or split across several that add up.
      return { ...p, duplicate_of: ids[0]! };
    }
    return {
      ...p,
      conflict:
        `ledger already has ${existing.length} movement(s) on this day between the same accounts ` +
        `totalling ${sum.toFixed(2)} ${p.currency} vs the feed's ${p.amount.toFixed(2)} ` +
        `(movement${ids.length > 1 ? "s" : ""} ${ids.join(", ")}) — reconcile before importing`,
    };
  });
}

export type RacionalImportResult = {
  planned: RacionalPlannedMovement[];
  inserted: number;
  duplicates: number;
  /** Dividend breakdowns written from the dividend rows' own records. */
  details: { movement_id: number; outcome: DividendDetailUpsertOutcome }[];
};

/**
 * An incomplete movement is an error only when it would be written: not already in the ledger,
 * and not held back anyway (a conflict, a cash leg left for mirror-pairs).
 */
function blockedReason(p: RacionalPlannedMovement): string | null {
  if (p.source.incomplete == null || p.held != null) return null;
  if (p.duplicate_of != null || p.conflict != null) return null;
  // A cash leg left for mirror-pairs is held back anyway — except a «Retiro» the crawl never
  // opened: whether it is cash to a bank or a liquidated portfolio is exactly what its detail
  // view decides, so it must not pass as a bank withdrawal (a portfolio liquidation once did).
  if (p.requires_manual != null && p.source.kind !== "withdrawal") return null;
  return (
    `${p.source.incomplete}, and no ledger movement matches it. Book it by hand, or let the ` +
    `next crawl re-open it (it re-lists the row while it is rendered above the cursor)`
  );
}

/** Newest first, matching the app's own ordering. */
function newestFirst(movements: readonly RacionalMovement[]): RacionalMovement[] {
  return [...movements].sort((a, b) => b.occurred_at.localeCompare(a.occurred_at));
}

/** One list row decoded into several movements (`<row>#sell:<ticker>`, `<row>#caja`) is written whole or held whole. */
function holdWholeRows(planned: readonly RacionalPlannedMovement[], unresolved: ReadonlyMap<string, string>): RacionalPlannedMovement[] {
  const rowOf = (p: RacionalPlannedMovement) => (p.source.movement_id.includes("#") ? p.source.movement_id.split("#")[0]! : null);
  const named = planned.map((p) => (p.held == null ? p : { ...p, held: unresolved.get(p.source.ticker?.trim().toUpperCase() ?? "") ?? p.held }));
  const heldRows = new Map(named.flatMap((p) => (p.held != null && rowOf(p) != null ? [[rowOf(p)!, p.held] as const] : [])));
  return named.map((p) => {
    const row = rowOf(p);
    const why = row == null ? undefined : heldRows.get(row);
    return p.held != null || p.duplicate_of != null || why === undefined ? p : { ...p, held: `waits with the rest of its row: ${why}` };
  });
}

/**
 * Plan a read's movements (no writes). Duplicate detection runs BEFORE anything is judged
 * incomplete: a trade listed without its share count that the ledger already holds is simply
 * present, and only one that would be written is `blocked`. A row whose account is not on file is
 * `held`; `unresolved` says why its symbol got none.
 */
export function planRacionalMovements(movements: readonly RacionalMovement[], unresolved: ReadonlyMap<string, string> = new Map()): RacionalImportResult {
  const planned = holdWholeRows(markDuplicates(newestFirst(movements).map(planRacionalMovement)), unresolved).map((p) => ({
    ...p,
    blocked: p.blocked ?? blockedReason(p),
  }));
  return { planned, inserted: 0, duplicates: planned.filter((p) => p.duplicate_of != null).length, details: [] };
}

/** Chile calendar day of an API instant — the day the list row prints. */
function racionalDividendChileYmd(executionDate: string): string {
  return chileWallClockAt(new Date(executionDate)).ymd;
}

function dividendDetailInput(
  movementId: number,
  dividend: RacionalScrapedDividend,
  sourceRef: string
): MovementDividendDetailInput {
  return {
    movement_id: movementId,
    gross_amount: dividend.gross,
    withholding_amount: dividend.withholding,
    // The record states no currency: the breakdown is in the currency the dividend was credited in.
    currency: dividendMovementCurrency(movementId),
    // Racional's own detail labels the deduction «Withholding tax USA»; no rate is printed.
    withholding_jurisdiction: dividend.withholding > 0 ? "US" : null,
    pay_date: racionalDividendChileYmd(dividend.execution_date),
    broker_event_id: dividend.id,
    source: "racional_api",
    source_ref: sourceRef,
  };
}

/**
 * Write the planned movements, oldest first so the ledger reads chronologically. A dividend row
 * whose record the crawl read also gets its gross / withholding breakdown — on the
 * row just inserted, or on the ledger row it duplicates (the breakdown is idempotent, so a
 * re-run adds nothing). The watermark is the caller's (ingest's crawl cursor): it depends on
 * every file of the run.
 */
export function applyRacionalMovements(result: RacionalImportResult, sourceRef: string): RacionalImportResult {
  const blocked = result.planned.filter((p) => p.blocked != null);
  if (blocked.length > 0) {
    throw new Error(`${sourceRef} has ${blocked.length} movement(s) that cannot be written — it must not be applied`);
  }
  const toWrite = result.planned.filter(
    (p) => p.duplicate_of == null && p.requires_manual == null && p.conflict == null && p.held == null && p.waiting == null
  );
  const chronological = [...toWrite].reverse();
  const details: RacionalImportResult["details"] = [];

  db.transaction(() => {
    for (const p of chronological) {
      const row = {
        amount: p.amount,
        currency: p.currency,
        occurredOn: p.source.occurred_on,
        note: p.note,
        flowKind: p.flow_kind,
        evidence: GENERATED_EVIDENCE,
      };
      let movementId: number;
      if (p.from_account_id != null && p.to_account_id != null) {
        movementId = insertMovement({
          ...row,
          fromAccountId: p.from_account_id,
          toAccountId: p.to_account_id,
          unitsDelta: p.units_delta,
        });
      } else if (p.account_id != null) {
        movementId = insertMovement({ ...row, accountId: p.account_id });
      } else {
        throw new Error(`Planned Racional movement has no accounts: ${p.note}`);
      }
      // The row's creation instant, when the list states one (a list row without a time is dated
      // at UTC midnight by the decoder: no moment).
      if (!p.source.occurred_at.endsWith("T00:00:00.000Z")) {
        recordFlowEventTimeForMovement(movementId, p.source.occurred_at, "racional_movements", sourceRef);
      }
      if (p.source.dividend) {
        const { outcome } = upsertMovementDividendDetail(dividendDetailInput(movementId, p.source.dividend, sourceRef));
        details.push({ movement_id: movementId, outcome });
      }
    }
    for (const p of result.planned) {
      // A row already on file (from the mail) takes the list's instant as well.
      if (p.duplicate_of != null && !p.source.occurred_at.endsWith("T00:00:00.000Z")) {
        recordFlowEventTimeForMovement(p.duplicate_of, p.source.occurred_at, "racional_movements", sourceRef);
      }
      if (p.duplicate_of == null || !p.source.dividend) continue;
      const { outcome } = upsertMovementDividendDetail(dividendDetailInput(p.duplicate_of, p.source.dividend, sourceRef));
      details.push({ movement_id: p.duplicate_of, outcome });
    }
  })();

  return { ...result, inserted: toWrite.length, details };
}

/** From this day of the month, a missing comisión row means the crawl should run. */
export const RACIONAL_COMISION_NUDGE_FROM_DAY = 20;

/**
 * Racional charges its portafolio comisión monthly (~the 18th) to the caja — and sends NO
 * e-mail for it, so the mail-driven nudge system can never see it. Calendar rule instead: from
 * the 20th, if the caja still holds money but has no `cash_fee` row this month, the nightly
 * broker-email check names racional for a crawl. Self-limiting: once the fee imports (or the
 * portafolio winds down and the caja empties), the nudge stops.
 */
export function racionalComisionCrawlDue(
  todayYmd = chileCalendarTodayYmd()
): { due: boolean; reason: string | null } {
  const dayOfMonth = Number(todayYmd.slice(8, 10));
  if (dayOfMonth < RACIONAL_COMISION_NUDGE_FROM_DAY) return { due: false, reason: null };
  const caja = portfolioCajaClpAccountId();
  if (caja == null) return { due: false, reason: null };
  if (clpCashBalanceLive(caja).value_clp <= 0) return { due: false, reason: null };
  const monthKey = todayYmd.slice(0, 7);
  const hasFee = db
    .prepare(
      `SELECT 1 FROM movements
       WHERE account_id = ? AND flow_kind = 'cash_fee' AND substr(occurred_on, 1, 7) = ?
       LIMIT 1`
    )
    .get(caja, monthKey);
  if (hasFee) return { due: false, reason: null };
  return {
    due: true,
    reason: `no portafolio comisión recorded for ${monthKey} on the caja (account ${caja})`,
  };
}


// ---------------------------------------------------------------------------------------------
// One read of Racional (`broker.movements`)
// ---------------------------------------------------------------------------------------------

function plannedLegs(p: RacionalPlannedMovement): string {
  if (p.from_account_id == null && p.to_account_id == null) return `account ${p.account_id}`;
  return `${p.from_account_id ?? "?"} → ${p.to_account_id ?? "?"}`;
}

function movementState(p: RacionalPlannedMovement): { state: string; detail: string | null } {
  if (p.blocked) return { state: "blocked", detail: p.blocked };
  if (p.held) return { state: "held", detail: p.held };
  if (p.waiting) return { state: "waiting", detail: p.waiting };
  if (p.conflict) return { state: "conflict", detail: p.conflict };
  if (p.duplicate_of != null) return { state: "duplicate", detail: `already in the ledger as movement ${p.duplicate_of}` };
  if (p.requires_manual) return { state: "manual", detail: p.requires_manual };
  const breakdown = p.source.dividend
    ? `gross ${p.source.dividend.gross.toFixed(2)} − tax ${p.source.dividend.withholding.toFixed(2)}`
    : null;
  return { state: "new", detail: breakdown };
}

/** Undoes the accounts created for a list that turned out blocked; carries the plan out. */
class BlockedList extends Error {
  constructor(readonly plan: RacionalImportResult) {
    super("the list is blocked");
  }
}

type PlannedRead = { plan: RacionalImportResult; created: { name: string; account_id: number }[] };

/** The read's plan once the accounts it states exist; a blocked list writes nothing, so it leaves no account either. */
function createAccountsAndPlan(movements: readonly RacionalMovement[], registration: ListedInstrumentRegistration | null): PlannedRead {
  try {
    return db.transaction((): PlannedRead => {
      const cash = ensureBrokerCashAccounts("racional", movements.map((m) => pesosOrDollars(m.currency, "broker.movements (racional)")));
      const listed = ensureListedAccounts(movements, registration);
      const plan = planRacionalMovements(movements, listed.unresolved);
      if (plan.planned.some((p) => p.blocked != null)) throw new BlockedList(plan);
      return { plan, created: [...cash, ...listed.created].map(({ name, account_id }) => ({ name, account_id })) };
    })();
  } catch (e) {
    if (e instanceof BlockedList) return { plan: e.plan, created: [] };
    throw e;
  }
}

const LIST_CASH_KIND: Partial<Record<BrokerMovement["kind"], UnbookedCashKind>> = {
  buy: "stock_buy",
  sell: "stock_sell",
  dividend: "dividend_payout",
  interest: "savings_earnings",
  fee: "cash_fee",
};

/**
 * What the rows of a list that this read leaves unbooked move in Racional's cash: the held ones, and all of a list
 * that could not be written. A fee is charged to the caja, and a bank's deposit or withdrawal is the bank side's to book.
 */
function unbookedCashOfList(planned: readonly RacionalPlannedMovement[], listBlocked: boolean): BrokerUnbookedCash[] {
  return planned.flatMap((p): BrokerUnbookedCash[] => {
    const { kind, movement_id, occurred_on } = p.source;
    const onFile = p.duplicate_of != null || p.conflict != null;
    if (onFile || p.requires_manual != null || (p.held == null && !listBlocked)) return [];
    if (kind === "corporate_action" || kind === "deposit" || kind === "withdrawal" || (kind === "fee" && isHomeCurrency(p.currency))) return [];
    const amount = Math.abs(p.amount);
    const flowKind = LIST_CASH_KIND[kind] ?? null;
    return [{ document_key: movement_id, flow_kind: flowKind, occurred_on, currency: p.currency, direction: kind === "buy" || kind === "fee" ? "out" : "in", amount: amount > 0 ? amount : null }];
  });
}

/**
 * Plan and write one read (a dry run is the ingest receiver's rollback): the accounts it states and no
 * document created before, then its movements (one that must be written and cannot be blocks the list; one
 * whose account is not on file is held alone), each dividend row's gross / withholding breakdown with it. A
 * read applied with nothing to fix and nothing held or waiting moves the coverage forward to its `read_at`.
 */
export function applyRacionalRead(
  payload: BrokerMovementsPayload,
  sourceRef: string,
  registration: ListedInstrumentRegistration | null = null
): BrokerMovementsApplyDetails {
  const problems: string[] = [];
  const out: BrokerMovementsApplyDetails = {
    movements: [],
    movements_blocked: false,
    inserted: 0,
    duplicates: 0,
    breakdowns_written: 0,
    problems,
    clean: false,
    clean_through: null,
  };

  let planned: RacionalImportResult | null = null;
  try {
    const read = createAccountsAndPlan(payload.movements, registration);
    planned = read.plan;
    if (read.created.length > 0) out.accounts_created = read.created;
  } catch (err) {
    problems.push(`movement list not imported: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (planned) {
    const held = planned.planned.filter((p) => p.held != null);
    if (held.length > 0) {
      out.held = held.map((p) => ({ occurred_on: p.source.occurred_on, kind: p.source.kind, ticker: p.source.ticker, reason: p.held! }));
    }
    const waiting = planned.planned.filter((p) => p.waiting != null);
    if (waiting.length > 0) out.waiting = waiting.map((p) => ({ occurred_on: p.source.occurred_on, kind: p.source.kind, reason: p.waiting! }));
    for (const p of planned.planned) {
      const { state, detail } = movementState(p);
      out.movements.push({
        occurred_on: p.source.occurred_on,
        kind: p.source.kind,
        amount: p.amount,
        currency: p.currency,
        legs: plannedLegs(p),
        units: p.units_delta,
        state,
        detail,
      });
      const what = `${p.source.occurred_on} ${p.source.kind} ${p.amount} ${p.currency}`;
      if (p.conflict) problems.push(`${what} — ${p.conflict}`);
      if (p.blocked) problems.push(`${what} «${p.source.title}» — ${p.blocked}`);
    }
    out.movements_blocked = planned.planned.some((p) => p.blocked != null);
    out.duplicates = planned.duplicates;
    if (!out.movements_blocked) {
      const result = applyRacionalMovements(planned, sourceRef);
      out.inserted = result.inserted;
      out.breakdowns_written += result.details.filter((d) => d.outcome !== "unchanged").length;
    }
    recordUnbookedCash("racional", "list", new Set(payload.movements.map((m) => m.movement_id)), unbookedCashOfList(planned.planned, out.movements_blocked));
  }

  out.clean = problems.length === 0 && out.held === undefined && out.waiting === undefined;
  if (out.clean) recordBrokerCleanRead("racional", payload.read_at);
  out.clean_through = brokerCleanThrough("racional");
  return out;
}
