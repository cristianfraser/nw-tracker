import { minorAmountSql } from "./moneySql.js";
import {
  pensionIssuerOf,
  type PensionAccountBalanceApplyDetails,
  type PensionAccountBalancePayload,
  type PensionAccountCertificatesApplyDetails,
  type PensionAccountCertificatesPayload,
  type PensionContribution,
  type PensionExpectedRow,
  type PensionFundApplyDetails,
  type PensionFundBalance,
  type PensionMovement,
  type PensionValueCheck,
} from "nw-tracker-contracts";
import { assertFundSeriesClp } from "./fundUnitDaily.js";
import { accountMarkClpAtYmd } from "./accountMarkClpAtYmd.js";
import { ensureAfpAccount, findAfpAccountId, listAfpFundAccounts } from "./afpAccounts.js";
import { backfillAfpDisplay, fetchMissingAfpYears } from "./afpUnoOfficialSync.js";
import { afpDisplaySeriesKey, type AfpFund } from "./afpUnoSeries.js";
import { noteSavepointRolledBack } from "./cacheRegistry.js";
import { chileCalendarAddDays, chileCalendarTodayYmd, chileWallClockAt } from "./chileDate.js";

import { HOME_CURRENCY, roundToCurrency } from "./displayUnits.js";
import { db } from "./db.js";
import { IngestRefusal } from "./ingestReceiver.js";
import { FLOW_KIND_OPENING_BALANCE } from "./movementFlowType.js";
import { deleteMovements, insertMovement } from "./movementWrites.js";
import { recordContributionPeriods } from "./pensionContributionPeriods.js";
import { readCertificates, type FundCertificate, type MoveSide } from "./pensionCertificateRows.js";
import {
  CONTRIBUTION_CODE,
  CUOTA_TOLERANCE,
  certificateRowPriceWindow,
  firstVisibleDayOfValue,
  pensionLedgerNote,
  shapePensionLedgerRows,
  signedCuotas,
  type ShapedLedgerRow,
} from "./pensionLedgerShape.js";
import {
  arrivalOpeningIds,
  claimArrivalOpenings,
  isOpenPensionSide,
  isSide,
  openTransferCuotas,
  planPensionMoves,
  recordArrivalStatements,
  reportOpenPensionTransfers,
  settlePensionManagerTransfers,
  unitsNotLeft,
  writePensionMoves,
  type PlannedMove,
} from "./pensionManagerTransfers.js";
import { insertManagerChange, isInsideAccount, managerChanges, sameStays, wholeHistoryOf, writeStays, type ManagerChange } from "./pensionAccountStays.js";
import { pensionStays } from "./afpWholeHistorySeries.js";
import { NotWhole, type WholeHistory } from "./pensionWholeHistory.js";
import { holdsAnswer, namedByRefusal } from "./interchangeableRows.js";
import { raiseConditionOnce, resolveAppMessages } from "./appMessages.js";
import { UnpublishedFundError, upsertSpAfpFundUnits, type SpAfpFundUnitRow } from "./spAfpFundUnits.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

/**
 * A pension account's certificates (`pension_account.certificates`) against its cuota ledgers, one per fund
 * it holds or held. The funds of a read are planned together and written together, or not at all.
 *
 * A ledger has the shape `pensionLedgerShape.ts` gives it: one row per day the manager's price became
 * visible in the fund's series (`afp_<afp>_cuota_<fund>`, the display frame), carrying every
 * certificate row bought or sold at that price, netted; a withdrawal is its own row. A row whose
 * valor cuota is not in the series yet is pending. Each contribution (110101) must also be on the
 * contributions certificate with the same pesos and cuotas. An earlier manager's rows are left out
 * (`pensionCertificateRows.ts`), and money that changed fund or manager is a transfer
 * (`pensionManagerTransfers.ts`).
 *
 * A row is present when the ledger has one on that day with those cuotas (each ledger row answers
 * one row). Missing rows are written when the read applies, and only when nothing disagrees: a
 * ledger row inside the certificate's window that it does not list, a present row whose pesos
 * differ, or a ledger total that would not be the fund manager's stated balance all fail the read and
 * write nothing. A withdrawal is written on the account alone, as any row: the bank's credit is its other
 * side, and /panel/mirror-pairs joins the two.
 *
 * The first certificates create the account (`afpAccounts.ts`) and are asked for in full. What the account
 * held before them, with no arrival on them, is one **opening** row (`pension_opening_movements`): the stated balance less
 * every row on file, on the day before the first one, at that day's price. It is derived once, while the
 * ledger holds nothing older than the certificate and no read has agreed with it yet; after that a total
 * that differs is a problem, as for any ledger. It is an `opening_balance`, as a broker's cash held before
 * its first document is: capital of its day, no income and no listed movement. An earlier certificate that
 * arrives later takes its rows out of the opening, so the ledger is the same in whichever order they come.
 */

/**
 * The ledger carries cuotas to 4 decimals and the fund manager states its balance to 2, so a
 * total that is right equals the stated one at 4 decimals. A residue of 0,0002 cuotas is ~20
 * pesos at a 100.000 valor cuota — a row-matching tolerance would hide it.
 */
const BALANCE_TOLERANCE = 0.00005;

const NO_EARLIER_MANAGER = "no account on file could have sent it: counted as an opening balance";
const OTHER_SIDE_UNKNOWN = "the other fund manager's side is not on file, or more than one could be it";

export type PensionLedgerRow = { id: number; occurred_on: string; amount: number; units_delta: number };
export type PensionSeriesRow = { day: string; unit_value: number };

export type PensionPlan = {
  rows: PensionExpectedRow[];
  problems: string[];
  ledger_cuotas: number;
  ledger_cuotas_after: number;
  /** The opening row the ledger should have, or null for none. */
  opening: PensionOpening | null;
  /** The one it has, when that is another. */
  openingReplaced: PensionOpening | null;
};

type EarlierRow = Omit<PensionExpectedRow, "state" | "movement_id" | "detail">;

export type PensionOpening = { occurred_on: string; pesos: number; cuotas: number };

const sameOpening = (a: PensionOpening | null, b: PensionOpening | null) =>
  a === b || (a !== null && b !== null && a.occurred_on === b.occurred_on && a.pesos === b.pesos && a.cuotas === b.cuotas);

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function expectedRow(r: ShapedLedgerRow): Omit<PensionExpectedRow, "state" | "movement_id" | "detail"> {
  return { period: r.periods.join(","), kind: r.kind, occurred_on: r.occurred_on, pesos: r.pesos, cuotas: r.cuotas };
}

/**
 * What the fund manager's website shows against what the app builds. The site states its balance
 * as cuotas × valor cuota = pesos; the app values the account at the day that valor cuota shows
 * in its own series. The two must agree to the peso (1 of rounding): a residue in the ledger's
 * cuotas, a price the app carries on another day, or a different price all show up here.
 * A valor cuota the app's series does not carry yet (the SP publishes late) is `waiting`, not a
 * problem: the next read compares it.
 */
export const PENSION_VALUE_TOLERANCE_CLP = 1;
const VALUE_LOOKBACK_DAYS = 30;

export function checkPensionStatedValue(
  stated: { cuotas: number; valor_cuota: number; pesos: number },
  series: readonly PensionSeriesRow[],
  today: string,
  /** The app's value of the account on a day, including the rows this read would write. */
  appValueAt: (day: string) => number
): { check: PensionValueCheck; problems: string[] } {
  const problems: string[] = [];
  const siteProduct = stated.cuotas * stated.valor_cuota;
  if (Math.abs(siteProduct - stated.pesos) > PENSION_VALUE_TOLERANCE_CLP) {
    problems.push(
      `the website's own figures disagree: ${stated.cuotas} cuotas × ${stated.valor_cuota} = ${Math.round(siteProduct)}, it states ${stated.pesos} pesos`
    );
  }
  const day = firstVisibleDayOfValue(
    series,
    stated.valor_cuota,
    chileCalendarAddDays(today, -VALUE_LOOKBACK_DAYS),
    chileCalendarAddDays(today, 1)
  );
  if (day == null) {
    const last = series.at(-1);
    return {
      check: waitingCheck(stated, `valor cuota ${stated.valor_cuota} is not in the app's series yet (latest ${last?.unit_value ?? "none"} on ${last?.day ?? "—"})`),
      problems,
    };
  }
  const appPesos = appValueAt(day);
  const diff = appPesos - stated.pesos;
  const matches = Math.abs(diff) <= PENSION_VALUE_TOLERANCE_CLP;
  if (!matches) {
    problems.push(
      `the website states ${stated.pesos} pesos (${stated.cuotas} cuotas × ${stated.valor_cuota}); the app builds ${Math.round(appPesos)} on ${day}, the day that valor cuota shows (${diff > 0 ? "+" : ""}${Math.round(diff)})`
    );
  }
  return {
    check: {
      status: matches ? "match" : "mismatch",
      site_pesos: stated.pesos,
      site_valor_cuota: stated.valor_cuota,
      site_cuotas: stated.cuotas,
      app_day: day,
      app_pesos: roundToCurrency(appPesos, HOME_CURRENCY),
      diff_clp: roundToCurrency(diff, HOME_CURRENCY),
      detail: null,
    },
    problems,
  };
}

/** One fund of a read: what the site states of it and its own rows, moves between accounts left out. */
export type PensionFundRead = {
  /** Null when nothing states what the account holds: the ledger is then all there is to go by. */
  balance: { cuotas: number } | null;
  contributions: { rows: readonly PensionContribution[] };
  movements: { from_period: string; rows: readonly PensionMovement[] };
};

/** What the certificates call for, against the ledger. Pure: the caller reads the rows. */
export function planPensionCertificates(
  payload: PensionFundRead,
  allRows: readonly PensionLedgerRow[],
  series: readonly PensionSeriesRow[],
  on: {
    /** The ledger's opening row (`pension_opening_movements`), if it has one. */
    openingId?: number | null;
    /** A read made after this one was already applied: the ledger may hold rows these certificates are too old to list. */
    superseded?: boolean;
    /** A read already agreed with a ledger that holds rows: what was held before them is settled, none included. */
    openingSettled?: boolean;
    /** The switches, arrivals and departures of the fund (`planPensionMoves`). */
    moves?: readonly PlannedMove[];
    /** What the account did at earlier managers and the changes between them, proven (`pensionWholeHistory.ts`). */
    earlierStays?: readonly EarlierRow[];
    /** The rows of those changes already in the ledger, when this read does not state them. */
    insideIds?: readonly number[];
    /** Moves whose price is not published yet, signed. */
    pendingMoves?: readonly { period: string; pesos: number; cuotas: number; valor_cuota: number }[];
  } = {}
): PensionPlan {
  const problems: string[] = [];
  const openingRow = allRows.find((l) => l.id === on.openingId) ?? null;

  for (const r of payload.movements.rows.filter((x) => x.code === CONTRIBUTION_CODE && x.cuotas > 0)) {
    const c = payload.contributions.rows.filter(
      (x) => x.period === r.period && x.pesos === r.pesos && Math.abs(x.cuotas - r.cuotas) < CUOTA_TOLERANCE
    );
    if (c.length !== 1) {
      problems.push(
        `período ${r.period}: the contribution of ${r.pesos} pesos (${r.cuotas} cuotas) is ${c.length === 0 ? "not on" : "twice on"} the contributions certificate`
      );
    }
  }

  const shaped = shapePensionLedgerRows(
    payload.movements.rows.map((r) => {
      const w = certificateRowPriceWindow(r.period);
      return { ...r, day: firstVisibleDayOfValue(series, r.valor_cuota, w.fromDay, w.beforeDay) };
    })
  );

  const earlierStays = on.earlierStays ?? [];
  const expected = [...earlierStays, ...shaped.rows.map(expectedRow)];
  const lastDay = expected.at(-1)?.occurred_on;
  const ledger = allRows.filter((l) => l !== openingRow && !(on.superseded && lastDay != null && l.occurred_on > lastDay!));
  const moves = on.moves ?? [];

  // Pair each row with an unused ledger row on its day with its cuotas.
  const used = new Set<number>([...(on.insideIds ?? []), ...moves.flatMap((m) => (m.state === "present" ? [m.movement_id] : []))]);
  const out: PensionExpectedRow[] = [];
  for (const e of expected) {
    const hit = ledger.find(
      (l) => !used.has(l.id) && l.occurred_on === e.occurred_on && Math.abs(l.units_delta - e.cuotas) < CUOTA_TOLERANCE
    );
    if (!hit) {
      out.push({ ...e, state: "new", movement_id: null, detail: null });
      continue;
    }
    used.add(hit.id);
    if (Math.round(hit.amount) !== e.pesos) {
      const detail = `the ledger has ${hit.amount} pesos`;
      problems.push(`período ${e.period} ${e.kind} on ${e.occurred_on}: certificate ${e.pesos} pesos, ${detail} (movement ${hit.id})`);
      out.push({ ...e, state: "conflict", movement_id: hit.id, detail });
    } else {
      out.push({ ...e, state: "present", movement_id: hit.id, detail: null });
    }
  }
  for (const p of shaped.pending) {
    out.push({
      period: p.period,
      kind: p.code === CONTRIBUTION_CODE ? "contribution" : "adjustment",
      occurred_on: null,
      pesos: p.pesos,
      cuotas: p.cuotas,
      state: "pending",
      movement_id: null,
      detail: `valor cuota ${p.valor_cuota} not in the series yet`,
    });
  }

  for (const p of on.pendingMoves ?? []) {
    out.push({ period: p.period, kind: "fund_switch", occurred_on: null, pesos: p.pesos, cuotas: p.cuotas, state: "pending", movement_id: null, detail: `valor cuota ${p.valor_cuota} not in the series yet` });
  }

  // The certificate covers its window completely: a ledger row inside it that no row answers is
  // a disagreement (a hand-entered row on another day, or one the fund manager reversed).
  const windowStart = expected.map((e) => e.occurred_on!).sort()[0];
  if (windowStart) {
    for (const l of ledger) {
      if (l.occurred_on >= windowStart && !used.has(l.id)) {
        problems.push(`movement ${l.id} (${l.occurred_on}, ${l.units_delta} cuotas) is inside the certificate's window but not on it`);
      }
    }
  }

  const fresh = out.filter((r) => r.state === "new");
  const sumCuotas = (rows: readonly { cuotas: number }[]) => rows.reduce((t, r) => t + r.cuotas, 0);
  const ledgerRowsCuotas = ledger.reduce((t, l) => t + l.units_delta, 0);
  const openingCuotas = openingRow?.units_delta ?? 0;
  const pendingCount = out.filter((r) => r.state === "pending").length;
  const movedCuotas = (states: readonly PlannedMove["state"][]) => sumCuotas(moves.filter((m) => states.includes(m.state)));
  const arrives = moves.some((m) => m.state === "open" && m.direction === "in");

  const openingOnFile: PensionOpening | null = openingRow && { occurred_on: openingRow.occurred_on, pesos: openingRow.amount, cuotas: openingRow.units_delta };
  let opening = openingOnFile;
  const openAt = (day: string, cuotas: number): PensionOpening | null => {
    const held = round4(cuotas);
    if (Math.abs(held) < CUOTA_TOLERANCE) return null;
    if (held < 0) {
      problems.push(`the certificates add ${-held} cuotas more than the fund manager's balance${payload.balance ? ` of ${payload.balance.cuotas}` : ""}`);
      return null;
    }
    const price = [...series].reverse().find((x) => x.day <= day);
    if (!price) {
      problems.push(`no valor cuota on or before ${day}, the day before the certificate's first row`);
      return null;
    }
    return { occurred_on: day, pesos: roundToCurrency(held * price.unit_value, HOME_CURRENCY), cuotas: held };
  };
  if (openingRow) {
    // The opening already counts a row an earlier certificate brings: the ones older than it, and, when a
    // later read is in, every one that read did not list.
    const within = fresh.filter((r) => on.superseded || r.occurred_on! <= openingRow.occurred_on);
    if (within.length > 0) {
      const dayBefore = chileCalendarAddDays(windowStart!, -1);
      opening = openAt(dayBefore < openingRow.occurred_on ? dayBefore : openingRow.occurred_on, openingCuotas - sumCuotas(within));
    }
  } else if (payload.balance && !arrives && !on.superseded && !on.openingSettled && (windowStart != null || pendingCount === 0)) {
    const start = [windowStart, ...moves.map((m) => m.side.occurred_on)].filter((d) => d != null).sort()[0] ?? `${payload.movements.from_period}-01`;
    if (!ledger.some((l) => l.occurred_on < start)) {
      const listed = payload.movements.rows.reduce((t, r) => t + signedCuotas(r), 0) + sumCuotas(earlierStays) + movedCuotas(["present", "new", "open"]) + sumCuotas(on.pendingMoves ?? []);
      const unlisted = ledgerRowsCuotas - out.filter((r) => r.movement_id != null).reduce((t, r) => t + r.cuotas, 0) - movedCuotas(["present"]);
      opening = openAt(chileCalendarAddDays(start, -1), payload.balance.cuotas - listed - unlisted);
    }
  }

  const ledgerCuotas = ledgerRowsCuotas + openingCuotas;
  const ledgerAfter = ledgerRowsCuotas + (opening?.cuotas ?? 0) + sumCuotas(fresh) + movedCuotas(["new"]);
  // A side of a change of manager with no match is no row of the ledger; the manager counts it.
  if (payload.balance && pendingCount === 0 && Math.abs(ledgerAfter + movedCuotas(["open"]) - payload.balance.cuotas) >= BALANCE_TOLERANCE) {
    const waiting = moves.some((m) => m.state === "open") ? ` and ${movedCuotas(["open"]).toFixed(4)} of a change of manager` : "";
    problems.push(`the ledger would hold ${ledgerAfter.toFixed(4)} cuotas${waiting}; the fund manager states ${payload.balance.cuotas.toFixed(4)}`);
  }
  for (const m of moves) {
    out.push({
      period: m.side.period,
      kind: m.kind,
      occurred_on: m.side.occurred_on,
      pesos: m.pesos,
      cuotas: m.cuotas,
      state: m.state,
      movement_id: m.state === "present" ? m.movement_id : null,
      detail: m.state === "open" ? OTHER_SIDE_UNKNOWN : null,
    });
  }
  out.sort((a, b) => (a.occurred_on ?? "9999").localeCompare(b.occurred_on ?? "9999"));
  return { rows: out, problems, ledger_cuotas: round4(ledgerCuotas), ledger_cuotas_after: round4(ledgerAfter), opening, openingReplaced: sameOpening(openingOnFile, opening) ? null : openingOnFile };
}

/**
 * The account's cuota rows, signed as they move the account: single-leg rows as stored, and a
 * transfer leg (a withdrawal paid to a bank account, a fund switch) with its pesos and cuotas
 * negative when the money leaves, positive when it arrives — a transfer stores both unsigned.
 * The to-leg of a fund switch takes its own count (`counter_units_delta`, the cuotas the
 * receiving fund credited), as `transferToLegUnits` reads it; the from-leg always `units_delta`.
 */
export function loadPensionLedger(accountId: number): PensionLedgerRow[] {
  return db
    .prepare(
      `SELECT id, occurred_on, ${minorAmountSql("amount_minor", "currency")} AS amount, COALESCE(units_delta, 0) AS units_delta FROM movements
        WHERE account_id = ? AND currency = 'clp'
       UNION ALL
       SELECT id, occurred_on,
              CASE WHEN from_account_id = ? THEN -${minorAmountSql("amount_minor", "currency")} ELSE ${minorAmountSql("amount_minor", "currency")} END AS amount,
              CASE WHEN from_account_id = ? THEN -ABS(COALESCE(units_delta, 0))
                   ELSE ABS(COALESCE(counter_units_delta, units_delta, 0)) END AS units_delta
         FROM movements
        WHERE account_id IS NULL AND currency = 'clp' AND (from_account_id = ? OR to_account_id = ?)
        ORDER BY occurred_on, id`
    )
    .all(accountId, accountId, accountId, accountId, accountId) as PensionLedgerRow[];
}

function loadSeries(seriesKey: string): PensionSeriesRow[] {
  assertFundSeriesClp(seriesKey, "pensionAccountCertificatesApply");
  return db.prepare(`SELECT day, unit_value FROM fund_unit_daily WHERE series_key = ? ORDER BY day`).all(seriesKey) as PensionSeriesRow[];
}

const cents = (n: number) => Math.round(n * 100);

/** The day the rows of a certificate can first be priced on: its own first period, or its window when it lists none. */
function firstPriceDay(certificate: PensionAccountCertificatesPayload["movements"][number]): string {
  const period = certificate.rows.map((r) => r.period).sort()[0] ?? certificate.to_period;
  return certificateRowPriceWindow(period).fromDay;
}

/**
 * The last year whose prices the certificates' rows of a fund need: all there are while the account holds it, else that
 * of its last row's window, which holds the arrival at another manager too. Rows of the last twelve períodos reach this
 * year, so only a read in full asks for less.
 */
function lastPriceYear(payload: PensionAccountCertificatesPayload, m: PensionAccountCertificatesPayload["movements"][number]): number {
  const last = m.rows.map((r) => r.period).sort().at(-1);
  if (last === undefined || payload.holdings.some((h) => h.fund === m.fund && h.cuotas > 0)) return Infinity;
  return Number(certificateRowPriceWindow(last).beforeDay.slice(0, 4));
}

const fundName = (manager: string, fund: string) => `AFP ${manager.toUpperCase()}'s fund ${fund}`;

function unpricedFund(manager: string, fund: string, why: string): IngestRefusal {
  return new IngestRefusal("invalid_payload", `pension: nothing prices ${fundName(manager, fund)}: ${why}. The account cannot be valued until its unit values have a source`);
}

/** The unit values the certificates' rows are dated by that the install lacks; before the transaction, writes nothing. */
export async function fetchPensionPrices(
  payload: PensionAccountCertificatesPayload,
  fetchYears?: (fund: string, from: number, to: number) => Promise<SpAfpFundUnitRow[]>
): Promise<SpAfpFundUnitRow[]> {
  const rows: SpAfpFundUnitRow[] = [];
  for (const m of payload.movements) {
    const f = { afp: payload.manager, fund: m.fund };
    try {
      rows.push(...(await fetchMissingAfpYears(f, Number(firstPriceDay(m).slice(0, 4)), chileCalendarTodayYmd(), fetchYears, lastPriceYear(payload, m))));
    } catch (err) {
      if (err instanceof UnpublishedFundError) throw unpricedFund(payload.manager, m.fund, "the Superintendencia de Pensiones publishes no unit values of a fund with that code");
      throw err;
    }
  }
  return rows;
}

/** Thrown to take back the rows of a read that disagrees with them written. */
class PlanDisagrees extends Error {}

export function applyPensionAccountCertificates(
  payload: PensionAccountCertificatesPayload,
  sourceRef: string,
  prices: readonly SpAfpFundUnitRow[] = []
): PensionAccountCertificatesApplyDetails {
  // Certificates with no reading of the account are all that says it exists: refused, they leave no account.
  let refused: PensionAccountCertificatesApplyDetails | null = null;
  try {
    return db.transaction(() => {
      const details = applyCertificates(payload, sourceRef, prices);
      if (payload.balance_source === "certificate" && !details.applied && details.accounts_created?.length) {
        refused = details;
        throw new PlanDisagrees();
      }
      return details;
    })();
  } catch (err) {
    if (!(err instanceof PlanDisagrees) || refused === null) throw err;
    noteSavepointRolledBack();
    return { ...(refused as PensionAccountCertificatesApplyDetails), funds: [], price_days_added: [], accounts_created: [] };
  }
}

/** Whether another manager's official value of the fund was this price on a day of a window. */
function otherManagersPrices(manager: string, fund: string, fromDay: string): FundCertificate["isAnotherManagersPrice"] {
  const byPrice = new Map<number, string[]>();
  const rows = db
    .prepare(`SELECT day, unit_value FROM pension_fund_unit_official WHERE fund = ? AND afp <> ? AND day >= ?`)
    .all(fund, manager, fromDay) as PensionSeriesRow[];
  for (const r of rows) {
    const days = byPrice.get(cents(r.unit_value));
    if (days) days.push(r.day);
    else byPrice.set(cents(r.unit_value), [r.day]);
  }
  return (valor, from, before) => (byPrice.get(cents(valor)) ?? []).some((d) => d >= from && d < before);
}

/** Whether the units a read of `readDay` states have left since: an older document does not reopen the series that ended with them. */
function leftSince(f: AfpFund, readDay: string): boolean {
  const id = findAfpAccountId(f);
  if (id === null || loadPensionLedger(id).length === 0 || Math.abs(unitsNotLeft(id)) >= CUOTA_TOLERANCE) return false;
  const end = db.prepare(`SELECT MAX(day) FROM fund_unit_daily WHERE series_key = ?`).pluck().get(afpDisplaySeriesKey(f.afp, f.fund)) as string | null;
  return end !== null && readDay <= end;
}

/** What a read proves of the member's whole life: nothing when it says no day of joining, and why not when it does not prove it. */
type Life = { joinedOn: string | null; history: WholeHistory | null; reason: string | null };

function readLife(payload: PensionAccountCertificatesPayload): Life {
  const joined = [...new Set(payload.movements.map((m) => m.joined_system_on ?? null))];
  const [joinedOn] = joined;
  if (joined.length !== 1 || joinedOn == null) return { joinedOn: null, history: null, reason: payload.balance_source === "certificate" ? "they do not say when the member joined the pension system" : null };
  try {
    return { joinedOn, history: wholeHistoryOf(payload, joinedOn), reason: null };
  } catch (err) {
    if (!(err instanceof NotWhole)) throw err;
    return { joinedOn, history: null, reason: err.message };
  }
}

const MANAGER_CHANGE_ROW = "manager_change";

/** A proven whole life the account can hold: on an empty one, in place of its opening, or already there (`onFile`). */
type UsableHistory = { accountId: number; onFile: boolean; openingId: number | null; stays: WholeHistory["stays"]; rows: EarlierRow[]; changes: ManagerChange[] };

/** Why not, in words, when the install already counts the member's money some other way. */
function usableHistory({ stays }: WholeHistory, accountId: number): UsableHistory | string {
  const changes = managerChanges(stays);
  const rows = [
    ...stays.flatMap((s) => s.rows.map(expectedRow)),
    ...changes.map((c): EarlierRow => ({ period: c.occurred_on.slice(0, 7), kind: MANAGER_CHANGE_ROW, occurred_on: c.occurred_on, pesos: 0, cuotas: c.cuotas })),
  ].sort((a, b) => a.occurred_on!.localeCompare(b.occurred_on!));
  const usable = { accountId, stays, rows, changes };
  const onFile = pensionStays(accountId);
  if (onFile.length > 0) return sameStays(onFile, stays) ? { ...usable, onFile: true, openingId: null } : "they state other changes of manager than the ones the account holds";
  const others = listAfpFundAccounts().filter((a) => a.accountId !== accountId);
  if (others.some((a) => loadPensionLedger(a.accountId).length > 0)) return "another pension account already holds rows";
  if ([accountId, ...others.map((a) => a.accountId)].some((id) => openTransferCuotas(id) !== 0)) return "money that changed fund manager waits for its other side";
  if (loadPensionLedger(accountId).length === 0) return { ...usable, onFile: false, openingId: null };
  const openings = [pensionOpeningId(accountId), ...arrivalOpeningIds(accountId)].filter((id) => id !== null);
  const [openingId] = openings;
  if (openingId === undefined || openings.length > 1) return "the account already holds rows, and no one opening balance the certificates could replace";
  if (holdsAnswer(openingId) || namedByRefusal(openingId)) return `a note, category or link is filed on the opening balance (movement ${openingId})`;
  return { ...usable, onFile: false, openingId };
}

function changeOf(whole: UsableHistory | null, r: PensionExpectedRow): ManagerChange {
  const change = whole?.changes.find((c) => c.occurred_on === r.occurred_on && c.cuotas === r.cuotas);
  if (!change) throw new Error(`pension: the change of manager of ${r.occurred_on} is not one of the certificates'`);
  return change;
}

const UNWHOLE_KEY_PREFIX = "pension-history:";

/** Says why an account opens with a balance instead of the years before; ended once it holds them. */
function reportUnwholeHistory(accountId: number, reason: string | null): void {
  const key = `${UNWHOLE_KEY_PREFIX}${accountId}`;
  const openingId = pensionOpeningId(accountId) ?? arrivalOpeningIds(accountId)[0];
  const opening = openingId === undefined ? undefined : loadPensionLedger(accountId).find((l) => l.id === openingId);
  if (!opening) {
    resolveAppMessages(key);
    return;
  }
  const why = reason ?? "the certificates list no row for it";
  const { name } = db.prepare(`SELECT name FROM accounts WHERE id = ?`).get(accountId) as { name: string };
  raiseConditionOnce(
    key,
    "A pension account opens with a balance, not with its whole history",
    `Account ${accountId} «${name}» counts what it held on ${opening.occurred_on} (${opening.units_delta} cuotas) as one opening balance, with no contribution before it: ${why}. If your AFP can give you both certificates from the day you joined the pension system, upload them on the account's page.`,
    { facts: [why] }
  );
}

type FundPlan = { fund: string; accountId: number; openingId: number | null; plan: PensionPlan; moves: PlannedMove[]; earlier: number };

type PlannedFunds = { whole: UsableHistory | null; plans: FundPlan[]; problems: string[]; moves: ReturnType<typeof planPensionMoves> };

const NO_PROBLEM_READ = `SELECT 1 FROM pension_account_reads WHERE account_id = ? AND problems_json = '[]'`;

function applyCertificates(
  payload: PensionAccountCertificatesPayload,
  sourceRef: string,
  prices: readonly SpAfpFundUnitRow[]
): PensionAccountCertificatesApplyDetails {
  const { manager } = payload;
  const stated = new Map(payload.holdings.map((h) => [h.fund, h]));
  const readDay = chileWallClockAt(new Date(payload.read_at)).ymd;
  const byCertificate = payload.balance_source === "certificate";
  if (pensionIssuerOf(manager)?.movement_codes === null) {
    throw new IngestRefusal("invalid_payload", `pension: AFP ${manager.toUpperCase()}'s movement codes are not known yet, so its certificates cannot be booked`);
  }
  const onLedger = (fund: string) => {
    const id = byCertificate ? findAfpAccountId({ afp: manager, fund }) : null;
    return id === null ? 0 : round4(loadPensionLedger(id).reduce((t, l) => t + l.units_delta, 0));
  };
  const heldCuotas = (fund: string) => stated.get(fund)?.cuotas ?? onLedger(fund);
  upsertSpAfpFundUnits(prices, { dryRun: false });
  const seriesOf = new Map<string, PensionSeriesRow[]>();
  const priceDaysAdded: PensionAccountCertificatesApplyDetails["price_days_added"] = [];
  for (const { fund } of payload.movements) {
    const added = backfillAfpDisplay({ afp: manager, fund }, heldCuotas(fund) > 0 && !leftSince({ afp: manager, fund }, readDay), chileCalendarTodayYmd());
    if (added) priceDaysAdded.push({ fund, ...added });
    const series = loadSeries(afpDisplaySeriesKey(manager, fund));
    if (heldCuotas(fund) > 0 && series.length === 0) {
      throw unpricedFund(manager, fund, "the Superintendencia de Pensiones' file of that fund has no value of this manager");
    }
    seriesOf.set(fund, series);
  }

  // What the account did at earlier managers is read as the rows of its own, or not at all.
  const life = readLife(payload);
  const presentAccount = life.history && findAfpAccountId({ afp: manager, fund: life.history.stays.at(-1)!.fund });
  const holdsWhole = presentAccount !== null && pensionStays(presentAccount).length > 0;
  const ownLedgers = listAfpFundAccounts().filter((a) => a.afp === manager).flatMap((a) => loadPensionLedger(a.accountId));
  const read = readCertificates(
    manager,
    payload.movements.map((m) => ({
      fund: m.fund,
      rows: m.rows,
      series: seriesOf.get(m.fund)!,
      isAnotherManagersPrice: otherManagersPrices(manager, m.fund, firstPriceDay(m)),
    })),
    (day) => !holdsWhole && ownLedgers.some((l) => l.occurred_on < day)
  );

  // A fund only an earlier manager held is on the certificates and in no account of this one.
  const accounts = new Map<string, number>();
  const accountsCreated: string[] = [];
  const moved = new Set([...read.switches.flatMap((s) => [s.out, s.in]), ...read.arrivals, ...read.departures].map((m) => m.fund));
  for (const { fund } of payload.movements) {
    const concerns = heldCuotas(fund) > 0 || (read.own.get(fund) ?? []).some((r) => r.cuotas > 0) || moved.has(fund) || read.pendingMoves.some((m) => m.fund === fund);
    const found = findAfpAccountId({ afp: manager, fund });
    if (concerns && found === null) accountsCreated.push(fund);
    const id = concerns ? ensureAfpAccount({ afp: manager, fund }) : found;
    if (id !== null) accounts.set(fund, id);
  }
  const accountOf = (fund: string): number => {
    const id = accounts.get(fund);
    if (id === undefined) throw new Error(`pension: no account of ${fundName(manager, fund)}`);
    return id;
  };
  const problems = [...read.problems];
  const plans: FundPlan[] = [];
  // A member of one manager all their life: the certificates list everything the account ever did.
  const listsAll = (accountId: number) => life.joinedOn !== null && life.reason === null && life.history === null && loadPensionLedger(accountId).length === 0;
  const planFunds = (whole: UsableHistory | null): PlannedFunds => {
    const planned: PlannedFunds = { whole, plans: [], problems: [], moves: new Map() };
    // A change of manager the account holds inside it, or is about to, is no side of a transfer.
    const outside = (direction: "in" | "out") => (s: MoveSide) =>
      !isInsideAccount(accountOf(s.fund), direction, s) && !(direction === "in" && whole?.accountId === accountOf(s.fund) && whole.stays.some((x) => x.arrived_cuotas !== null && x.from_day === s.occurred_on));
    planned.moves = planPensionMoves(manager, { ...read, arrivals: read.arrivals.filter(outside("in")), departures: read.departures.filter(outside("out")) }, accountOf);
    for (const m of payload.movements) {
      const accountId = accounts.get(m.fund);
      if (accountId === undefined) continue;
      const here = whole?.accountId === accountId ? whole : null;
      const openingId = here ? here.openingId : pensionOpeningId(accountId);
      const ledger = loadPensionLedger(accountId);
      const fundMoves = planned.moves.get(m.fund) ?? [];
      const plan = planPensionCertificates(
        { balance: byCertificate && !whole && !listsAll(accountId) ? null : { cuotas: heldCuotas(m.fund) }, contributions: { rows: payload.contributions.rows.filter((r) => r.fund === m.fund) }, movements: { from_period: m.from_period, rows: read.own.get(m.fund)! } },
        ledger,
        seriesOf.get(m.fund)!,
        {
          openingId,
          superseded: db.prepare(`${NO_PROBLEM_READ} AND julianday(read_at) > julianday(?) LIMIT 1`).get(accountId, payload.read_at) !== undefined,
          openingSettled: ledger.length > 0 && db.prepare(`${NO_PROBLEM_READ} LIMIT 1`).get(accountId) !== undefined,
          moves: fundMoves,
          pendingMoves: read.pendingMoves.filter((p) => p.fund === m.fund),
          ...(here ? { earlierStays: here.rows } : { insideIds: pensionStays(accountId).flatMap((x) => (x.movement_id === null ? [] : [x.movement_id])) }),
        }
      );
      const label = payload.movements.length > 1 ? `fund ${m.fund}: ` : "";
      planned.problems.push(...plan.problems.map((p) => label + p));
      planned.plans.push({ fund: m.fund, accountId, openingId, plan, moves: fundMoves, earlier: here ? 0 : (read.earlier.get(m.fund) ?? 0) });
    }
    return planned;
  };
  /** With the whole life as the account's rows when it is proven and adds up, else what came before as an opening. */
  const planWholeOrOpened = (): PlannedFunds => {
    const usable = life.history && usableHistory(life.history, accountOf(life.history.stays.at(-1)!.fund));
    if (typeof usable === "string") life.reason = usable;
    else if (usable) {
      const planned = planFunds(usable);
      const left = planned.plans.find((p) => p.accountId === usable.accountId)?.plan.opening;
      if (usable.onFile || (!left && planned.problems.length === 0)) return planned;
      life.reason = left ? `${left.cuotas} cuotas are on no row of the certificates` : planned.problems.join("; ");
    }
    claimArrivalOpenings(read.arrivals, accountOf);
    const planned = planFunds(null);
    // Rows the account already holds are what joins these to it: without one, what lies between is unknown.
    const joined = (p: FundPlan) => p.plan.rows.some((r) => r.state === "present") || (listsAll(p.accountId) && p.plan.opening === null);
    if (byCertificate && !planned.plans.every(joined)) {
      planned.problems.push(`no reading of the account states its balance, and the certificates do not prove it: ${life.reason ?? "the account holds none of their rows"}`);
    }
    return planned;
  };

  // The app's value is read with the rows written, then they are taken back if anything disagrees (a dry
  // run is the ingest receiver's rollback). The claim of an old opening goes with them: judged without what its
  // certificate states, it could pair with a departure that contradicts it.
  const checks = new Map<string, PensionValueCheck>();
  let written: { inserted: number; perFund: Map<string, number> } | null = null;
  try {
    db.transaction(() => {
      const planned = planWholeOrOpened();
      const { moves } = planned;
      plans.push(...planned.plans);
      problems.push(...planned.problems);

      const perFund = new Map<string, number>();
      for (const p of plans) {
        let n = writePensionOpening(p.accountId, p.openingId, p.plan.opening);
        for (const r of p.plan.rows.filter((x) => x.state === "new" && !isMoveRow(x))) {
          r.movement_id = r.kind === MANAGER_CHANGE_ROW ? insertManagerChange(p.accountId, changeOf(planned.whole, r)) : insertPensionRow(p.accountId, r);
          n += 1;
        }
        if (planned.whole?.accountId === p.accountId && !planned.whole.onFile) {
          writeStays(p.accountId, planned.whole.stays, p.plan.rows.filter((x) => x.kind === MANAGER_CHANGE_ROW).map((x) => x.movement_id!));
        }
        perFund.set(p.fund, n);
      }
      recordArrivalStatements(read, accountOf);
      const transfers = writePensionMoves(moves, accountOf);
      const settled = settlePensionManagerTransfers();
      for (const p of plans) {
        for (const r of p.plan.rows.filter((x) => x.state === "new" && isMoveRow(x))) {
          const move = p.moves.find((m) => m.state === "new" && m.side.occurred_on === r.occurred_on && m.cuotas === r.cuotas);
          if (move?.state !== "new") throw new Error(`pension: the ${r.kind} of ${r.occurred_on} has no planned transfer`);
          r.movement_id = transfers.get(move.transfer) ?? null;
        }
        // What the settle made of each side: a transfer or an opening now, or one it withdrew.
        for (const r of p.plan.rows.filter((x) => x.kind === "manager_transfer")) {
          const direction = r.cuotas > 0 ? "in" : "out";
          const side = { occurred_on: r.occurred_on!, cuotas: Math.abs(r.cuotas) };
          const isRow = (s: Parameters<typeof isSide>[0]) => isSide(s, p.accountId, side);
          const now = settled.transfers.find((t) => isRow(t[direction]));
          const opened = direction === "in" ? settled.openings.find((o) => isRow(o.in)) : undefined;
          if (now) Object.assign(r, { state: "new", movement_id: now.movement_id, detail: null });
          else if (opened) Object.assign(r, { state: "new", movement_id: opened.movement_id, detail: NO_EARLIER_MANAGER });
          else if (isOpenPensionSide(p.accountId, direction, side)) Object.assign(r, { state: "open", movement_id: null, detail: OTHER_SIDE_UNKNOWN });
        }
        p.plan.ledger_cuotas_after = round4(loadPensionLedger(p.accountId).reduce((t, l) => t + l.units_delta, 0));
        const holding = stated.get(p.fund);
        if (!holding || holding.cuotas === 0) continue;
        if (byCertificate) {
          checks.set(p.fund, waitingCheck(holding, "not checked against the AFP: no reading of the account came with the certificates"));
          continue;
        }
        if (Math.abs(openTransferCuotas(p.accountId)) >= CUOTA_TOLERANCE) {
          checks.set(p.fund, waitingCheck(holding, "money that changed fund manager is not in the account yet"));
          continue;
        }
        const value = checkPensionStatedValue(holding, seriesOf.get(p.fund)!, readDay, (day) => appValueAt(p.accountId, day));
        checks.set(p.fund, value.check);
        problems.push(...value.problems);
      }
      if (problems.length > 0) throw new PlanDisagrees();
      const inserted = [...perFund.values()].reduce((t, n) => t + n, 0) + transfers.size + settled.transfers.length + settled.openings.length;
      written = { inserted, perFund };
    })();
  } catch (err) {
    if (!(err instanceof PlanDisagrees)) throw err;
    noteSavepointRolledBack();
    for (const p of plans) for (const r of p.plan.rows) if (r.state === "new") r.movement_id = null;
  }
  const done = written as { inserted: number; perFund: Map<string, number> } | null;
  for (const p of plans) {
    db.prepare(
      `INSERT INTO pension_account_reads
         (provider, account_id, source_ref, read_at, received_at, applied, new_rows, inserted, pending, problems_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      `afp_${manager}`,
      p.accountId,
      sourceRef,
      payload.read_at,
      new Date().toISOString(),
      1,
      p.plan.rows.filter((r) => r.state === "new").length,
      done?.perFund.get(p.fund) ?? 0,
      pendingOf(p.plan),
      JSON.stringify(problems)
    );
  }
  if (done) {
    reportOpenPensionTransfers();
    if (life.joinedOn !== null) for (const p of plans) reportUnwholeHistory(p.accountId, life.reason);
  }
  return {
    applied: done !== null,
    funds: plans.map(
      (p): PensionFundApplyDetails => ({
        fund: p.fund,
        account_id: p.accountId,
        rows: p.plan.rows,
        opening: p.plan.opening,
        ...(p.plan.openingReplaced ? { opening_replaced: p.plan.openingReplaced } : {}),
        earlier_manager_rows: p.earlier,
        ...((p.plan.opening !== null || arrivalOpeningIds(p.accountId).length > 0) && life.reason !== null ? { history_not_whole: life.reason } : {}),
        balance: { stated_cuotas: byCertificate ? p.plan.ledger_cuotas_after : heldCuotas(p.fund), ledger_cuotas_after: p.plan.ledger_cuotas_after },
        value_check: checks.get(p.fund) ?? null,
      })
    ),
    inserted: done?.inserted ?? 0,
    pending: plans.reduce((t, p) => t + pendingOf(p.plan), 0),
    price_days_added: priceDaysAdded,
    accounts_created: accountsCreated,
    problems,
  };
}

const pendingOf = (plan: PensionPlan) => plan.rows.filter((r) => r.state === "pending").length;
const isMoveRow = (r: PensionExpectedRow) => r.kind === "fund_switch" || r.kind === "manager_transfer";

function waitingCheck(stated: { cuotas: number; valor_cuota: number; pesos: number }, detail: string): PensionValueCheck {
  return {
    status: "waiting",
    site_pesos: stated.pesos,
    site_valor_cuota: stated.valor_cuota,
    site_cuotas: stated.cuotas,
    app_day: null,
    app_pesos: null,
    diff_clp: null,
    detail,
  };
}

function insertPensionRow(accountId: number, r: PensionExpectedRow): number {
  const periods = r.period.split(",");
  const note = pensionLedgerNote({ kind: r.kind as ShapedLedgerRow["kind"], periods, occurred_on: r.occurred_on!, pesos: r.pesos, cuotas: r.cuotas });
  const id = insertMovement({ accountId, amount: r.pesos, currency: HOME_CURRENCY, occurredOn: r.occurred_on!, note, unitsDelta: r.cuotas, evidence: APP_EVIDENCE });
  recordContributionPeriods(id, periods);
  return id;
}

/** The account's opening row (`pension_opening_movements`), or null when it has none. */
function pensionOpeningId(accountId: number): number | null {
  return (db.prepare(`SELECT movement_id FROM pension_opening_movements WHERE account_id = ?`).pluck().get(accountId) as number | undefined) ?? null;
}

/** Makes the opening row the wanted one; one already right keeps its id. Returns how many rows it wrote. */
function writePensionOpening(accountId: number, currentId: number | null, wanted: PensionOpening | null): number {
  if (currentId != null) {
    const current = loadPensionLedger(accountId).find((l) => l.id === currentId);
    if (!current) throw new Error(`pension: the opening row ${currentId} is not a movement of account ${accountId}`);
    if (wanted && current.occurred_on === wanted.occurred_on && current.amount === wanted.pesos && current.units_delta === wanted.cuotas) return 0;
    deleteMovements([currentId]);
  }
  if (!wanted) return 0;
  const id = insertMovement({
    accountId,
    amount: wanted.pesos,
    currency: HOME_CURRENCY,
    occurredOn: wanted.occurred_on,
    note: "AFP saldo anterior al primer certificado, sin detalle",
    unitsDelta: wanted.cuotas,
    flowKind: FLOW_KIND_OPENING_BALANCE,
    evidence: APP_EVIDENCE,
  });
  db.prepare(`INSERT INTO pension_opening_movements (account_id, movement_id) VALUES (?, ?)`).run(accountId, id);
  return 1;
}

/** The app's value of the account on a day. A ledger with no row holds nothing; any other account with no value throws. */
function appValueAt(accountId: number, day: string): number {
  const mark = accountMarkClpAtYmd(accountId, day)?.value_clp;
  if (mark != null) return mark;
  if (loadPensionLedger(accountId).length === 0) return 0;
  throw new Error(`pension: account ${accountId} has no value on ${day}`);
}

/**
 * The nightly balance read (`pension_account.balance`). Each fund's stated cuotas against its ledger's
 * decide whether the certificates must be read: anything that moves cuotas — a contribution, a
 * commission, a withdrawal, a change of fund — changes them. A fund the ledger holds and the site no longer
 * states is stated at none. With the cuotas equal, the stated pesos are checked against the app's value
 * (`checkPensionStatedValue`); a difference there is a price or framing error the certificates cannot
 * explain, so it fails the step.
 */
export function applyPensionAccountBalance(payload: PensionAccountBalancePayload): PensionAccountBalanceApplyDetails {
  const { manager } = payload;
  reportOpenPensionTransfers();
  const stated = new Map(payload.holdings.map((h) => [h.fund, h]));
  const problems: string[] = [];
  const funds: PensionFundBalance[] = [];
  const onFile = listAfpFundAccounts().filter((a) => a.afp === manager).map((a) => a.fund);
  for (const fund of new Set([...stated.keys(), ...onFile])) {
    const holding = stated.get(fund);
    const accountId = findAfpAccountId({ afp: manager, fund });
    if (accountId === null && !holding) continue;
    const ledger = accountId === null ? [] : loadPensionLedger(accountId);
    const ledgerCuotas = round4(ledger.reduce((s, l) => s + l.units_delta, 0));
    const open = accountId === null ? 0 : openTransferCuotas(accountId);
    const statedCuotas = holding?.cuotas ?? 0;
    const certificatesNeeded = Math.abs(ledgerCuotas + open - statedCuotas) >= BALANCE_TOLERANCE;
    if (!holding && !certificatesNeeded) continue;
    let check: PensionValueCheck | null = null;
    if (!certificatesNeeded && holding && accountId !== null && statedCuotas > 0 && Math.abs(open) < CUOTA_TOLERANCE) {
      const value = checkPensionStatedValue(holding, loadSeries(afpDisplaySeriesKey(manager, fund)), chileCalendarTodayYmd(), (day) => appValueAt(accountId, day));
      check = value.check;
      problems.push(...value.problems);
    }
    funds.push({
      fund,
      account_id: accountId,
      stated_cuotas: statedCuotas,
      ledger_cuotas: ledgerCuotas,
      certificates_needed: certificatesNeeded,
      history: ledger.length === 0 ? "full" : "recent",
      value_check: check,
    });
  }
  return { funds, certificates_needed: funds.some((f) => f.certificates_needed), problems };
}
