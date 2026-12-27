/**
 * The pairs a bank line proves by naming the other account (`mirrorCounterparts.ts`): an outflow and an
 * inflow of one amount, inside the pairing window (`MIRROR_PAIR_MAX_DAY_GAP`), where the line of a checking
 * account names the account of the other side, each side proves it is a transfer's, and nothing else in the
 * ledger could be either side. A bank line proves it by its print (`bankPrintsTransfer`: a mail may sit on a
 * cash withdrawal of its amount), a row no bank lists by the units it moves: into the account when the money
 * arrives, out of it when it leaves — or, on a savings account or a broker's peso cash, by the kind it states
 * (`EligibleLegRow.stated_kind`). A row with none of these may be interest or an adjustment entered without its
 * kind, so it waits for a person. With a fund
 * or a broker the window may cross a month end; between two of the owner's bank accounts such a pair is a person's
 * to make: the transfer takes the departure's day, which moves the arrival's month. Neither a
 * row that names someone else nor, beside one that names the account, a row that says nothing is a competitor. A mail that
 * may sit on the wrong line of two names nobody (`NoticeCounterpart.certain`), so both of its lines then say nothing.
 *
 * Everything is judged again each time, the transfers this rule made included, as the two rows they were:
 * a second row that fits, listed later, withdraws the pair. So the result is the same whichever document
 * or mail came first. Several equal rows against as many are pairs when nothing tells them apart
 * (`interchangeableRows.ts`).
 *
 * Two accounts of one bank are never paired here: the bank prints those (`ownTraspasoEvidence.ts`).
 */
import { bankDocumentsSettleDay } from "./bankDataCoverage.js";
import { bankRowText } from "./bankRowFacts.js";
import { db } from "./db.js";
import { inStatementOrder, namedByRefusal, nothingFiled, recordsLost, statedAlike } from "./interchangeableRows.js";
import { mirrorLegFlowsConflict } from "./flows/mirrorLegFlows.js";
import { movementFlowId } from "./flows/flowIdentity.js";
import { bankPostedOn } from "./movementBankPostings.js";
import {
  collectLinkedLegPairs,
  counterpartLeg,
  loadPairingContext,
  mirrorLegDirectionAllowed,
  pairingWindow,
  type EligibleLegRow,
  type LinkedLegPair,
  type PairingContext,
} from "./movementMirrorPairs.js";
import type { MirrorPairRef } from "./movementMirrorConvert.js";
import { mergedMirrorLegs } from "./mergedMirrorLegs.js";
import { CARTOLA_CHECKING_KIND_SLUGS } from "./accountRoles.js";
import { bankPrintsTransfer } from "./checkingDescriptionPredicates.js";
import { bankPrintedText } from "./mirrorCounterparts.js";

type Leg = EligibleLegRow;

export type NamedCounterpartVerdict = {
  pairs: MirrorPairRef[];
  /** The transfers this rule made that it would not make now, with the day each row was judged by. */
  withdrawn: { transfer: number; out_day: string; in_day: string }[];
};

/** The deposit links between the two rows of a pair the matcher made are its guess; any other link or filing is an answer about the row. */
function filedApart(out: Leg, inn: Leg): boolean {
  const [outFlow, inFlow] = [movementFlowId(out.id), movementFlowId(inn.id)];
  const has = (sql: string, ...p: number[]) => db.prepare(sql).get(...p) != null;
  return [outFlow, inFlow].some(
    (f) =>
      has(`SELECT 1 FROM flow_parts WHERE flow_id = ?`, f) ||
      // The conversion drops the mark and an undo could not give it back.
      has(`SELECT 1 FROM flow_income_overrides WHERE flow_id = ?`, f) ||
      has(`SELECT 1 FROM card_refund_links WHERE flow_id = ? OR purchase_flow_id = ?`, f, f) ||
      has(
        `SELECT 1 FROM flow_links WHERE (flow_id = ? OR counterpart_flow_id = ?)
           AND NOT (kind = 'funded_deposit' AND flow_id = ? AND counterpart_flow_id = ?)`,
        f, f, outFlow, inFlow
      )
  );
}

export function judgeNamedCounterpartPairs(): NamedCounterpartVerdict {
  const ctx = loadPairingContext();
  const reader = ctx.counterparts();
  const made = mergedMirrorLegs(ctx.kindSlugFor, "named_counterpart");
  const linked = collectLinkedLegPairs();
  const { outs, ins } = pool(ctx, linked, made);

  const insByAmount = new Map<string, Leg[]>();
  for (const i of ins) {
    const key = `${i.currency}|${i.amount}`;
    (insByAmount.get(key) ?? insByAmount.set(key, []).get(key)!).push(i);
  }
  const named = (out: Leg, inn: Leg) => reader.verdict(counterpartLeg(out, "out"), counterpartLeg(inn, "in")) === "names";
  const fits = outs.flatMap((out) =>
    (insByAmount.get(`${out.currency}|${Math.abs(out.amount)}`) ?? []).filter((i) => pairingWindow(ctx, out, i) != null).map((inn) => ({ out, inn, named: named(out, inn) }))
  );
  const namedRows = new Set(fits.filter((f) => f.named).flatMap((f) => [f.out, f.inn]));
  const insOf = new Map<Leg, Leg[]>();
  const outsOf = new Map<Leg, Leg[]>();
  for (const f of fits) {
    if (!f.named && (namedRows.has(f.out) || namedRows.has(f.inn))) continue;
    (insOf.get(f.out) ?? insOf.set(f.out, []).get(f.out)!).push(f.inn);
    (outsOf.get(f.inn) ?? outsOf.set(f.inn, []).get(f.inn)!).push(f.out);
  }

  const isChecking = (l: Leg) => CARTOLA_CHECKING_KIND_SLUGS.has(ctx.kindSlugFor(l.account_id) ?? "");
  const printed = (l: Leg) => (l.transfer != null ? l.transfer.printed : bankPrintedText(l.id));
  /** Whether a bank document lists the checking rows and no equal row of their day can still come. */
  const settled = (l: Leg) => !isChecking(l) || l.transfer != null || (printed(l) != null && bankDocumentsSettleDay(l.account_id, bankPostedOn(l.id, l.account_id)));
  const isTransfer = (l: Leg, side: "out" | "in") => {
    const text = printed(l);
    if (text != null) return bankPrintsTransfer(text);
    if (l.stated_kind != null) return l.stated_kind === (side === "in" ? "deposit" : "withdrawal");
    return l.units_delta != null && (side === "in" ? l.units_delta > 0 : l.units_delta < 0);
  };
  const proved = (out: Leg, inn: Leg) =>
    isTransfer(out, "out") &&
    isTransfer(inn, "in") &&
    (isChecking(out) || isChecking(inn)) &&
    !reader.sameBank(out.account_id, inn.account_id) &&
    (out.occurred_on.slice(0, 7) === inn.occurred_on.slice(0, 7) || reader.atInstitution(out.account_id) || reader.atInstitution(inn.account_id)) &&
    named(out, inn);
  const free = (l: Leg) => l.transfer != null || (settled(l) && recordsLost(l.id).length === 0 && !namedByRefusal(l.id));
  /** Rows no one can tell apart. What a person filed on a transfer already made does not take it apart. */
  const equal = (rows: readonly Leg[], side: "out" | "in") =>
    statedAlike(rows, (l) => {
      const text = printed(l);
      if (text == null) return null;
      const documentNo = l.transfer != null ? l.transfer.document_no : bankRowText(l.id).document_no;
      return JSON.stringify([text, documentNo, bankPostedOn(l.transfer?.movement_id ?? l.id, l.account_id), reader.statedBy(counterpartLeg(l, side))]);
    }) && rows.every((l) => l.transfer != null || nothingFiled(l.id));

  const accepts = (group: { outs: Leg[]; ins: Leg[] }): boolean => {
    if (group.outs.length !== group.ins.length) return false;
    if (!group.outs.every((o) => insOf.get(o)?.length === group.ins.length && group.ins.every((i) => proved(o, i)))) return false;
    if (![...group.outs, ...group.ins].every(free)) return false;
    if (group.outs.length > 1) return equal(group.outs, "out") && equal(group.ins, "in");
    const [out, inn] = [group.outs[0], group.ins[0]];
    if (out == null || inn == null) return false;
    if (out.transfer != null || inn.transfer != null) return out.transfer?.movement_id === inn.transfer?.movement_id;
    return !filedApart(out, inn) && mirrorLegFlowsConflict([movementFlowId(out.id), movementFlowId(inn.id)]) == null;
  };

  const pairs: MirrorPairRef[] = [];
  const kept = new Set<number>();
  const seen = new Set<Leg>();
  for (const start of insOf.keys()) {
    if (seen.has(start)) continue;
    const group = groupOf(start, insOf, outsOf);
    for (const o of group.outs) seen.add(o);
    if (!accepts(group)) continue;
    for (const o of group.outs) if (o.transfer != null) kept.add(o.transfer.movement_id);
    const freeIns = inStatementOrder(group.ins.filter((i) => i.transfer == null));
    for (const [n, out] of inStatementOrder(group.outs.filter((o) => o.transfer == null)).entries()) {
      const inn = freeIns[n];
      if (inn == null) throw new Error(`rows equal to movement ${out.id}: ${freeIns.length} arrivals for more departures`);
      pairs.push({ out_movement_id: out.id, in_movement_id: inn.id });
    }
  }
  return { pairs, withdrawn: made.filter((m) => !kept.has(m.transfer)).map((m) => ({ transfer: m.transfer, out_day: m.out.occurred_on, in_day: m.in.occurred_on })) };
}

/** Every row that could be a side: the panel's, the deposits the matcher linked, and the ones this rule already paired. A debit a person linked is none (`ctx.outs`). */
function pool(ctx: PairingContext, linked: readonly LinkedLegPair[], made: readonly { out: Leg; in: Leg }[]): { outs: Leg[]; ins: Leg[] } {
  const guessed = linked.filter((l) => l.link_source === "auto").map((l) => l.in).filter((i) => mirrorLegDirectionAllowed(ctx.kindSlugFor(i.account_id), i.note, "in"));
  return {
    outs: [...ctx.outs, ...made.map((m) => m.out)],
    ins: [...ctx.ins, ...guessed, ...made.map((m) => m.in)],
  };
}

/** The rows joined to `start` by possible pairs, directly or through another row. */
function groupOf(start: Leg, insOf: ReadonlyMap<Leg, Leg[]>, outsOf: ReadonlyMap<Leg, Leg[]>): { outs: Leg[]; ins: Leg[] } {
  const outs = new Set([start]);
  const ins = new Set<Leg>();
  for (const out of outs) {
    for (const i of insOf.get(out) ?? []) {
      if (ins.has(i)) continue;
      ins.add(i);
      for (const o of outsOf.get(i) ?? []) outs.add(o);
    }
  }
  return { outs: [...outs], ins: [...ins] };
}
