/**
 * AFC (Fondo de Cesantía, Cuenta Individual) documents → the account's cuota ledger
 * (`unemployment_fund.documents`; ingest's `afc/documents.ts` reads the PDFs).
 *
 * Two documents from the AFC sucursal virtual:
 *
 * 1. **Certificado de cotizaciones previsionales acreditadas** — every cotización with período,
 *    empleador, renta imponible, monto and the exact **fecha de pago**, two legs per período
 *    (Cotiz. Trabajador 0,6 % + Cotiz. Empleador 1,6 %), closed by a `TOTAL` line. No cuotas are
 *    printed anywhere, and none are needed: the cuatrimestral cartola proves the AFC values the
 *    CIC at the Superintendencia's valor cuota (`afc_cic`) and credits each cotización at the
 *    valor cuota of its pay date (2026-09-22 calibration: 35 pesos off the cartola's printed
 *    comisiones over Jan–Apr 2026). So cuotas = monto ÷ valor cuota(fecha de pago), and the two
 *    legs of a período collapse into ONE movement dated the pay date.
 *
 * 2. **Estado cuatrimestral** (cartola) — saldo inicial / final with their dates, the period's
 *    cotizaciones (by MES DE PAGO), ganancia, comisiones and the printed identity
 *    `final = inicial + ingresos − egresos`. The AFC deducts its commission in cuotas, which the
 *    SP series does not carry, so each printed saldo is evidence of the cuota count on that day:
 *    a **true-up** movement per boundary (`cash_fee` when the ledger is above the saldo — the
 *    commission — `savings_earnings` when below) lands the ledger exactly on it. Both flow kinds
 *    are P/L to every deposit reader, never personal capital.
 *
 * The mail brings the second one alone. Until a certificate comes the account is valued from the
 * statements' balances (`unemploymentFundStatements.ts`); the first certificate turns it into this
 * ledger, and the statements keep only what the certificate does not reach (`applyStatements`).
 *
 * A contribution is known by the month it paid (`pension_contribution_periods`) and its day, a true-up
 * by its day (`unemployment_fund_statement_movements`, one per printed saldo day); re-imports are idempotent and a changed printed amount is reported as a mismatch, never
 * overwritten.
 */
import { bookedArrivalOn, movementArrival, movementArrivesAs, oldestArrival, type BookedStretches, type FlowArrival } from "./flows/flowFirstSeen.js";
import { minorAmountSql } from "./moneySql.js";
import type { UnemploymentFundDocumentsApplyDetails, UnemploymentFundDocumentsPayload } from "nw-tracker-contracts";
import { HOME_CURRENCY } from "nw-tracker-contracts/dto/apiConstants";
import { raiseConditionOnce, resolveAppMessages } from "./appMessages.js";
import { db } from "./db.js";
import { deleteMovements, insertMovement, restateMovementUnits, setMovementUnits } from "./movementWrites.js";
import { deleteProvisionalFeesThrough } from "./unemploymentFundProvisionalFees.js";
import { claimUnemploymentFundPayments, settleUnemploymentFundPaymentConditions } from "./unemploymentFundPayments.js";
import { recordContributionPeriods } from "./pensionContributionPeriods.js";
import { AFC_CIC_SERIES_KEY, fetchSpCesantiaYear, upsertAfcCicRows, type SpCesantiaRow } from "./afcCicSeries.js";
import { afpCuotasCumulativeThroughDate } from "./afpUnoValuation.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { fundUnitClpOnOrBefore } from "./fundUnitDaily.js";
import { monthKeyFromYmd } from "nw-tracker-contracts/formats/months";
import { contributionsOf, planStatementIntervals, statedBalances, UnemploymentFundStatementConflict, withdrawalNotOnFile, type StatementInterval, type UnemploymentFundStatementFact } from "./unemploymentFundStatementPlan.js";
import {
  applyStatedBalances,
  bookedStatementStretches,
  deleteStatementValuations,
  ensureUnemploymentFundAccount,
  findUnemploymentFundAccountId,
  outflowsOnFile,
  recordStatementMovement,
  statementMovements,
  type StatementMovement,
  statementValuations,
  storedStatements,
  storeStatement,
  syncStatementMovements,
  unemploymentFundHoldsUnits,
  type WantedStatementMovement,
} from "./unemploymentFundStatements.js";
import { APP_EVIDENCE, GENERATED_EVIDENCE } from "./flows/movementEvidence.js";

// ---------------------------------------------------------------------------------------------
// Certificado de cotizaciones
// ---------------------------------------------------------------------------------------------

export type AfcCotizacionLeg = {
  /** `YYYY-MM` período the cotización belongs to. */
  period_ym: string;
  employer_rut: string;
  /** May be empty when the layout wrapped the name onto its own lines. */
  employer: string;
  renta_imponible_clp: number;
  amount_clp: number;
  /** Fecha de pago — the day the AFC credits the cuotas. */
  pay_ymd: string;
};

export type AfcCotizacionesCertificate = {
  legs: AfcCotizacionLeg[];
  total_clp: number;
};

export type AfcContribution = {
  period_ym: string;
  pay_ymd: string;
  amount_clp: number;
  employer: string;
  legs: AfcCotizacionLeg[];
};

/** One contribution per (período, fecha de pago): the trabajador + empleador legs collapse. */
export function groupAfcContributions(legs: readonly AfcCotizacionLeg[]): AfcContribution[] {
  const byKey = new Map<string, AfcContribution>();
  for (const l of legs) {
    const key = `${l.period_ym}|${l.pay_ymd}`;
    let c = byKey.get(key);
    if (!c) {
      c = { period_ym: l.period_ym, pay_ymd: l.pay_ymd, amount_clp: 0, employer: "", legs: [] };
      byKey.set(key, c);
    }
    c.amount_clp += l.amount_clp;
    c.legs.push(l);
    if (!c.employer && l.employer) c.employer = l.employer;
  }
  return [...byKey.values()].sort((a, b) => a.pay_ymd.localeCompare(b.pay_ymd) || a.period_ym.localeCompare(b.period_ym));
}

function afcContributionNote(c: AfcContribution): string {
  const legs = c.legs.map((l) => `${l.amount_clp}`).join(" + ");
  const employer = c.employer ? ` · ${c.employer}` : "";
  return `AFC cotización — período ${c.period_ym} (pago ${c.pay_ymd})${employer} · legs ${legs}`;
}

export type AfcMovementRow = {
  id: number;
  occurred_on: string;
  amount: number;
  currency: string;
  units_delta: number | null;
  flow_kind: string | null;
  /** The month a contribution of the certificate paid; null for any other row. */
  period_ym: string | null;
  account_id: number | null;
  from_account_id: number | null;
  to_account_id: number | null;
};

function listAccountMovements(accountId: number): AfcMovementRow[] {
  return db
    .prepare(
      `SELECT id, occurred_on, ${minorAmountSql("amount_minor", "currency")} AS amount, currency, units_delta, flow_kind,
              (SELECT MIN(p.period_month) FROM pension_contribution_periods p WHERE p.movement_id = movements.id) AS period_ym, account_id, from_account_id, to_account_id
       FROM movements
       WHERE account_id = ? OR from_account_id = ? OR to_account_id = ?
       ORDER BY date(occurred_on), id`
    )
    .all(accountId, accountId, accountId) as AfcMovementRow[];
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function requirePx(seriesKey: string, dayYmd: string): number {
  const px = fundUnitClpOnOrBefore(seriesKey, dayYmd);
  if (px == null) throw new Error(`afc: no ${seriesKey} valor cuota on or before ${dayYmd} — run backfill:afc-cic`);
  return px;
}

export type AfcCertPlanItem = {
  contribution: AfcContribution;
  px: number;
  units: number;
  status: "insert" | "unchanged" | "update_units" | "mismatch";
  existing_id: number | null;
  detail?: string;
};

export type AfcCertPlan = {
  account_id: number;
  series_key: string;
  items: AfcCertPlanItem[];
};

export function planAfcCertImport(accountId: number, cert: AfcCotizacionesCertificate): AfcCertPlan {
  const seriesKey = requireAfcSeriesKey(accountId);
  const existing = listAccountMovements(accountId);
  const singleLeg = existing.filter((m) => m.account_id === accountId);
  const items: AfcCertPlanItem[] = [];
  const contributions = groupAfcContributions(cert.legs);
  const paidOn = new Set(contributions.map((c) => `${c.period_ym}|${c.pay_ymd}`));
  for (const c of contributions) {
    const px = requirePx(seriesKey, c.pay_ymd);
    const units = round4(c.amount_clp / px);
    // Its row pays its month on its day; one of the month on a day the certificate pays nothing for was moved since.
    const ofMonth = singleLeg.filter((m) => m.period_ym === c.period_ym);
    const onDay = ofMonth.filter((m) => m.occurred_on === c.pay_ymd);
    const match = onDay.length > 0 ? onDay : ofMonth.filter((m) => !paidOn.has(`${c.period_ym}|${m.occurred_on}`));
    if (match.length > 1) throw new Error(`afc: ${match.length} movements pay ${c.period_ym} on ${c.pay_ymd}`);
    const m = match[0];
    if (!m) {
      items.push({ contribution: c, px, units, status: "insert", existing_id: null });
    } else if (Math.round(m.amount) !== c.amount_clp || m.currency !== "clp" || m.occurred_on !== c.pay_ymd) { // convention-ok: the AFC certificate states pesos only
      items.push({
        contribution: c,
        px,
        units,
        status: "mismatch",
        existing_id: m.id,
        detail: `stored ${m.amount} ${m.currency} on ${m.occurred_on}`,
      });
    } else if (m.units_delta == null || Math.abs(m.units_delta - units) > 0.00005) {
      items.push({ contribution: c, px, units, status: "update_units", existing_id: m.id, detail: `stored units ${m.units_delta ?? "—"}` });
    } else {
      items.push({ contribution: c, px, units, status: "unchanged", existing_id: m.id });
    }
  }
  return { account_id: accountId, series_key: seriesKey, items };
}

function requireAfcSeriesKey(accountId: number): string {
  const row = db.prepare(`SELECT fund_series_key FROM accounts WHERE id = ?`).get(accountId) as
    | { fund_series_key: string | null }
    | undefined;
  if (!row) throw new Error(`afc: unknown account ${accountId}`);
  if (row.fund_series_key !== AFC_CIC_SERIES_KEY) {
    throw new Error(`afc: account ${accountId} has fund_series_key=${row.fund_series_key ?? "NULL"}, expected ${AFC_CIC_SERIES_KEY}`);
  }
  return AFC_CIC_SERIES_KEY;
}

export type AfcCertApplyResult = { inserted: number; units_updated: number; mismatches: number };

/**
 * Write the plan: insert / update-units the certificate contributions. Mismatches are never
 * written. One transaction.
 */
export function applyAfcCertImport(plan: AfcCertPlan, booked: BookedStretches = bookedStatementStretches(plan.account_id)): AfcCertApplyResult {
  const out: AfcCertApplyResult = { inserted: 0, units_updated: 0, mismatches: 0 };
  db.transaction(() => {
    for (const it of plan.items) {
      if (it.status === "insert") {
        const movementId = insertMovement({
          accountId: plan.account_id,
          amount: it.contribution.amount_clp,
          currency: HOME_CURRENCY,
          occurredOn: it.contribution.pay_ymd,
          note: afcContributionNote(it.contribution),
          unitsDelta: it.units,
          evidence: APP_EVIDENCE,
        });
        recordContributionPeriods(movementId, [it.contribution.period_ym]);
        movementArrivesAs(movementId, bookedArrivalOn(booked, it.contribution.pay_ymd));
        out.inserted += 1;
      } else if (it.status === "update_units") {
        setMovementUnits(it.existing_id!, it.units);
        out.units_updated += 1;
      } else if (it.status === "mismatch") {
        out.mismatches += 1;
      }
    }
  })();
  return out;
}

// ---------------------------------------------------------------------------------------------
// Withdrawals (retiros) — units from the pay-date valor cuota, or the closing −Σ
// ---------------------------------------------------------------------------------------------

export type AfcWithdrawalPlanItem = {
  movement: AfcMovementRow;
  px: number;
  /** Magnitude to store (transfer legs store the magnitude; single-leg rows store it negative). */
  units_abs: number;
  closes_position: boolean;
  status: "set" | "unchanged";
};

/** How far the price of a payment's day may have moved from the one the fund paid it at. */
const EMPTYING_PAYMENT_PRICE_LAG = 0.005;

function storedValuationOnOrAfter(accountId: number, dayYmd: string): { as_of_date: string; value: number } | null {
  return (
    (db
      .prepare(`SELECT as_of_date, value FROM valuations WHERE account_id = ? AND as_of_date >= ? ORDER BY as_of_date LIMIT 1`)
      .get(accountId, dayYmd) as { as_of_date: string; value: number } | undefined) ?? null
  );
}

/**
 * Units for every outflow (single-leg negative row without a P/L flow kind, or a transfer leaving
 * the account), walking the ledger in date order: a withdrawal after which the account's own
 * stored valuation reads 0, or one a hair over what is held, closes the position and takes exactly
 * the cuotas held; any other one is priced at the valor cuota of its date. Mutates nothing; `applyAfcWithdrawalUnits` writes.
 */
export function planAfcWithdrawalUnits(accountId: number): AfcWithdrawalPlanItem[] {
  const seriesKey = requireAfcSeriesKey(accountId);
  const rows = listAccountMovements(accountId);
  // A statement's own rows carry their units already (`applyStatements`).
  const fromStatements = new Set(statementMovements(accountId).map((m) => m.id));
  const items: AfcWithdrawalPlanItem[] = [];
  let running = 0;
  for (const m of rows) {
    const isTransfer = m.account_id == null;
    const outflow = isTransfer ? m.from_account_id === accountId : m.amount < 0;
    const plFlow = m.flow_kind === "cash_fee" || m.flow_kind === "savings_earnings";
    if (!outflow || plFlow || fromStatements.has(m.id)) {
      const u = m.units_delta ?? 0;
      running = round4(running + (isTransfer ? (m.to_account_id === accountId ? Math.abs(u) : -Math.abs(u)) : u));
      continue;
    }
    if (m.currency !== "clp") throw new Error(`afc: withdrawal ${m.id} is ${m.currency}`); // convention-ok: the AFC certificate states pesos only
    const px = requirePx(seriesKey, m.occurred_on);
    // Closing = the account's own next stored valuation reads 0 and nothing else moves the
    // ledger before it (a later row would mean this withdrawal did not empty the account).
    const nextStored = storedValuationOnOrAfter(accountId, m.occurred_on);
    const emptied =
      nextStored?.value === 0 &&
      !rows.some((r) => r.id !== m.id && r.occurred_on > m.occurred_on && r.occurred_on <= nextStored.as_of_date);
    const atPrice = round4(Math.abs(m.amount) / px);
    // The fund priced the payment days before the bank listed it, so one that took everything can read a
    // little over what is held. Further over is a missing contribution, and stays visible.
    const closes = emptied || (atPrice > running && atPrice <= running * (1 + EMPTYING_PAYMENT_PRICE_LAG));
    const unitsAbs = closes ? round4(running) : atPrice;
    const current = m.units_delta == null ? null : Math.abs(m.units_delta);
    const status: AfcWithdrawalPlanItem["status"] =
      current != null && Math.abs(current - unitsAbs) <= 0.00005 ? "unchanged" : "set";
    items.push({ movement: m, px, units_abs: unitsAbs, closes_position: closes, status });
    running = round4(running - unitsAbs);
  }
  return items;
}

export function applyAfcWithdrawalUnits(items: readonly AfcWithdrawalPlanItem[]): number {
  let n = 0;
  db.transaction(() => {
    for (const it of items) {
      if (it.status !== "set") continue;
      const isTransfer = it.movement.account_id == null;
      setMovementUnits(it.movement.id, isTransfer ? it.units_abs : -it.units_abs);
      n += 1;
    }
  })();
  return n;
}

// ---------------------------------------------------------------------------------------------
// Estado cuatrimestral (cartola) — commission true-ups at the printed saldos
// ---------------------------------------------------------------------------------------------

/**
 * One true-up per printed saldo DAY: a period's saldo final is the next period's saldo inicial,
 * the same figure, so both cartolas describe one row (2026-10-17 — the mailed cartolas arriving
 * three a year had been giving a boundary two rows, «inicial» from one and «final» from the
 * other).
 */
export type AfcTrueUp = {
  day_ymd: string;
  saldo_clp: number;
  px: number;
  target_units: number;
  /** Ledger cuotas through the day, excluding this day's own true-up row. */
  ledger_units: number;
  /** Units the true-up row carries (negative = commission). */
  units: number;
  amount_clp: number;
  flow_kind: "cash_fee" | "savings_earnings" | null;
  existing_id: number | null;
  status: "insert" | "update" | "unchanged" | "none" | "delete";
};

function trueUpRowFor(accountId: number, dayYmd: string): StatementMovement | null {
  const rows = statementMovements(accountId).filter((m) => m.part === "true_up" && m.day === dayYmd);
  if (rows.length > 1) throw new Error(`afc: ${rows.length} true-up rows carry the saldo of ${dayYmd}`);
  return rows[0] ?? null;
}

/** The true-up that lands the ledger on a printed saldo. Days are planned and applied oldest first: a later one counts the earlier rows. */
export function planAfcTrueUp(accountId: number, day: string, saldo: number): AfcTrueUp {
  const px = requirePx(requireAfcSeriesKey(accountId), day);
  const target = round4(saldo / px);
  const existing = trueUpRowFor(accountId, day);
  const ledger = round4(afpCuotasCumulativeThroughDate(accountId, day) - (existing?.units ?? 0));
  const units = round4(target - ledger);
  const amount = Math.round(units * px);
  let status: AfcTrueUp["status"];
  if (Math.abs(amount) < 1) status = existing ? "delete" : "none";
  else if (!existing) status = "insert";
  else if (Math.abs((existing.units ?? 0) - units) > 0.00005 || Math.round(existing.amount) !== amount) status = "update";
  else status = "unchanged";
  return {
    day_ymd: day,
    saldo_clp: saldo,
    px,
    target_units: target,
    ledger_units: ledger,
    units,
    amount_clp: amount,
    flow_kind: amount === 0 ? null : amount < 0 ? "cash_fee" : "savings_earnings",
    existing_id: existing?.id ?? null,
    status,
  };
}

/** `arrival`: what the money of a true-up written new had already arrived as. */
export function applyAfcTrueUp(accountId: number, t: AfcTrueUp, arrival: FlowArrival | null = null): void {
  const note = `AFC ajuste cartola — saldo ${t.day_ymd} · saldo $${t.saldo_clp} ÷ ${t.px} = ${t.target_units} cuotas vs ledger ${t.ledger_units}`;
  if (t.status === "insert") {
    const id = insertMovement({ accountId, amount: t.amount_clp, currency: HOME_CURRENCY, occurredOn: t.day_ymd, note, unitsDelta: t.units, flowKind: t.flow_kind, evidence: GENERATED_EVIDENCE });
    recordStatementMovement(id, "true_up");
    movementArrivesAs(id, arrival);
  } else if (t.status === "update") {
    restateMovementUnits(t.existing_id!, { amount: t.amount_clp, unitsDelta: t.units, flowKind: t.flow_kind, note });
  } else if (t.status === "delete") {
    deleteMovements([t.existing_id!]);
  }
}

// ---------------------------------------------------------------------------------------------
// The statements on a unit ledger
// ---------------------------------------------------------------------------------------------

/** The certificate's contributions on file: the months only it speaks for run from its first payment to its last. */
type CertificateSpan = { rows: { day: string; amount: number }[]; first_day: string; first_month: string; last_month: string } | null;

function certificateSpan(accountId: number): CertificateSpan {
  const rows = listAccountMovements(accountId)
    .filter((m) => m.account_id === accountId && m.period_ym != null)
    .map((m) => ({ day: m.occurred_on, amount: Math.round(m.amount) }));
  if (rows.length === 0) return null;
  return { rows, first_day: rows[0]!.day, first_month: monthKeyFromYmd(rows[0]!.day), last_month: monthKeyFromYmd(rows.at(-1)!.day) };
}

const outsideSpan = (span: CertificateSpan, month: string): boolean => span === null || month < span.first_month || month > span.last_month;

/**
 * Whether the ledger holds a statement's contributions, in pesos: the certificate's rows paid in its
 * period, plus its own months the certificate does not reach. Null when they agree. The 2019 layout
 * prints no exact figure to check.
 */
export function statementContributionsMissing(accountId: number, f: UnemploymentFundStatementFact): string | null {
  if (f.contributions_derived) return null;
  const span = certificateSpan(accountId);
  const certified = (span?.rows ?? []).filter((r) => r.day > f.opened_on && r.day <= f.closed_on).reduce((a, r) => a + r.amount, 0);
  const own = [...f.months].filter(([m]) => outsideSpan(span, m)).reduce((a, [, amount]) => a + amount, 0);
  return certified + own === f.contributions
    ? null
    : `the ledger holds ${fmt(certified + own)} of the ${fmt(f.contributions)} pesos of contributions it prints for ${f.opened_on}..${f.closed_on}`;
}

/** The contributions on file, each with its arrival: the certificate's, on their payment days, and the ones only a statement states. */
function contributionArrivals(accountId: number): BookedStretches["rows"] {
  const certified = listAccountMovements(accountId).filter((m) => m.account_id === accountId && m.period_ym != null).map((m) => ({ id: m.id, day: m.occurred_on }));
  const stated = statementMovements(accountId).filter((m) => m.part === "contributions" || m.part === "brought_forward");
  return [...certified, ...stated].map((m) => ({ on: m.day, arrival: movementArrival(m.id) }));
}

/**
 * What the true-up of `i` arrives as when the ledger already held its months as history: the oldest of the contributions
 * paid in it, and in a stretch with none the next ones after it. The commission or gain states nothing the ledger had
 * not reached. Null (new) for the newest statement of months followed as they were paid (a contribution of its stretch,
 * or in a stretch with none the last one before it, was on file by its closing), and where no contribution was paid in
 * it or after.
 */
function historyArrival(contributions: BookedStretches["rows"], i: { from: string | null; to: string }, newest: boolean): FlowArrival | null {
  const through = contributions.filter((c) => c.on <= i.to);
  const paidIn = through.filter((c) => i.from == null || c.on > i.from);
  const last = through.map((c) => c.on).sort().at(-1);
  const followed = paidIn.length > 0 ? paidIn : through.filter((c) => c.on === last);
  if (newest && followed.some((c) => c.arrival.kind === "stamped" && c.arrival.stamp.on <= i.to)) return null;
  if (paidIn.length > 0) return oldestArrival(paidIn.map((c) => c.arrival));
  const after = contributions.filter((c) => c.on > i.to);
  const next = after.map((c) => c.on).sort()[0];
  return oldestArrival(after.filter((c) => c.on === next).map((c) => c.arrival));
}

/**
 * The statements on a unit ledger, given that their contributions agree with it:
 * - the months of contributions the certificate does not reach, and what no other row states of a
 *   withdrawal, are the statement's, in units of the closing day;
 * - each printed balance is met by one true-up, the commission or the gain. Where nothing explains
 *   the change before it (the balance held before the first document, a missing statement) units the
 *   ledger lacks are money brought forward: a true-up would show them as gain.
 *
 * `known`: what was on file before the import wrote: the statements' rows, and the provisional commissions its
 * true-ups take the place of.
 */
export function applyStatements(
  accountId: number,
  facts: readonly UnemploymentFundStatementFact[],
  log: (line: string) => void,
  known: { booked: BookedStretches; provisional: BookedStretches["rows"] } = { booked: bookedStatementStretches(accountId), provisional: [] }
): number {
  const seriesKey = requireAfcSeriesKey(accountId);
  const span = certificateSpan(accountId);
  const intervals = planStatementIntervals(facts, "opening", outflowsOnFile(accountId));
  const wanted: WantedStatementMovement[] = [];
  const unexplained = new Set<string>();
  for (const i of intervals) {
    const px = requirePx(seriesKey, i.to);
    const row = (part: WantedStatementMovement["part"], amount: number) => wanted.push({ part, from: i.from, day: i.to, amount, units: round4(amount / px) });
    const beyondSpan = i.from != null && (span === null || monthKeyFromYmd(i.to) < span.first_month || monthKeyFromYmd(i.from) >= span.last_month);
    const own = i.contributions.filter((c) => (c.month == null ? beyondSpan : outsideSpan(span, c.month)));
    row("contributions", contributionsOf({ contributions: own }));
    row("withdrawal", -withdrawalNotOnFile(i));
    const spanCovers = span !== null && span.first_day <= (i.from ?? i.to) && span.last_month >= monthKeyFromYmd(i.to);
    const undated = i.contributions.some((c) => c.month == null) && !beyondSpan;
    if (!spanCovers && (i.brought_forward !== 0 || undated)) unexplained.add(i.to);
  }
  const r = syncStatementMovements(accountId, ["contributions", "withdrawal"], wanted, undefined, known.booked);
  let written = r.inserted + r.updated + r.deleted;

  const days = statedBalances(facts);
  const stale = statementMovements(accountId).filter((m) => m.part === "brought_forward" && !unexplained.has(m.day));
  written += deleteMovements(stale.map((m) => m.id));
  for (const i of intervals) {
    const day = i.to;
    const brought = statementMovements(accountId).find((m) => m.part === "brought_forward" && m.day === day);
    let t = planAfcTrueUp(accountId, day, days.get(day)!);
    if (unexplained.has(day)) {
      const units = round4(t.units + (brought?.units ?? 0));
      const amount = Math.round(units * t.px);
      const b = syncStatementMovements(accountId, ["brought_forward"], amount > 0 ? [{ part: "brought_forward", from: i.from, day, amount, units }] : [], day, known.booked);
      written += b.inserted + b.updated + b.deleted;
      t = planAfcTrueUp(accountId, day, days.get(day)!);
    }
    let arrival: FlowArrival | null = null;
    if (t.status === "insert") {
      const history = historyArrival(contributionArrivals(accountId), i, !intervals.some((o) => o.to > day));
      // A gain is not the commission a provisional row had booked.
      const replaced = t.flow_kind === "cash_fee" ? known.provisional.filter((p) => p.on <= day && (i.from == null || p.on > i.from)) : [];
      arrival = oldestArrival([bookedArrivalOn(known.booked, day), history, ...replaced.map((p) => p.arrival)].filter((a) => a !== null));
    }
    applyAfcTrueUp(accountId, t, arrival);
    if (t.status !== "unchanged" && t.status !== "none") written += 1;
    log(
      `${t.status.padEnd(10)} saldo ${day}  target ${t.target_units.toFixed(4)} cuotas, ledger ${t.ledger_units.toFixed(4)} → true-up ${t.units.toFixed(4)} cuotas = ${fmt(t.amount_clp)} CLP (${t.flow_kind ?? "—"})`
    );
  }
  log(`→ statement rows and true-ups written: ${written}`);
  return written;
}

// ---------------------------------------------------------------------------------------------
// The ingest kind: both documents → the rebuild, with its report
// ---------------------------------------------------------------------------------------------

export function afcCertificateFromPayload(c: NonNullable<UnemploymentFundDocumentsPayload["certificate"]>): AfcCotizacionesCertificate {
  return {
    legs: c.legs.map((l) => ({
      period_ym: l.period_month,
      employer_rut: l.employer_rut,
      employer: l.employer,
      renta_imponible_clp: l.taxable_income,
      amount_clp: l.amount,
      pay_ymd: l.paid_on,
    })),
    total_clp: c.total,
  };
}

function fmt(n: number): string {
  return Math.round(n).toLocaleString("en-US"); // convention-ok: import report text
}

type Waiting = NonNullable<UnemploymentFundDocumentsApplyDetails["waiting"]>;

const statementTitle = (f: UnemploymentFundStatementFact): string =>
  `Statement ${f.opened_on} ${fmt(f.opening)} → ${f.closed_on} ${fmt(f.closing)}; contributions ${fmt(f.contributions)}${f.contributions_derived ? " (total less the solidarity share)" : ""}, withdrawals ${fmt(f.withdrawals)}`;

/** The one condition for mailed statements that cannot be used; it names no account, since there may be none yet. */
export const UNEMPLOYMENT_FUND_STATEMENTS_WAITING_KEY = "unemployment-fund-statements-waiting";

/**
 * Raised by a send that leaves statements out, each with why, and resolved by the first send that
 * leaves none. Inside the receiver's transaction, so a dry run raises and resolves nothing.
 */
export function settleUnemploymentFundStatementsWaiting(waiting: Waiting): void {
  if (waiting.length === 0) {
    resolveAppMessages(UNEMPLOYMENT_FUND_STATEMENTS_WAITING_KEY);
    return;
  }
  raiseConditionOnce(
    UNEMPLOYMENT_FUND_STATEMENTS_WAITING_KEY,
    "AFC statements could not be used",
    [
      `${waiting.length} AFC statement(s) are not in the account:`,
      ...[...waiting].sort((a, b) => a.period_to.localeCompare(b.period_to)).map((w) => `- the one to ${w.period_to}: ${w.reason}`),
      "The AFC's certificate of contributions settles it: sign in to the AFC (npm run setup, then the nightly run reads the certificate), or download a new one from the AFC's site and import it (npm run import:afc-cert -w nw-tracker-ingest -- --cert=<pdf> --apply).",
      "The statements stay staged and are sent again on every run; this ends by itself once they import.",
    ].join("\n"),
    { jobId: null }
  );
}

// ---------------------------------------------------------------------------------------------
// The unit value's history, for the account's first certificate
// ---------------------------------------------------------------------------------------------

/**
 * The unit value is synced only while an account holds the fund, and then from the current year
 * on: the first certificate brings the years before it. Asks the Superintendencia for the years
 * with no stored row, before the receiver's transaction; writes nothing.
 */
export async function fetchUnemploymentFundPrices(
  payload: UnemploymentFundDocumentsPayload,
  fetchYear: (year: number) => Promise<SpCesantiaRow[]> = fetchSpCesantiaYear
): Promise<SpCesantiaRow[]> {
  if (payload.certificate === null) return [];
  const accountId = findUnemploymentFundAccountId();
  // An account on units has its history and is kept by the sync: a send must not wait on (or fail with) the Superintendencia.
  if (accountId !== null && unemploymentFundHoldsUnits(accountId)) return [];
  const days = [
    ...payload.certificate.legs.map((l) => l.paid_on),
    ...payload.statements.map((s) => s.opening.date),
    ...(accountId === null ? [] : storedStatements(accountId).map((s) => s.opened_on)),
  ];
  const first = Number(days.reduce((a, b) => (a < b ? a : b)).slice(0, 4));
  const last = Number(chileCalendarTodayYmd().slice(0, 4));
  const stored = db.prepare(`SELECT 1 FROM fund_unit_daily WHERE series_key = ? AND day BETWEEN ? AND ? LIMIT 1`);
  const rows: SpCesantiaRow[] = [];
  for (let year = first; year <= last; year += 1) {
    if (stored.get(AFC_CIC_SERIES_KEY, `${year}-01-01`, `${year}-12-31`) === undefined) rows.push(...(await fetchYear(year)));
  }
  return rows;
}

// ---------------------------------------------------------------------------------------------

/**
 * The fund's payments a bank document just brought ({@link claimUnemploymentFundPayments}): each leaves the
 * account, which is then derived again, so that the ledger is the same whichever of the bank's line and the
 * statement that prints the withdrawal came first. For the importers of bank rows; returns how many it claimed.
 */
export function settleUnemploymentFundPayments(): number {
  return db.transaction(() => {
    const accountId = findUnemploymentFundAccountId();
    const { claimed, redated, waiting } = claimUnemploymentFundPayments(accountId);
    if (accountId !== null && claimed + redated > 0) {
      if (unemploymentFundHoldsUnits(accountId)) applyToUnitLedger(accountId, null, [], () => {});
      else applyStatedBalances(accountId, statementValuations(accountId));
    }
    settleUnemploymentFundPaymentConditions(accountId, waiting);
    return claimed;
  })();
}

/**
 * Applies a send, in one transaction. The statements are stored first and everything is derived from
 * all the stored ones. While no certificate has come the account is valued from them
 * (`applyStatedBalances`). The fund's payments among the bank's rows are claimed before that, in case the
 * account is new to them. With a certificate, or once the account holds units, it is the cuota ledger: (1) the
 * certificate's contributions (insert / update units / mismatch); (2) units on every withdrawal
 * (pay-date valor cuota, or the closing −Σ when the account's stored valuation reads 0 right after);
 * (3) the statements (`applyStatements`), after deleting the provisional commission dated through the
 * last one's closing (`unemploymentFundProvisionalFees.ts`); (4) closing withdrawals re-measured after
 * them; (5) checks on the resulting ledger. A dry run is the ingest receiver's (rolled back), so the
 * report shows the exact result and nothing is written.
 */
export function applyUnemploymentFundDocuments(payload: UnemploymentFundDocumentsPayload, prices: readonly SpCesantiaRow[] = []): UnemploymentFundDocumentsApplyDetails {
  return db.transaction(() => {
    const details = applyDocuments(payload, prices);
    settleUnemploymentFundStatementsWaiting(details.waiting ?? []);
    return details;
  })();
}

function applyDocuments(payload: UnemploymentFundDocumentsPayload, prices: readonly SpCesantiaRow[]): UnemploymentFundDocumentsApplyDetails {
  const report: string[] = [];
  const log = (line: string) => report.push(line);
  if (payload.certificate === null && payload.statements.length === 0) return { account_id: findUnemploymentFundAccountId(), report };
  const accountId = ensureUnemploymentFundAccount();
  const heldUnits = unemploymentFundHoldsUnits(accountId);
  const statedBefore = heldUnits ? new Map<string, number>() : statementValuations(accountId);

  const waiting: Waiting = [];
  const newestLast = [...payload.statements].sort((a, b) => a.closing.date.localeCompare(b.closing.date) || (a.issued_on ?? "").localeCompare(b.issued_on ?? ""));
  for (const s of newestLast) {
    try {
      const r = db.transaction(() => storeStatement(accountId, s))();
      if (r !== "unchanged") log(`${r === "stored" ? "new statement" : "superseded by a later statement"}: ${s.opening.date} → ${s.closing.date}`);
    } catch (err) {
      if (!(err instanceof UnemploymentFundStatementConflict)) throw err;
      waiting.push({ period_to: s.period_to, reason: err.message });
    }
  }

  let written: number;
  if (payload.certificate !== null && !heldUnits) {
    if (prices.length > 0) log(`${AFC_CIC_SERIES_KEY}: ${upsertAfcCicRows(prices, { dryRun: false, note: "sp:cesantia-csv|first certificate" }).inserted} unit values stored`);
    const deleted = deleteStatementValuations(accountId, statedBefore, new Map());
    db.prepare(`UPDATE accounts SET fund_series_key = ? WHERE id = ?`).run(AFC_CIC_SERIES_KEY, accountId);
    log(`Account ${accountId} now holds units of ${AFC_CIC_SERIES_KEY} (${deleted} stated balance(s) replaced)`);
  }
  const payments = claimUnemploymentFundPayments(accountId);
  if (payments.claimed > 0) log(`Payments of the fund listed by the bank: ${payments.claimed} now withdrawals from account ${accountId}`);
  if (payload.certificate === null && !heldUnits) {
    log(`No certificate of contributions yet: account ${accountId} is valued from its statements' balances`);
    const r = applyStatedBalances(accountId, statedBefore);
    for (const i of r.intervals) log(intervalLine(i));
    log(`→ balances written ${r.balances_set}; movements inserted ${r.rows.inserted}, updated ${r.rows.updated}, deleted ${r.rows.deleted}`);
    written = r.balances_set + r.rows.inserted + r.rows.updated + r.rows.deleted;
  } else {
    written = applyToUnitLedger(accountId, payload.certificate, waiting, log);
  }
  written += payments.claimed + payments.redated;
  settleUnemploymentFundPaymentConditions(accountId, payments.waiting);
  for (const w of waiting) log(`not used — the statement to ${w.period_to}: ${w.reason}`);
  return { account_id: accountId, report, rows_written: written, ...(waiting.length ? { waiting } : {}) };
}

const intervalLine = (i: StatementInterval): string =>
  `${i.from ?? "—"} → ${i.to}  balance ${fmt(i.balance)}  contributions ${fmt(contributionsOf(i))}  withdrawal ${fmt(i.withdrawal)}  brought forward ${fmt(i.brought_forward)}`;

function applyToUnitLedger(accountId: number, certificate: UnemploymentFundDocumentsPayload["certificate"], waiting: Waiting, log: (line: string) => void): number {
  const booked = bookedStatementStretches(accountId);
  let written = 0;
  if (certificate !== null) {
    const cert = afcCertificateFromPayload(certificate);
    log(`Certificado de cotizaciones: ${cert.legs.length} legs, total ${fmt(cert.total_clp)} CLP`);
    const plan = planAfcCertImport(accountId, cert);
    const counts = { insert: 0, unchanged: 0, update_units: 0, mismatch: 0 };
    log(`\n[1] Contributions — account ${accountId}, series ${plan.series_key}`);
    log("status         período  pago         pesos       px       cuotas  employer");
    for (const it of plan.items) {
      counts[it.status] += 1;
      const c = it.contribution;
      log(
        `${it.status.padEnd(14)} ${c.period_ym}  ${c.pay_ymd}  ${fmt(c.amount_clp).padStart(9)}  ${it.px.toFixed(2).padStart(8)}  ${it.units.toFixed(4).padStart(9)}  ${c.employer}${it.detail ? `  (${it.detail})` : ""}`
      );
    }
    log(`→ insert ${counts.insert}, unchanged ${counts.unchanged}, update units ${counts.update_units}, mismatch ${counts.mismatch}`);
    const r1 = applyAfcCertImport(plan, booked);
    log(`→ wrote: inserted ${r1.inserted}, units updated ${r1.units_updated}, mismatches skipped ${r1.mismatches}`);
    written += r1.inserted + r1.units_updated;
  }

  const withdrawals = (label: string, quiet: boolean): number => {
    const wplan = planAfcWithdrawalUnits(accountId);
    log(`\n${label} — ${wplan.length}`);
    for (const w of wplan) {
      if (quiet && w.status === "unchanged") continue;
      log(
        `${w.status.padEnd(10)} id ${w.movement.id}  ${w.movement.occurred_on}  ${fmt(Math.abs(w.movement.amount)).padStart(12)}  px ${w.px.toFixed(2)}  cuotas ${w.units_abs.toFixed(4)}${w.closes_position ? "  (closes the position)" : ""}`
      );
    }
    const n = applyAfcWithdrawalUnits(wplan);
    written += n;
    log(`→ units set on ${n} withdrawal(s)`);
    return n;
  };
  withdrawals("[2] Withdrawals", false);

  const usable: UnemploymentFundStatementFact[] = [];
  for (const f of storedStatements(accountId)) {
    const missing = statementContributionsMissing(accountId, f);
    if (missing === null) usable.push(f);
    // The certificate prints every contribution: a statement that disagrees with it is a fault to look at, never a difference to book.
    else if (certificate !== null) throw new Error(`afc: statement to ${f.closed_on}: ${missing}, beside a certificate that should print them all`);
    else waiting.push({ period_to: f.closed_on, reason: `${missing}; only the certificate of contributions prints the rest` });
  }
  if (usable.length > 0) {
    log(`\n[3] Statements — ${usable.length}`);
    for (const f of usable) log(statementTitle(f));
    const provisional = deleteProvisionalFeesThrough(accountId, usable.at(-1)!.closed_on);
    if (provisional.rows > 0) log(`→ provisional commission replaced by a statement: ${provisional.rows} row(s), ${provisional.cuotas.toFixed(4)} cuotas`);
    const known = { booked, provisional: provisional.arrivals };
    written += provisional.rows + applyStatements(accountId, usable, log, known);
    // A withdrawal that emptied the account takes the cuotas the true-ups left, which moves the next
    // balance's true-up, and that one the next such withdrawal: a round per withdrawal at most.
    let rounds = 0;
    while (withdrawals("[4] Withdrawals after the true-ups (changed rows only)", true) > 0) {
      rounds += 1;
      if (rounds > 20) throw new Error("afc: the withdrawals and the statements' true-ups do not settle");
      written += applyStatements(accountId, usable, log, known);
    }
  }

  log(`\n[5] Resulting ledger checks`);
  const stored = db
    .prepare(`SELECT as_of_date, value FROM valuations WHERE account_id = ? ORDER BY as_of_date`)
    .all(accountId) as { as_of_date: string; value: number }[];
  const diffs: number[] = [];
  for (const v of stored) {
    const px = fundUnitClpOnOrBefore(AFC_CIC_SERIES_KEY, v.as_of_date);
    if (px == null) continue;
    const derived = Math.round(afpCuotasCumulativeThroughDate(accountId, v.as_of_date) * px);
    if (v.value > 0) diffs.push((derived - v.value) / v.value);
  }
  if (diffs.length > 0) {
    const abs = diffs.map(Math.abs).sort((a, b) => a - b);
    log(
      `stored excel month-ends vs ledger × valor cuota: n=${diffs.length}, median |diff| ${(abs[Math.floor(abs.length / 2)]! * 100).toFixed(2)}%, max |diff| ${(abs[abs.length - 1]! * 100).toFixed(2)}%`
    );
  }
  const last = db
    .prepare(`SELECT occurred_on FROM movements WHERE account_id = ? OR from_account_id = ? OR to_account_id = ? ORDER BY date(occurred_on) DESC, id DESC LIMIT 1`)
    .get(accountId, accountId, accountId) as { occurred_on: string } | undefined;
  if (last) log(`cuotas after the last movement (${last.occurred_on}): ${afpCuotasCumulativeThroughDate(accountId, last.occurred_on).toFixed(4)}`);
  return written;
}
