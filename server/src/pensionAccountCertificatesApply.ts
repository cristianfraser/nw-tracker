import { minorAmountSql } from "./moneySql.js";
import type {
  PensionAccountBalanceApplyDetails,
  PensionAccountBalancePayload,
  PensionAccountCertificatesApplyDetails,
  PensionAccountCertificatesPayload,
  PensionExpectedRow,
} from "nw-tracker-contracts";
import { assertFundSeriesClp } from "./fundUnitDaily.js";
import { accountMarkClpAtYmd } from "./accountMarkClpAtYmd.js";
import { ensureAfpUnoAccount, findAfpUnoAccountId } from "./afpAccounts.js";
import { backfillAfpUnoDisplay, fetchMissingAfpUnoYears } from "./afpUnoOfficialSync.js";
import { AFP_UNO_CUOTA_SERIES_KEY, AFP_UNO_FUND } from "./afpUnoSeries.js";
import { noteSavepointRolledBack } from "./cacheRegistry.js";
import { chileCalendarAddDays, chileCalendarTodayYmd, chileWallClockAt } from "./chileDate.js";

import { HOME_CURRENCY, roundToCurrency } from "./displayUnits.js";
import { db } from "./db.js";
import { IngestRefusal } from "./ingestReceiver.js";
import { FLOW_KIND_OPENING_BALANCE } from "./movementFlowType.js";
import { deleteMovements, insertMovement } from "./movementWrites.js";
import { recordContributionPeriods } from "./pensionContributionPeriods.js";
import {
  CONTRIBUTION_CODE,
  certificateRowPriceWindow,
  firstVisibleDayOfValue,
  pensionLedgerNote,
  shapePensionLedgerRows,
  signedCuotas,
  type ShapedLedgerRow,
} from "./pensionLedgerShape.js";
import type { SpAfpFundUnitRow } from "./spAfpFundUnits.js";

/**
 * A pension account's two certificates (`pension_account.certificates`) against its cuota ledger.
 *
 * The ledger has the shape `pensionLedgerShape.ts` gives it: one row per day UNO's price became
 * visible in the account's series (`afp_uno_cuota_a`, the display frame), carrying every
 * certificate row bought or sold at that price, netted; a withdrawal is its own row. A row whose
 * valor cuota is not in the series yet is pending. Each contribution (110101) must also be on the
 * contributions certificate with the same pesos and cuotas.
 *
 * A row is present when the ledger has one on that day with those cuotas (each ledger row answers
 * one row). Missing rows are written when the read applies, and only when nothing disagrees: a
 * ledger row inside the certificate's window that it does not list, a present row whose pesos
 * differ, a withdrawal missing from the ledger (entered by hand), or a ledger total that would
 * not be the fund manager's stated balance all fail the read and write nothing.
 *
 * The first certificates create the account (`afpAccounts.ts`). They cover twelve months, so what the
 * account held before them is one **opening** row (`pension_opening_movements`): the stated balance less
 * every row on file, on the day before the first one, at that day's price. It is derived once, while the
 * ledger holds nothing older than the certificate and no read has agreed with it yet; after that a total
 * that differs is a problem, as for any ledger. It is an `opening_balance`, as a broker's cash held before
 * its first document is: capital of its day, no income and no listed movement. An earlier certificate that
 * arrives later takes its rows out of the opening, so the ledger is the same in whichever order they come.
 */

const CUOTA_TOLERANCE = 0.005;
/**
 * The ledger carries cuotas to 4 decimals and the fund manager states its balance to 2, so a
 * total that is right equals the stated one at 4 decimals. A residue of 0,0002 cuotas is ~20
 * pesos at a 100.000 valor cuota — a row-matching tolerance would hide it.
 */
const BALANCE_TOLERANCE = 0.00005;

export type PensionLedgerRow = { id: number; occurred_on: string; amount: number; units_delta: number };
export type PensionSeriesRow = { day: string; unit_value: number };

export type PensionPlan = {
  rows: PensionExpectedRow[];
  problems: string[];
  ledger_cuotas: number;
  ledger_cuotas_after: number;
  /** The opening row the ledger should have, or null for none. */
  opening: PensionOpening | null;
};

export type PensionOpening = { occurred_on: string; pesos: number; cuotas: number };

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
export type PensionValueCheck = PensionAccountCertificatesApplyDetails["value_check"];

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
      check: {
        status: "waiting",
        site_pesos: stated.pesos,
        site_valor_cuota: stated.valor_cuota,
        site_cuotas: stated.cuotas,
        app_day: null,
        app_pesos: null,
        diff_clp: null,
        detail: `valor cuota ${stated.valor_cuota} is not in the app's series yet (latest ${last?.unit_value ?? "none"} on ${last?.day ?? "—"})`,
      },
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

/** What the certificates call for, against the ledger. Pure: the caller reads the rows. */
export function planPensionCertificates(
  payload: PensionAccountCertificatesPayload,
  allRows: readonly PensionLedgerRow[],
  series: readonly PensionSeriesRow[],
  on: {
    /** The ledger's opening row (`pension_opening_movements`), if it has one. */
    openingId?: number | null;
    /** A read made after this one was already applied: the ledger may hold rows these certificates are too old to list. */
    superseded?: boolean;
    /** A read already agreed with a ledger that holds rows: what was held before them is settled, none included. */
    openingSettled?: boolean;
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

  const lastDay = shaped.rows.at(-1)?.occurred_on;
  const ledger = allRows.filter((l) => l !== openingRow && !(on.superseded && lastDay != null && l.occurred_on > lastDay));

  // Pair each row with an unused ledger row on its day with its cuotas.
  const used = new Set<number>();
  const out: PensionExpectedRow[] = [];
  for (const e of shaped.rows.map(expectedRow)) {
    const hit = ledger.find(
      (l) => !used.has(l.id) && l.occurred_on === e.occurred_on && Math.abs(l.units_delta - e.cuotas) < CUOTA_TOLERANCE
    );
    if (!hit) {
      if (e.kind === "withdrawal") {
        problems.push(`período ${e.period}: a withdrawal of ${-e.cuotas} cuotas on ${e.occurred_on} is not in the ledger — enter it by hand`);
        out.push({ ...e, state: "conflict", movement_id: null, detail: "withdrawal not in the ledger" });
      } else {
        out.push({ ...e, state: "new", movement_id: null, detail: null });
      }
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

  // The certificate covers its window completely: a ledger row inside it that no row answers is
  // a disagreement (a hand-entered row on another day, or one the fund manager reversed).
  const windowStart = shaped.rows.map((e) => e.occurred_on).sort()[0];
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
  const pendingCount = shaped.pending.length;

  let opening: PensionOpening | null = openingRow && { occurred_on: openingRow.occurred_on, pesos: openingRow.amount, cuotas: openingRow.units_delta };
  const openAt = (day: string, cuotas: number): PensionOpening | null => {
    const held = round4(cuotas);
    if (Math.abs(held) < CUOTA_TOLERANCE) return null;
    if (held < 0) {
      problems.push(`the certificates add ${-held} cuotas more than the fund manager's balance of ${payload.balance.cuotas}`);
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
  } else if (!on.superseded && !on.openingSettled && (windowStart != null || pendingCount === 0)) {
    const start = windowStart ?? `${payload.movements.from_period}-01`;
    if (!ledger.some((l) => l.occurred_on < start)) {
      const listed = payload.movements.rows.reduce((t, r) => t + signedCuotas(r), 0);
      const unlisted = ledgerRowsCuotas - out.filter((r) => r.movement_id != null).reduce((t, r) => t + r.cuotas, 0);
      opening = openAt(chileCalendarAddDays(start, -1), payload.balance.cuotas - listed - unlisted);
    }
  }

  const ledgerCuotas = ledgerRowsCuotas + openingCuotas;
  const ledgerAfter = ledgerRowsCuotas + (opening?.cuotas ?? 0) + sumCuotas(fresh);
  if (pendingCount === 0 && Math.abs(ledgerAfter - payload.balance.cuotas) >= BALANCE_TOLERANCE) {
    problems.push(`the ledger would hold ${ledgerAfter.toFixed(4)} cuotas; the fund manager states ${payload.balance.cuotas.toFixed(4)}`);
  }
  out.sort((a, b) => (a.occurred_on ?? "9999").localeCompare(b.occurred_on ?? "9999"));
  return { rows: out, problems, ledger_cuotas: round4(ledgerCuotas), ledger_cuotas_after: round4(ledgerAfter), opening };
}

function requireReadableProduct(payload: { provider: string; product: string; fund: string }): void {
  if (payload.fund !== AFP_UNO_FUND) {
    throw new IngestRefusal("invalid_payload", `pension: the balance is in ${payload.provider}'s fund ${payload.fund}; the app has the unit values of fund ${AFP_UNO_FUND} only`);
  }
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

function loadSeries(fromPeriod: string): PensionSeriesRow[] {
  assertFundSeriesClp(AFP_UNO_CUOTA_SERIES_KEY, "pensionAccountCertificatesApply");
  return db
    .prepare(`SELECT day, unit_value FROM fund_unit_daily WHERE series_key = ? AND day >= ? ORDER BY day`)
    .all(AFP_UNO_CUOTA_SERIES_KEY, certificateRowPriceWindow(fromPeriod).fromDay) as PensionSeriesRow[];
}

/** The unit values the certificates' rows are dated by that the install lacks; before the transaction, writes nothing. */
export async function fetchPensionPrices(
  payload: PensionAccountCertificatesPayload,
  fetchYear?: (year: number) => Promise<SpAfpFundUnitRow[]>
): Promise<SpAfpFundUnitRow[]> {
  requireReadableProduct(payload);
  const { fromDay } = certificateRowPriceWindow(payload.movements.from_period);
  return fetchMissingAfpUnoYears(Number(fromDay.slice(0, 4)), chileCalendarTodayYmd(), fetchYear);
}

/** Thrown to take back the rows of a read that disagrees with them written. */
class PlanDisagrees extends Error {}

export function applyPensionAccountCertificates(
  payload: PensionAccountCertificatesPayload,
  sourceRef: string,
  prices: readonly SpAfpFundUnitRow[] = []
): PensionAccountCertificatesApplyDetails {
  requireReadableProduct(payload);
  return db.transaction(() => applyCertificates(payload, sourceRef, prices))();
}

function applyCertificates(
  payload: PensionAccountCertificatesPayload,
  sourceRef: string,
  prices: readonly SpAfpFundUnitRow[]
): PensionAccountCertificatesApplyDetails {
  backfillAfpUnoDisplay(prices, chileCalendarTodayYmd());
  const accountId = ensureAfpUnoAccount();
  const openingId = pensionOpeningMovementId(accountId);
  const superseded =
    db
      .prepare(`SELECT 1 FROM pension_account_reads WHERE account_id = ? AND problems_json = '[]' AND julianday(read_at) > julianday(?) LIMIT 1`)
      .get(accountId, payload.read_at) !== undefined;
  const series = loadSeries(payload.movements.from_period);
  const ledger = loadPensionLedger(accountId);
  const openingSettled =
    ledger.length > 0 && db.prepare(`SELECT 1 FROM pension_account_reads WHERE account_id = ? AND problems_json = '[]' LIMIT 1`).get(accountId) !== undefined;
  const plan = planPensionCertificates(payload, ledger, series, { openingId, superseded, openingSettled });
  const fresh = plan.rows.filter((r) => r.state === "new");

  // The app's value is read with the rows written, then they are taken back if anything disagrees (a dry
  // run is the ingest receiver's rollback).
  let written: { inserted: number; ids: number[] } | null = null;
  let check: PensionValueCheck | null = null;
  try {
    db.transaction(() => {
      const ids = fresh.map((r) => insertPensionRow(accountId, r));
      const inserted = ids.length + writePensionOpening(accountId, openingId, plan.opening);
      const value = checkPensionStatedValue(payload.balance, series, chileWallClockAt(new Date(payload.read_at)).ymd, (day) => appValueAt(accountId, day));
      check = value.check;
      plan.problems.push(...value.problems);
      if (plan.problems.length > 0) throw new PlanDisagrees();
      written = { inserted, ids };
    })();
  } catch (err) {
    if (!(err instanceof PlanDisagrees)) throw err;
    noteSavepointRolledBack();
  }
  const { inserted, ids } = (written as { inserted: number; ids: number[] } | null) ?? { inserted: 0, ids: [] };
  fresh.forEach((r, i) => (r.movement_id = ids[i] ?? null));
  const pending = plan.rows.filter((r) => r.state === "pending").length;
  db.prepare(
    `INSERT INTO pension_account_reads
       (provider, account_id, source_ref, read_at, received_at, applied, new_rows, inserted, pending, problems_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(payload.provider, accountId, sourceRef, payload.read_at, new Date().toISOString(), 1, fresh.length, inserted, pending, JSON.stringify(plan.problems));
  return {
    applied: written !== null,
    account_id: accountId,
    rows: plan.rows,
    opening: plan.opening,
    inserted,
    balance: { stated_cuotas: payload.balance.cuotas, ledger_cuotas_after: plan.ledger_cuotas_after },
    value_check: check!,
    pending,
    problems: plan.problems,
  };
}

function insertPensionRow(accountId: number, r: PensionExpectedRow): number {
  const periods = r.period.split(",");
  const note = pensionLedgerNote({ kind: r.kind as ShapedLedgerRow["kind"], periods, occurred_on: r.occurred_on!, pesos: r.pesos, cuotas: r.cuotas });
  const id = insertMovement({ accountId, amount: r.pesos, currency: HOME_CURRENCY, occurredOn: r.occurred_on!, note, unitsDelta: r.cuotas });
  recordContributionPeriods(id, periods);
  return id;
}

function pensionOpeningMovementId(accountId: number): number | null {
  const row = db.prepare(`SELECT movement_id FROM pension_opening_movements WHERE account_id = ?`).get(accountId) as { movement_id: number } | undefined;
  return row?.movement_id ?? null;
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
 * The nightly balance read (`pension_account.balance`). The stated cuotas against the ledger's
 * decide whether the certificates must be read: anything that moves cuotas — a contribution, a
 * commission, a withdrawal — changes them. With the cuotas equal, the stated pesos are checked
 * against the app's value (`checkPensionStatedValue`); a difference there is a price or framing
 * error the certificates cannot explain, so it fails the step.
 */
export function applyPensionAccountBalance(payload: PensionAccountBalancePayload): PensionAccountBalanceApplyDetails {
  requireReadableProduct(payload);
  const accountId = findAfpUnoAccountId();
  if (accountId === null) {
    // The certificates create it; a balance of nothing has nothing to create it for.
    const needed = payload.balance.cuotas >= BALANCE_TOLERANCE;
    return { account_id: null, stated_cuotas: payload.balance.cuotas, ledger_cuotas: 0, certificates_needed: needed, value_check: null, problems: [] };
  }
  const ledgerCuotas = round4(loadPensionLedger(accountId).reduce((s, l) => s + l.units_delta, 0));
  const certificatesNeeded = Math.abs(ledgerCuotas - payload.balance.cuotas) >= BALANCE_TOLERANCE;
  if (certificatesNeeded) {
    return {
      account_id: accountId,
      stated_cuotas: payload.balance.cuotas,
      ledger_cuotas: ledgerCuotas,
      certificates_needed: true,
      value_check: null,
      problems: [],
    };
  }
  const today = chileCalendarTodayYmd();
  assertFundSeriesClp(AFP_UNO_CUOTA_SERIES_KEY, "pensionAccountCertificatesApply");
  const series = db
    .prepare(`SELECT day, unit_value FROM fund_unit_daily WHERE series_key = ? AND day >= ? ORDER BY day`)
    .all(AFP_UNO_CUOTA_SERIES_KEY, chileCalendarAddDays(today, -60)) as PensionSeriesRow[];
  const value = checkPensionStatedValue(payload.balance, series, today, (day) => appValueAt(accountId, day));
  return {
    account_id: accountId,
    stated_cuotas: payload.balance.cuotas,
    ledger_cuotas: ledgerCuotas,
    certificates_needed: false,
    value_check: value.check,
    problems: value.problems,
  };
}
