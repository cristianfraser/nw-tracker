/**
 * The synthetic reproduction (docs/condition-triage-plan.md §2.4): the real slice's shape planted in
 * a copy of the synthetic person (the database `db.ts` opened is that copy, `repro-<n>.db`), with
 * invented values — new accounts and ticker, days moved by whole weeks (weekdays and gaps kept),
 * shares and amounts drawn with the real ones' decimals and never equal to them — so the check says
 * the same thing for the same reason. `verifyReproduction` cuts the planted slice and compares the
 * verdict signatures; only a match is sent to the model.
 *
 * `broker-holding:` is planted here (`families/brokerHolding.ts` names it); the bank families plant
 * with the helpers here in their own modules (`families/bankBalance.ts`).
 */
import type { CashCheckedBroker } from "nw-tracker-contracts";
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { brokerCashAccountIdIn } from "../../brokerAdapter.js";
import { brokerHoldingConditionKey, stockUnitsAtBroker } from "../../brokerHoldings.js";
import { db } from "../../db.js";
import { assignDefaultAccountColor } from "../../defaultColors.js";
import { stream, type Rng } from "../../demoData/rng.js";
import { equityBrokerHoldings } from "../../equityBrokerHoldings.js";
import { insertMovement } from "../../movementWrites.js";
import { recordBrokerListCompare, type BrokerListProblem } from "../brokerListCompares.js";
import { explainSlice, sharesByTheRead, type Explanation } from "./explain.js";
import { signatureDifferences, verdictSignature, type VerdictSignature } from "./signature.js";
import { sliceOpening } from "./sliceShape.js";
import type { ConditionSlice, HoldingSlice, SliceAccountRole } from "./slice.js";
import { APP_EVIDENCE } from "../../flows/movementEvidence.js";

/** What a synthesis planted: the synthetic condition's key and the accounts it made. */
export type Synthesis = { key: string; seed: number; shift_days: number; accounts: number[] };

/** The text every planted row carries (an account's name, a movement's note). */
export const SYNTH = "triage synthetic";

/** Digits after the point of a figure as stored (a share count's decimals). */
export function decimalsOf(x: number): number {
  const text = String(Math.abs(x));
  if (text.includes("e")) return 9;
  const dot = text.indexOf(".");
  return dot < 0 ? 0 : text.length - dot - 1;
}

/** A figure like `x`: same sign and decimals, within ±50 %, never `x` itself nor one of `avoid`. */
export function drawLike(rng: Rng, x: number, avoid: ReadonlySet<number>): number {
  return drawInCoin(rng, x, avoid, Math.max(decimalsOf(x), 1));
}

/** Every figure of the real slice: a planted value must be none of them (`leakCheck.ts` asserts it). */
export function sliceNumbers(slice: ConditionSlice): Set<number> {
  const out = new Set<number>();
  const add = (n: number | null) => {
    if (n != null && n !== 0) {
      out.add(n);
      out.add(-n);
    }
  };
  add(slice.diff);
  add(sliceOpening(slice));
  for (const m of slice.movements) [m.effect, m.amount, m.counter_amount, m.units_delta, m.held_before].forEach(add);
  for (const r of slice.reads) [r.stated, r.app, r.diff].forEach(add);
  for (const p of slice.list_problems) {
    add(p.problem.booked_units);
    if (p.problem.listed) [p.problem.listed.amount, p.problem.listed.units, p.problem.listed.counter_amount].forEach(add);
  }
  return out;
}

/** A figure like `x` in a currency's coin (`digits` after the point): same sign, within ±50 %, never `x` nor one of `avoid`. */
export function drawInCoin(rng: Rng, x: number, avoid: ReadonlySet<number>, digits: number): number {
  if (x === 0) return 0;
  const scale = 10 ** digits;
  for (let i = 0; i < 50; i++) {
    const v = Math.sign(x) * (Math.round(Math.abs(x) * rng.range(0.5, 1.5) * scale) / scale);
    if (v !== 0 && v !== x && !avoid.has(v)) return v;
  }
  throw new Error(`synthesize: no figure like ${x} drawn in 50 tries`);
}

function groupId(slug: string): number {
  const g = db.prepare(`SELECT id FROM asset_groups WHERE slug = ?`).get(slug) as { id: number } | undefined;
  if (!g) throw new Error(`synthesize: no asset group ${slug} in the synthetic person`);
  return g.id;
}

export function plantAccount(slug: string, name: string, ticker: string | null): number {
  const id = Number(
    db
      .prepare(
        `INSERT INTO accounts (asset_group_id, name, exclude_from_group_totals, created_at, import_key, equity_ticker) VALUES (?, ?, 0, datetime('now'), ?, ?)`
      )
      .run(groupId(slug), `${SYNTH} ${name}`, `triage:synthetic|${name}`, ticker).lastInsertRowid
  );
  assignDefaultAccountColor(db, id);
  return id;
}

/** An invented ticker no account of the synthetic person holds, and not the real one. */
function inventTicker(rng: Rng, real: string): string {
  const letters = "ABCDEFGHJKLMNPQRSTUVWXY";
  for (let i = 0; i < 50; i++) {
    const t = `ZQ${rng.pick([...letters])}${rng.pick([...letters])}`;
    if (t !== real && db.prepare(`SELECT 1 FROM accounts WHERE equity_ticker = ?`).get(t) == null) return t;
  }
  throw new Error("synthesize: no free ticker in 50 tries");
}

/** `iso` moved by whole days, as an instant (the Chile day moves with it). */
export function shiftInstant(iso: string, days: number): string {
  return new Date(Date.parse(iso) + days * 86_400_000).toISOString();
}

const WALLET_SLUG = "cash_eqs__cash_savings__broker_usd__usd";
const STOCK_SLUG = "brokerage_acciones__spy";

function plantHolding(slice: HoldingSlice, explanation: Explanation, seed: number): Synthesis {
  const rng = stream(seed, `triage|${slice.key}`);
  const avoid = sliceNumbers(slice);
  const shift = -7 * rng.int(8, 40);
  const day = (ymd: string) => addDaysIso(ymd, shift);
  const planted: number[] = [];

  let wallet = brokerCashAccountIdInOrNull(slice.broker);
  if (wallet == null) {
    wallet = plantAccount(WALLET_SLUG, `${slice.broker} wallet`, null);
    planted.push(wallet);
    db.prepare(`INSERT INTO account_roles (account_id, role, param) VALUES (?, 'broker_cash', ?)`).run(wallet, `${slice.broker}|usd`); // convention-ok: a broker's shares are judged against its dollar cash
  }
  const ticker = inventTicker(rng, slice.symbol);
  const stock = plantAccount(STOCK_SLUG, `${ticker} stock`, ticker);
  planted.push(stock);
  // Another cash account a trade settled on (another broker's): one planted account stands for them all.
  let other: number | null = null;
  const accountFor = (role: SliceAccountRole | null): number | null => {
    if (role == null) return null;
    if (role === "broker_cash") return wallet;
    if (role === "stock") return stock;
    if (other == null) {
      other = plantAccount(WALLET_SLUG, "other cash", null);
      planted.push(other);
    }
    return other;
  };

  const note = `${SYNTH} movement`;
  if (slice.opening_units > 0) {
    insertMovement({
      fromAccountId: wallet,
      toAccountId: stock,
      amount: drawLike(rng, 1000, avoid),
      currency: "usd", // convention-ok: the synthetic broker wallet is a dollar account
      occurredOn: addDaysIso(day(slice.since), -1),
      unitsDelta: drawLike(rng, slice.opening_units, avoid),
      flowKind: "stock_buy",
      note,
      evidence: APP_EVIDENCE,
    });
  }
  const matching = new Set(explanation.matching_movements.map((m) => m.id));
  let matchingEffect: number | null = null;
  const plantedMovementIds: number[] = [];
  for (const m of slice.movements) {
    let effect: number;
    if (m.flow_kind === "stock_split") {
      const held = equityBrokerHoldings(stock, addDaysIso(day(m.occurred_on), -1), null).reduce((s, g) => s + g.units, 0);
      const ratio = m.held_before == null || m.held_before === 0 ? 2 : (m.held_before + m.effect) / m.held_before;
      effect = Math.round(held * (ratio - 1) * 1e6) / 1e6;
    } else if (matching.has(m.id)) {
      matchingEffect ??= drawLike(rng, m.effect, avoid);
      effect = matchingEffect;
    } else {
      effect = drawLike(rng, m.effect, avoid);
    }
    const storedUnits = m.units_delta == null ? null : Math.sign(m.units_delta) * Math.abs(effect);
    const amount = drawLike(rng, m.amount, avoid);
    const counter = m.counter_amount == null ? null : drawLike(rng, m.counter_amount, avoid);
    const from = accountFor(m.from_role);
    const to = accountFor(m.to_role);
    const single = accountFor(m.account_role);
    const occurredOn = day(m.occurred_on);
    const id =
      from != null && to != null
        ? insertMovement({
            fromAccountId: from,
            toAccountId: to,
            amount,
            currency: m.currency,
            ...(counter == null || m.counter_currency == null ? {} : { counterAmount: counter, counterCurrency: m.counter_currency }),
            occurredOn,
            unitsDelta: storedUnits,
            flowKind: m.flow_kind,
            note,
            evidence: APP_EVIDENCE,
          })
        : insertMovement({ accountId: single ?? stock, amount, currency: m.currency, occurredOn, unitsDelta: storedUnits, flowKind: m.flow_kind, note, evidence: APP_EVIDENCE });
    plantedMovementIds.push(id);
  }

  // The list, its problems in the real order; a missing listed movement sized by the class below.
  const byCompare = new Map<number, { read_at: string; problems: BrokerListProblem[] }>();
  let missingUnits: number | null = null;
  const missingIds = new Set(explanation.missing.map((p) => p.problem));
  for (const [i, p] of slice.list_problems.entries()) {
    const l = p.problem.listed;
    const listed =
      l == null
        ? null
        : {
            list_id: `synthetic-${seed}-${i + 1}`,
            occurred_on: day(l.occurred_on),
            occurred_at: shiftInstant(l.occurred_at, shift),
            kind: l.kind,
            ticker: l.ticker === slice.symbol ? ticker : l.ticker == null ? null : `ZX${i}`,
            amount: drawLike(rng, l.amount, avoid),
            currency: l.currency,
            units: l.units == null ? null : missingIds.has(p.problem) ? (missingUnits ??= drawLike(rng, l.units, avoid)) : drawLike(rng, l.units, avoid),
            counter_amount: l.counter_amount == null ? null : drawLike(rng, l.counter_amount, avoid),
            counter_currency: l.counter_currency,
            title: `${SYNTH} ${l.kind}`,
          };
    const movementIndex = p.problem.movement_id == null ? -1 : slice.movements.findIndex((m) => m.id === p.problem.movement_id);
    const problem: BrokerListProblem = {
      kind: p.problem.kind,
      movement_id: movementIndex < 0 ? null : (plantedMovementIds[movementIndex] ?? null),
      listed,
      why: `${SYNTH} ${p.problem.kind}`,
      booked_units: p.problem.booked_units == null ? null : drawLike(rng, p.problem.booked_units, avoid),
      gate: p.problem.gate,
    };
    const group = byCompare.get(p.compare_id) ?? { read_at: shiftInstant(p.read_at, shift), problems: [] };
    group.problems.push(problem);
    byCompare.set(p.compare_id, group);
  }
  for (const [, c] of [...byCompare].sort((a, b) => a[0] - b[0])) {
    recordBrokerListCompare({ broker: slice.broker, readAt: c.read_at, list: null, problems: c.problems, written: 0 });
  }

  // The reads: the app's figure from the planted ledger, the broker's from the class's difference.
  const newest = slice.reads.at(-1);
  const sameAsNewest = (d: number) => newest != null && Math.abs(d - newest.diff) <= slice.tolerance;
  const drawnDiff = new Map<number, number>();
  for (const r of slice.reads) {
    const readAt = shiftInstant(r.read_at, shift);
    const ymd = day(r.day);
    const app = stockUnitsAtBroker(stock, wallet, ymd);
    let diff: number;
    if (r.status === "ok" || r.diff === 0) diff = 0;
    else if (sameAsNewest(r.diff)) {
      switch (explanation.class) {
        case "listed_missing": {
          const listed = explanation.missing[0]?.problem.listed;
          const sign = listed?.kind === "sell" ? 1 : -1;
          diff = missingUnits == null || listed == null ? sign * Math.abs(drawLike(rng, r.diff, avoid)) : sign * Math.abs(missingUnits) * sharesByTheRead(slice, listed.occurred_on);
          break;
        }
        case "ledger_movement": {
          const day = explanation.matching_movements[0]?.occurred_on;
          diff = matchingEffect == null || day == null ? drawLike(rng, r.diff, avoid) : matchingEffect * sharesByTheRead(slice, day);
          break;
        }
        case "split":
          diff = slice.split_ratio == null ? drawLike(rng, r.diff, avoid) : Math.round(app * (1 - slice.split_ratio) * 1e6) / 1e6;
          break;
        default:
          diff = drawnDiff.get(r.diff) ?? drawLike(rng, r.diff, avoid);
      }
    } else diff = drawnDiff.get(r.diff) ?? drawLike(rng, r.diff, avoid);
    drawnDiff.set(r.diff, diff);
    db.prepare(
      `INSERT INTO broker_holding_reads (broker, source_ref, read_at, symbol, account_id, broker_shares, app_units, diff, status, streak, list_compared_at)
       VALUES (?, 'triage-synthetic', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      slice.broker,
      readAt,
      ticker,
      slice.holder == null ? null : stock,
      Math.round((app - diff) * 1e9) / 1e9,
      app,
      diff,
      r.status,
      r.streak,
      r.list_compared_at == null ? null : shiftInstant(r.list_compared_at, shift)
    );
  }
  return { key: brokerHoldingConditionKey(slice.broker, ticker), seed, shift_days: shift, accounts: planted };
}

function brokerCashAccountIdInOrNull(broker: string): number | null {
  const row = db.prepare(`SELECT account_id FROM account_roles WHERE role = 'broker_cash' AND param = ?`).get(`${broker}|usd`) as // convention-ok: a broker's shares are judged against its dollar cash
    | { account_id: number }
    | undefined;
  if (row == null) return null;
  if (row.account_id !== brokerCashAccountIdIn(broker as CashCheckedBroker, "usd")) throw new Error("synthesize: the broker's cash account is not the one its role names"); // convention-ok: a broker's shares are judged against its dollar cash
  return row.account_id;
}

/** Plants a holding slice's shape in the open (synthetic) database. */
export function synthesizeHolding(real: HoldingSlice, seed: number): Synthesis {
  return db.transaction(() => plantHolding(real, explainSlice(real), seed))();
}

export type Verification = {
  reproduced: boolean;
  real_signature: VerdictSignature;
  synthetic_signature: VerdictSignature | null;
  differs_in: string[];
  /** The planted slice (the bundle is built from it). */
  synthetic: ConditionSlice | null;
};

/** Cuts the planted slice with `cut` (the registry's `cutSlice`) and compares its verdict signature with the real one. */
export function verifyReproduction(real: ConditionSlice, synthesis: Synthesis, cut: (key: string, windowDays: number) => ConditionSlice): Verification {
  const realSignature = verdictSignature(real, explainSlice(real));
  let synthetic: ConditionSlice;
  try {
    synthetic = cut(synthesis.key, real.window_days);
  } catch (err) {
    return { reproduced: false, real_signature: realSignature, synthetic_signature: null, differs_in: [`threw: ${(err as Error).message}`.slice(0, 200)], synthetic: null };
  }
  const syntheticSignature = verdictSignature(synthetic, explainSlice(synthetic));
  const differs = signatureDifferences(realSignature, syntheticSignature);
  return { reproduced: differs.length === 0, real_signature: realSignature, synthetic_signature: syntheticSignature, differs_in: differs, synthetic };
}
