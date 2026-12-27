/**
 * A term deposit's opening and its payout against the checking line that is the other side.
 *
 * Which pairs a person may be offered (`termDepositFitReader`): the row and a line of the same pesos that the
 * bank prints as a deposit's, on about its day (`openingDaysAllowed`; a payout may be credited up to
 * `MIRROR_PAIR_MAX_DAY_GAP` days later), unless the line names another deposit. A deposit renewed the same day has
 * a payout and an opening of the same pesos and no money moved: neither row has a line, and none is offered.
 *
 * Which pair themselves ({@link judgeTermDepositPairs}): the line names one deposit on file
 * (`termDepositLines.ts`) and the row is that deposit's, the only one it could be: a row entered by hand states no
 * number, so none that the documents give two deposits for. Amount and day alone never do.
 * A line of fewer pesos than the row pairs too, when it is exactly what a renewal of that day added or took out and it
 * names the deposit that ended or the one that began ({@link differencePairs}): the rest of the row equals the other
 * row, and is a renewal. Not when either row has a line of its own for all its pesos.
 *
 * All is judged again each time, the transfers this rule made included, so the result is the same whichever of
 * the mail, the certificate and the cartola came first.
 */
import { TERM_DEPOSIT_KIND } from "./accountProfile.js";
import { bankDocumentsSettleDay } from "./bankDataCoverage.js";
import { movementFlowId } from "./flows/flowIdentity.js";
import { mirrorLegFlowsConflict } from "./flows/mirrorLegFlows.js";
import { holdsAnswer, recordsLost } from "./interchangeableRows.js";
import { mergedMirrorLegs, type MergedMirrorLegs } from "./mergedMirrorLegs.js";
import { bankPostedOn } from "./movementBankPostings.js";
import type { MirrorPairRef } from "./movementMirrorConvert.js";
import { differencePairs, loadPairingContext, pairingWindow, type EligibleLegRow, type PairingContext } from "./movementMirrorPairs.js";
import { differenceRows } from "./termDepositDifferences.js";
import { termDepositFitReader } from "./termDepositLines.js";

type Leg = EligibleLegRow;

export type TermDepositPairVerdict = {
  pairs: MirrorPairRef[];
  /** The transfers this rule made that it would not make now, with the day each row was judged by. */
  withdrawn: { transfer: number; out_day: string; in_day: string }[];
};

export function judgeTermDepositPairs(): TermDepositPairVerdict {
  const base = loadPairingContext();
  const isDeposit = (l: Leg) => base.kindSlugFor(l.account_id) === TERM_DEPOSIT_KIND;
  const { made, rest } = withRowsWhole(mergedMirrorLegs(base.kindSlugFor, "term_deposit"), [...base.outs, ...base.ins], isDeposit);
  const outs = [...rest.filter((l) => l.amount < 0), ...made.map((m) => m.out)];
  const ins = [...rest.filter((l) => l.amount > 0), ...made.map((m) => m.in)];
  if (![...outs, ...ins].some(isDeposit)) return { pairs: [], withdrawn: [] };
  const fits = termDepositFitReader([...outs, ...ins], base.kindSlugFor, base.checkingIds);
  const ctx: PairingContext = { ...base, outs, ins, termDeposits: () => fits };

  const proven: { out: Leg; in: Leg; difference: boolean; other?: Leg }[] = [];
  const times = new Map<Leg, number>();
  const count = (l: Leg) => times.set(l, (times.get(l) ?? 0) + 1);
  for (const out of outs) {
    for (const inn of ins) {
      if (inn.amount !== -out.amount || isDeposit(out) === isDeposit(inn)) continue;
      if (pairingWindow(ctx, out, inn) == null || fits.fit(out, inn) !== "proven") continue;
      proven.push({ out, in: inn, difference: false });
      for (const l of [out, inn]) count(l);
    }
  }
  for (const d of differencePairs(ctx, new Set(times.keys()))) {
    if (d.fit !== "proven" || d.other == null) continue;
    proven.push({ out: d.out, in: d.in, difference: true, other: d.other });
    for (const l of [d.out, d.in, d.other]) count(l);
  }
  /** A bank document lists every line of the day, and nothing a person filed on the row would be lost or answers for it. */
  const free = (l: Leg) =>
    (isDeposit(l) || bankDocumentsSettleDay(l.account_id, bankPostedOn(l.id, l.account_id))) && !holdsAnswer(l.id) && recordsLost(l.id).length === 0;

  const pairs: MirrorPairRef[] = [];
  const kept = new Set<number>();
  for (const { out, in: inn, difference, other } of proven) {
    if ([out, inn, ...(other == null ? [] : [other])].some((l) => times.get(l) !== 1)) continue;
    if (out.transfer != null || inn.transfer != null) {
      if (out.transfer != null && out.transfer.movement_id === inn.transfer?.movement_id) kept.add(out.transfer.movement_id);
      continue;
    }
    // The row of a difference stays, with all that is filed on it.
    const joined = difference ? [out, inn].filter((l) => !isDeposit(l)) : [out, inn];
    if (joined.every(free) && mirrorLegFlowsConflict(joined.map((l) => movementFlowId(l.id))) == null) {
      pairs.push({ out_movement_id: out.id, in_movement_id: inn.id });
    }
  }
  return { pairs, withdrawn: made.filter((m) => !kept.has(m.transfer)).map((m) => ({ transfer: m.transfer, out_day: m.out.occurred_on, in_day: m.in.occurred_on })) };
}

/** The rows a difference came off, whole again: the leg of its transfer is the row, and what is left of it is no other. */
function withRowsWhole(merged: MergedMirrorLegs[], legs: Leg[], isDeposit: (l: Leg) => boolean): { made: MergedMirrorLegs[]; rest: Leg[] } {
  const rowOf = differenceRows();
  const byId = new Map(legs.map((l) => [l.id, l]));
  const whole = new Set<number>();
  const made = merged.map((m): MergedMirrorLegs => {
    const row = byId.get(rowOf.get(m.transfer) ?? 0);
    if (row == null) return m;
    whole.add(row.id);
    const restored = (l: Leg): Leg => (isDeposit(l) && l.transfer != null ? { ...row, amount: row.amount + l.amount, transfer: { ...l.transfer, difference_of: row.id } } : l);
    return { ...m, out: restored(m.out), in: restored(m.in) };
  });
  return { made, rest: legs.filter((l) => !whole.has(l.id)) };
}

/**
 * What waits for its other side: the openings and payouts of the deposit account with no bank line, and the bank
 * lines printed as a deposit's with no row of it. `others`: the accounts the other side may be on.
 */
export function unpairedTermDeposits(): { movement_id: number; account_id: number; occurred_on: string; amount_clp: number; others: number[] }[] {
  const ctx = loadPairingContext();
  const legs = [...ctx.outs, ...ctx.ins];
  const deposits = ctx.termDeposits();
  const isDeposit = (l: Leg) => ctx.kindSlugFor(l.account_id) === TERM_DEPOSIT_KIND;
  const depositAccounts = [...new Set(legs.filter(isDeposit).map((l) => l.account_id))];
  return legs
    .filter((l) => (isDeposit(l) ? !deposits.isRenewal(l) : deposits.isDepositLine(l)))
    .map((l) => ({ movement_id: l.id, account_id: l.account_id, occurred_on: l.occurred_on, amount_clp: l.amount, others: isDeposit(l) ? [...ctx.checkingIds] : depositAccounts }));
}
