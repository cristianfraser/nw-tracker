/**
 * The moves between the owner's accounts that become one transfer by themselves, after every import of a bank
 * document and every pairing of the bank's mails:
 *
 *  - `own_traspaso`: the bank prints both rows as the client's own traspaso under one day (`ownTraspasoEvidence.ts`);
 *  - `manual_link`: a person had linked the two rows (a deposit link), whatever months they are in;
 *  - `named_counterpart`: the bank's line or its mail names the other account, both sides prove they are a
 *    transfer's, and nothing else could be either side (`namedCounterpartPairs.ts`);
 *  - `term_deposit`: the bank's line names the term deposit whose opening or payout the other row is
 *    (`termDepositPairs.ts`), or what its renewal added or took out. Also settled after each of the deposits' own documents.
 *
 * Every other candidate waits for a person in the mirrors panel, a high-confidence one included: amount and
 * day alone paired rows that a person then refused. A pair also waits until a bank document settles its day
 * on the bank's side, and one that a person refused is not made again.
 *
 * A `named_counterpart` or `term_deposit` pair is judged again on every run, since a row listed later may fit it too: one that
 * no longer holds is withdrawn and its two rows wait for a person, unrefused.
 *
 * The conversion is marked (`movement_mirror_merges.automatic`, `automatic_mirror_rules`); undoing it in the
 * panel leaves the pair refused.
 */
import { bankDocumentsSettleDay } from "./bankDataCoverage.js";
import { db } from "./db.js";
import { InputError } from "./inputError.js";
import { forgetMailOfCertificadoRow } from "./fintualCertificadoRows.js";
import { holdsAnswer, recordsLost } from "./interchangeableRows.js";
import { bankPostedOn, redateMovementKeepingBankDay } from "./movementBankPostings.js";
import {
  convertMirrorPairs,
  rejectMirrorPairs,
  undoMirrorConversion,
  type AutomaticMirrorRule,
  type ConvertedMirrorPair,
  type MirrorPairRef,
} from "./movementMirrorConvert.js";
import { listMirrorPairCandidates, type MirrorPairCandidate } from "./movementMirrorPairs.js";
import { movementWrite } from "./movementWrites.js";
import { judgeNamedCounterpartPairs, type NamedCounterpartVerdict } from "./namedCounterpartPairs.js";
import { differenceHoldsDepositAnswer } from "./termDepositDifferences.js";
import { judgeTermDepositPairs } from "./termDepositPairs.js";

const settled = (leg: { movement_id: number; account_id: number }): boolean =>
  bankDocumentsSettleDay(leg.account_id, bankPostedOn(leg.movement_id, leg.account_id));

const refOf = (c: MirrorPairCandidate): MirrorPairRef => ({ out_movement_id: c.out.movement_id, in_movement_id: c.in.movement_id });

function ownTraspasos(): MirrorPairRef[] {
  return listMirrorPairCandidates()
    .filter(
      (c) =>
        c.own_traspaso &&
        c.blocked_reason == null &&
        [c.out, c.in].every((leg) => settled(leg) && !holdsAnswer(leg.movement_id) && recordsLost(leg.movement_id).length === 0)
    )
    .map(refOf);
}

function linkedByHand(): MirrorPairRef[] {
  return listMirrorPairCandidates()
    .filter((c) => c.linked_by_hand && c.blocked_reason == null && [c.out, c.in].every((leg) => recordsLost(leg.movement_id).length === 0))
    .map(refOf);
}

function convert(pairs: MirrorPairRef[], rule: AutomaticMirrorRule): ConvertedMirrorPair[] {
  if (pairs.length === 0) return [];
  const { converted } = convertMirrorPairs(pairs, { automatic: rule });
  for (const c of converted) {
    console.log(`${rule} of ${c.occurred_on}: movements ${c.out_movement_id} and ${c.in_movement_id} are transfer ${c.transfer_movement_id} now`);
  }
  return converted;
}

export type AutomaticTransfer = NamedCounterpartVerdict["withdrawn"][number];

/**
 * Gives back the two rows of an automatic transfer, or null when it keeps standing: a record names it, or its undo
 * would lose what a person filed.
 * A row keeps the day a mail gave the transfer: on its earlier day the pair would fit again, and every run would make and withdraw it.
 */
export function giveBackAutomaticPair({ transfer: transferId, out_day, in_day }: AutomaticTransfer): { restored_out_id: number; restored_in_id: number } | null {
  if (recordsLost(transferId).length > 0 || differenceHoldsDepositAnswer(transferId)) return null;
  const legs = undoMirrorConversion(transferId);
  for (const [id, day] of [[legs.restored_out_id, out_day], [legs.restored_in_id, in_day]] as const) {
    forgetMailOfCertificadoRow(id);
    const row = db.prepare(`SELECT account_id, occurred_on FROM movements WHERE id = ?`).get(id) as { account_id: number; occurred_on: string };
    if (row.occurred_on !== day) redateMovementKeepingBankDay({ movementId: id, accountId: row.account_id, occurredOn: day, bankPostedOn: bankPostedOn(id, row.account_id) });
  }
  return legs;
}

/** Gives back the rows of a transfer the rule would not make now. */
function withdraw(t: AutomaticTransfer): boolean {
  if (giveBackAutomaticPair(t) == null) return false;
  console.log(`transfer ${t.transfer}, paired by itself, withdrawn: another row that fits it is on file, its line names someone else, or a side does not prove it is a transfer's`);
  return true;
}

export type AutomaticMirrorSettlement = { converted: ConvertedMirrorPair[]; withdrawn: number };

/** The settlement as an import's report says it; nothing when it changed nothing. */
export function describeAutomaticMirrorSettlement(s: AutomaticMirrorSettlement): string[] {
  return [
    ...(s.converted.length > 0 ? [`${s.converted.length} move(s) between own accounts paired by themselves (listed in the mirrors panel)`] : []),
    ...(s.withdrawn > 0 ? [`${s.withdrawn} automatic pair(s) withdrawn: another row fits them now, so they wait in the mirrors panel`] : []),
  ];
}

/** The `term_deposit` pairs alone, for a settlement of the deposits' documents. */
export function settleTermDepositPairs(): AutomaticMirrorSettlement {
  return movementWrite(() => {
    const judged = judgeTermDepositPairs();
    const withdrawn = judged.withdrawn.filter(withdraw).length;
    return { converted: convert(withdrawn > 0 ? judgeTermDepositPairs().pairs : judged.pairs, "term_deposit"), withdrawn };
  });
}

/** Converts and withdraws what the module doc says. */
export function settleAutomaticMirrorPairs(): AutomaticMirrorSettlement {
  return movementWrite(() => {
    // The bank's print and a person's answer take their rows before the mails are read.
    const converted = [...convert(ownTraspasos(), "own_traspaso"), ...convert(linkedByHand(), "manual_link")];
    const deposits = settleTermDepositPairs();
    converted.push(...deposits.converted);
    const named = judgeNamedCounterpartPairs();
    const withdrawn = named.withdrawn.filter(withdraw).length;
    // A row given back may have its one pair elsewhere now: judged here, or the next settle would make it.
    const pairs = withdrawn > 0 ? judgeNamedCounterpartPairs().pairs : named.pairs;
    converted.push(...convert(pairs, "named_counterpart"));
    return { converted, withdrawn: withdrawn + deposits.withdrawn };
  });
}

/** Gives an automatic transfer its two rows back and refuses the pair, so no import makes it again. */
export function undoAutomaticMirrorPair(transferMovementId: number): { out_movement_id: number; in_movement_id: number } {
  const row = db.prepare(`SELECT automatic FROM movement_mirror_merges WHERE transfer_movement_id = ?`).get(transferMovementId) as { automatic: number } | undefined;
  if (row?.automatic !== 1) throw new InputError(`movement ${transferMovementId} is no transfer the app paired by itself`, 409);
  const named = recordsLost(transferMovementId);
  if (named.length > 0) throw new InputError(`movement ${transferMovementId} is named by ${named.join(", ")}: its pair cannot be undone`, 409);
  return db.transaction(() => {
    const legs = undoMirrorConversion(transferMovementId);
    const pair = { out_movement_id: legs.restored_out_id, in_movement_id: legs.restored_in_id };
    rejectMirrorPairs([pair]);
    return pair;
  })();
}
