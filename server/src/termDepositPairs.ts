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
 * All is judged again each time, the transfers this rule made included, so the result is the same whichever of
 * the mail, the certificate and the cartola came first.
 */
import { TERM_DEPOSIT_KIND } from "./accountProfile.js";
import { bankDocumentsSettleDay } from "./bankDataCoverage.js";
import { movementFlowId } from "./flows/flowIdentity.js";
import { mirrorLegFlowsConflict } from "./flows/mirrorLegFlows.js";
import { holdsAnswer, recordsLost } from "./interchangeableRows.js";
import { mergedMirrorLegs } from "./mergedMirrorLegs.js";
import { bankPostedOn } from "./movementBankPostings.js";
import type { MirrorPairRef } from "./movementMirrorConvert.js";
import { loadPairingContext, pairingWindow, type EligibleLegRow, type PairingContext } from "./movementMirrorPairs.js";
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
  const made = mergedMirrorLegs(base.kindSlugFor, "term_deposit");
  const outs = [...base.outs, ...made.map((m) => m.out)];
  const ins = [...base.ins, ...made.map((m) => m.in)];
  if (![...outs, ...ins].some(isDeposit)) return { pairs: [], withdrawn: [] };
  const fits = termDepositFitReader([...outs, ...ins], base.kindSlugFor, base.checkingIds);
  const ctx: PairingContext = { ...base, outs, ins, termDeposits: () => fits };

  const proven: { out: Leg; in: Leg }[] = [];
  const times = new Map<Leg, number>();
  for (const out of outs) {
    for (const inn of ins) {
      if (inn.amount !== -out.amount || isDeposit(out) === isDeposit(inn)) continue;
      if (pairingWindow(ctx, out, inn) == null || fits.fit(out, inn) !== "proven") continue;
      proven.push({ out, in: inn });
      for (const l of [out, inn]) times.set(l, (times.get(l) ?? 0) + 1);
    }
  }
  /** A bank document lists every line of the day, and nothing a person filed on the row would be lost or answers for it. */
  const free = (l: Leg) =>
    (isDeposit(l) || bankDocumentsSettleDay(l.account_id, bankPostedOn(l.id, l.account_id))) && !holdsAnswer(l.id) && recordsLost(l.id).length === 0;

  const pairs: MirrorPairRef[] = [];
  const kept = new Set<number>();
  for (const { out, in: inn } of proven) {
    if (times.get(out) !== 1 || times.get(inn) !== 1) continue;
    if (out.transfer != null || inn.transfer != null) {
      if (out.transfer != null && out.transfer.movement_id === inn.transfer?.movement_id) kept.add(out.transfer.movement_id);
      continue;
    }
    if (free(out) && free(inn) && mirrorLegFlowsConflict([movementFlowId(out.id), movementFlowId(inn.id)]) == null) {
      pairs.push({ out_movement_id: out.id, in_movement_id: inn.id });
    }
  }
  return { pairs, withdrawn: made.filter((m) => !kept.has(m.transfer)).map((m) => ({ transfer: m.transfer, out_day: m.out.occurred_on, in_day: m.in.occurred_on })) };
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
