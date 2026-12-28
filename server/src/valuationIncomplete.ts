/**
 * An account whose value cannot be stated, and what that leaves out of every return.
 *
 * Five stored states make a valuation incomplete, each derived from its own records and gone the
 * moment they are completed:
 *  - `goal_not_declared`: a Fintual goal a mail created (`fintualNamedGoals.ts`), known only by
 *    its name: no fund, no cuotas held, so no value at all, while its mails book money leaving it;
 *  - `price_history_missing`: a stock whose stored prices do not reach its first movement yet
 *    (`equityPriceHistory.ts`): unvalued on its first days;
 *  - `cost_unknown`: shares held before the first document on file with no cost stated
 *    (`positionOpeningHoldings.ts`): they have a market value and no cost to measure a gain from;
 *  - `coin_cost_unknown`: the same for coins an exchange received and nothing says what they cost (`coin_in`);
 *  - `units_unknown`: dividends on file prove earlier shares and nothing states how many, so the
 *    money they paid has no value behind it. Counted, it is a gain on the day it was paid for a
 *    group and a gain of the position's first valued month for its monthly rows.
 *
 * **The return of a scope is the return of what can be valued.** Money that left an account with
 * no value behind it, or the value of shares nobody knows the cost of, would read as a gain of the
 * whole amount. So the incomplete part of an account stays out of the RETURN legs (P/L, %, the
 * capital flows they are measured against) of the account and of every group above it, while its
 * VALUE stays in every total. The first two states leave the whole account out; the unknown
 * costs leave out their units only, in FIFO order (the tax lots' order), and
 * `units_unknown` those dividends only, so the position's P/L is that of the shares on file:
 *  - flows: {@link returnViewOfDepositEvents} drops the excluded part of each capital event, in
 *    the one loader every aggregate reads (`accountDeposits.ts`, the display deposit events);
 *  - values: {@link returnExcludedValueShare} is the share of the account's value on a day that a
 *    return computation leaves out of its value legs.
 *
 * The money that arrives in another account from an incomplete one (a withdrawal paid into
 * checking, a sale's proceeds in the broker's cash) keeps its own inflow leg there: with the
 * incomplete side dropped it enters a group as capital, never as income or a gain.
 *
 * A payload that states a return over such accounts names them ({@link valuationIncompleteBlock}).
 */
import type { ValuationIncompleteBlockDto, ValuationIncompleteReason } from "nw-tracker-contracts/dto/valuationIncomplete";
import { db } from "./db.js";
import { dbStateMemo } from "./dbStateMemo.js";
import type { DepositInflowEvent } from "./depositInflowEvent.js";
import { loadCryptoTaxLotEvents } from "./cryptoTaxLotEvents.js";
import { loadEquityTaxLotEvents } from "./equityTaxLotEvents.js";
import { FINTUAL_NAMED_GOAL_IMPORT_KEY_PREFIX } from "./fintualNamedGoals.js";
import { realizeTaxLots, TAX_LOT_UNITS_EPS, type TaxLotEvent } from "./taxLots.js";

export type ValuationIncomplete = {
  account_id: number;
  reason: ValuationIncompleteReason;
  /** The first day the state applies to. */
  from_day: string;
  /** The last day it applies to (`cost_unknown`: the day the last unknown-cost share was sold); null while it lasts. */
  to_day: string | null;
  /** `cost_unknown`, `coin_cost_unknown`: the units of unknown cost still held. */
  unknown_cost_units: number | null;
};

/** One step of a position's shares: from `day` on it holds `total`, `unknown` of them of unknown cost. */
type UnitsStep = { day: string; unknown: number; total: number };

type Entry = ValuationIncomplete & {
  /** A position left out in part: its shares by day, and the excluded share of each movement's capital flow. Null = left out whole. */
  steps: UnitsStep[] | null;
  flowShareByMovement: Map<number, number> | null;
};

/** The unknown-cost units of a position through its history, by the tax lots' FIFO order. */
function costUnknownEntry(accountId: number, events: readonly TaxLotEvent[], reason: "cost_unknown" | "coin_cost_unknown"): Entry | null {
  if (!events.some((e) => e.kind === "acquire" && e.costUnknown)) return null;
  const unknownSold = new Map<number, number>();
  for (const d of realizeTaxLots(events, "fifo").disposals) unknownSold.set(d.movementId, d.costUnknownUnits ?? 0);
  const steps: UnitsStep[] = [];
  const flowShareByMovement = new Map<number, number>();
  let unknown = 0;
  let total = 0;
  let fromDay: string | null = null;
  let toDay: string | null = null;
  for (const e of events) {
    if (e.kind === "acquire") {
      total += e.units;
      if (e.costUnknown) {
        unknown += e.units;
        fromDay ??= e.date;
        toDay = null;
      }
    } else if (e.kind === "dispose") {
      const sold = unknownSold.get(e.movementId) ?? 0;
      if (sold > 0) flowShareByMovement.set(e.movementId, Math.min(1, sold / e.units));
      total -= e.units;
      unknown -= sold;
      if (unknown <= TAX_LOT_UNITS_EPS) {
        unknown = 0;
        if (sold > 0) toDay = e.date;
      }
      if (total <= TAX_LOT_UNITS_EPS) total = 0;
    } else if (e.kind === "split") {
      total *= e.ratio;
      unknown *= e.ratio;
    } else {
      throw new Error(`valuation incomplete: account ${accountId} lot event ${e.kind} on a stock position`);
    }
    const last = steps[steps.length - 1];
    if (last?.day === e.date) Object.assign(last, { unknown, total });
    else steps.push({ day: e.date, unknown, total });
  }
  if (fromDay == null) return null;
  // A dividend is paid on the shares held coming into its day: the unknown-cost ones' part is theirs.
  const dividends = db
    .prepare(`SELECT id, substr(occurred_on, 1, 10) AS day FROM movements WHERE account_id IS NULL AND from_account_id = ? AND flow_kind = 'dividend_payout'`)
    .all(accountId) as { id: number; day: string }[];
  for (const d of dividends) {
    const before = [...steps].reverse().find((s) => s.day < d.day);
    const share = before == null || !(before.total > 0) ? (d.day >= fromDay ? 0 : 1) : before.unknown / before.total;
    if (share > 0) flowShareByMovement.set(d.id, Math.min(1, share));
  }
  return {
    account_id: accountId,
    reason,
    from_day: fromDay,
    to_day: toDay,
    unknown_cost_units: unknown,
    steps,
    flowShareByMovement,
  };
}

/**
 * A position whose dividends prove earlier shares no document, read or person counted
 * (`position_opening_holdings` with no entry): the money of those dividends is left out, and the
 * shares on file are valued as ever.
 */
function unitsUnknownEntry(accountId: number): Entry | null {
  const dividends = db
    .prepare(
      `SELECT e.movement_id, e.day, h.closed_at FROM position_opening_evidence e JOIN position_opening_holdings h ON h.id = e.holding_id
       WHERE h.account_id = ? AND h.movement_id IS NULL AND e.kind = 'dividend_before_first_purchase' ORDER BY e.day, e.movement_id`
    )
    .all(accountId) as { movement_id: number; day: string; closed_at: string | null }[];
  const first = dividends[0];
  const last = dividends[dividends.length - 1];
  if (first == null || last == null) return null;
  return {
    account_id: accountId,
    reason: "units_unknown",
    from_day: first.day,
    to_day: last.closed_at == null ? null : last.day,
    unknown_cost_units: null,
    steps: [],
    flowShareByMovement: new Map(dividends.map((d) => [d.movement_id, 1])),
  };
}

function firstMovementDay(accountId: number): string | null {
  const row = db
    .prepare(`SELECT MIN(substr(occurred_on, 1, 10)) AS day FROM movements WHERE account_id = @a OR from_account_id = @a OR to_account_id = @a`)
    .get({ a: accountId }) as { day: string | null };
  return row.day;
}

function buildIndex(): ReadonlyMap<number, Entry> {
  const out = new Map<number, Entry>();
  const whole = (accountId: number, reason: ValuationIncompleteReason, fromDay: string): void => {
    out.set(accountId, { account_id: accountId, reason, from_day: fromDay, to_day: null, unknown_cost_units: null, steps: null, flowShareByMovement: null });
  };
  // A goal a mail named and nothing declared yet: no fund, so no value on any day.
  const goals = db
    .prepare(`SELECT g.account_id FROM fintual_named_goals g JOIN accounts a ON a.id = g.account_id WHERE a.import_key LIKE '${FINTUAL_NAMED_GOAL_IMPORT_KEY_PREFIX}%'`)
    .all() as { account_id: number }[];
  for (const g of goals) {
    const day = firstMovementDay(g.account_id);
    if (day != null) whole(g.account_id, "goal_not_declared", day);
  }
  // A stock with no stored close as old as its ticker's first movement.
  const tickers = db
    .prepare(`SELECT DISTINCT equity_ticker AS ticker FROM accounts WHERE equity_ticker IS NOT NULL AND trim(equity_ticker) <> ''`)
    .all() as { ticker: string }[];
  for (const { ticker } of tickers) {
    const holders = db.prepare(`SELECT id FROM accounts WHERE equity_ticker = ? ORDER BY id`).all(ticker) as { id: number }[];
    const firstDays = holders.map((h) => firstMovementDay(h.id)).filter((d): d is string => d != null);
    if (firstDays.length === 0) continue;
    const first = firstDays.reduce((a, b) => (a < b ? a : b));
    if (db.prepare(`SELECT 1 FROM equity_daily WHERE ticker = ? AND trade_date <= ? LIMIT 1`).get(ticker, first) !== undefined) continue;
    for (const h of holders) {
      const day = firstMovementDay(h.id);
      if (day != null) whole(h.id, "price_history_missing", day);
    }
  }
  // Shares held before the first document on file: the ones no cost was stated for, or that nothing counts.
  const openings = db.prepare(`SELECT account_id FROM position_opening_holdings ORDER BY account_id`).all() as { account_id: number }[];
  for (const o of openings) {
    if (out.has(o.account_id)) continue;
    const entry = costUnknownEntry(o.account_id, loadEquityTaxLotEvents(o.account_id).events, "cost_unknown") ?? unitsUnknownEntry(o.account_id);
    if (entry != null) out.set(o.account_id, entry);
  }
  const received = db
    .prepare(`SELECT DISTINCT m.account_id FROM crypto_movement_kinds k JOIN movements m ON m.id = k.movement_id WHERE k.kind = 'coin_in' ORDER BY m.account_id`)
    .all() as { account_id: number }[];
  for (const r of received) {
    if (out.has(r.account_id)) continue;
    const entry = costUnknownEntry(r.account_id, loadCryptoTaxLotEvents(r.account_id, "included"), "coin_cost_unknown");
    if (entry != null) out.set(r.account_id, entry);
  }
  return out;
}

function index(): ReadonlyMap<number, Entry> {
  return dbStateMemo("valuation_incomplete", 0, buildIndex);
}

/** The account's incomplete valuation, or null when its value and cost are whole. */
export function valuationIncompleteOf(accountId: number): ValuationIncomplete | null {
  const e = index().get(accountId);
  if (e == null) return null;
  return { account_id: e.account_id, reason: e.reason, from_day: e.from_day, to_day: e.to_day, unknown_cost_units: e.unknown_cost_units };
}

/** Whether any of the accounts has an incomplete valuation: the cheap test before any return leg is rebuilt. */
export function anyValuationIncomplete(accountIds: Iterable<number>): boolean {
  const idx = index();
  if (idx.size === 0) return false;
  for (const id of accountIds) if (idx.has(id)) return true;
  return false;
}

/**
 * The share (0 to 1) of the account's value on `ymd` that a return leaves out of its value legs:
 * all of it for an account with no statable value, the unknown-cost shares' part for a position.
 */
export function returnExcludedValueShare(accountId: number, ymd: string): number {
  const e = index().get(accountId);
  if (e == null) return 0;
  if (e.steps == null) return 1;
  let at: UnitsStep | null = null;
  for (const s of e.steps) {
    if (s.day > ymd) break;
    at = s;
  }
  return at == null || !(at.total > 0) ? 0 : Math.min(1, at.unknown / at.total);
}

/** Whether a return leaves the whole account out on `ymd`: neither grain states a P/L of it (`plIdentity.ts`). */
export function returnLeavesOutWhole(accountId: number, ymd: string): boolean {
  return returnExcludedValueShare(accountId, ymd) >= 1;
}

/**
 * The part (0 to 1) of a sale's or a dividend's money a return counts: none for an account left out
 * whole, the known-cost shares' part for a position with shares of unknown cost, all of it otherwise.
 */
export function returnKeptFlowShare(accountId: number, movementId: number): number {
  const e = index().get(accountId);
  if (e == null) return 1;
  if (e.flowShareByMovement == null) return 0;
  return 1 - (e.flowShareByMovement.get(movementId) ?? 0);
}

/** The movement a capital event came from, as the deposit loaders tie it (`t:<movement id>[:part]`); null for another tie. */
function movementIdOfTie(tie: string): number | null {
  const m = /^t:(\d+)(?::|$)/.exec(tie);
  return m ? Number(m[1]) : null;
}

/**
 * The account's capital events as a return counts them: none for an account left out whole; for
 * a position with unknown-cost shares, each sale and dividend less the part of those shares.
 * Events of a complete account come back as given.
 */
export function returnViewOfDepositEvents<E extends DepositInflowEvent>(accountId: number, events: readonly (E & { tie: string })[]): (E & { tie: string })[] {
  const e = index().get(accountId);
  if (e == null) return [...events];
  if (e.flowShareByMovement == null) return [];
  const out: (E & { tie: string })[] = [];
  for (const ev of events) {
    const id = movementIdOfTie(ev.tie);
    const share = id == null ? 0 : (e.flowShareByMovement.get(id) ?? 0);
    if (share >= 1) continue;
    if (share <= 0) {
      out.push(ev);
      continue;
    }
    const keep = 1 - share;
    out.push({
      ...ev,
      amt: ev.amt * keep,
      ...(ev.amt_usd != null ? { amt_usd: ev.amt_usd * keep } : {}),
      ...(ev.amt_native != null ? { amt_native: ev.amt_native * keep } : {}),
    });
  }
  return out;
}

/**
 * What a payload that states a return over `accountIds` says about the ones left out of it: absent
 * (undefined) when every valuation is whole, so such a payload is what it always was.
 */
export function valuationIncompleteBlock(accountIds: Iterable<number>): ValuationIncompleteBlockDto | undefined {
  const idx = index();
  if (idx.size === 0) return undefined;
  const ids = [...new Set(accountIds)].filter((id) => idx.has(id));
  if (ids.length === 0) return undefined;
  const names = new Map(
    (db.prepare(`SELECT id, name FROM accounts WHERE id IN (${ids.map(() => "?").join(",")})`).all(...ids) as { id: number; name: string }[]).map((r) => [r.id, r.name])
  );
  // A sentence names them: by name, the older gap first between two of one name.
  const nameOf = (id: number) => names.get(id) ?? "";
  ids.sort((a, b) => nameOf(a).localeCompare(nameOf(b)) || idx.get(a)!.from_day.localeCompare(idx.get(b)!.from_day) || a - b);
  return {
    accounts: ids.flatMap((id) => {
      const e = idx.get(id);
      if (e == null) return [];
      return {
        account_id: id,
        name: nameOf(id),
        reason: e.reason,
        from_day: e.from_day,
        to_day: e.to_day,
        ...(e.unknown_cost_units != null ? { unknown_cost_units: e.unknown_cost_units } : {}),
      };
    }),
  };
}
