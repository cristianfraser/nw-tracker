/**
 * The moves between the owner's accounts that become one transfer by themselves, after every import of a bank
 * document and every pairing of the bank's mails:
 *
 *  - `own_traspaso`: the bank prints both rows as the client's own traspaso under one day (`ownTraspasoEvidence.ts`);
 *  - `manual_link`: a person had linked the two rows (a deposit link), whatever months they are in;
 *  - `named_counterpart`: the bank's line or its mail names the other account, both sides prove they are a
 *    transfer's, and nothing else could be either side (`namedCounterpartPairs.ts`).
 *
 * Every other candidate waits for a person in the mirrors panel, a high-confidence one included: amount and
 * day alone paired rows that a person then refused. A pair also waits until a bank document settles its day
 * on the bank's side, and one that a person refused is not made again.
 *
 * A `named_counterpart` pair is judged again on every run, since a row listed later may fit it too: one that
 * no longer holds is withdrawn and its two rows wait for a person, unrefused.
 *
 * The conversion is marked (`movement_mirror_merges.automatic`, `automatic_mirror_rules`); undoing it in the
 * panel leaves the pair refused.
 */
import type { AutomaticMirrorPair } from "nw-tracker-contracts/dto/mirrors";
import { accountKindSlugForAccountId } from "./accountBucket.js";
import { bankDocumentsSettleDay } from "./bankDataCoverage.js";
import { db } from "./db.js";
import { InputError } from "./inputError.js";
import { holdsAssignment, recordsLost } from "./interchangeableRows.js";
import { minorAmountSql } from "./moneySql.js";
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

const settled = (leg: { movement_id: number; account_id: number }): boolean =>
  bankDocumentsSettleDay(leg.account_id, bankPostedOn(leg.movement_id, leg.account_id));

const refOf = (c: MirrorPairCandidate): MirrorPairRef => ({ out_movement_id: c.out.movement_id, in_movement_id: c.in.movement_id });

function ownTraspasos(): MirrorPairRef[] {
  return listMirrorPairCandidates()
    .filter(
      (c) =>
        c.own_traspaso &&
        c.blocked_reason == null &&
        [c.out, c.in].every((leg) => settled(leg) && !holdsAssignment(leg.movement_id) && recordsLost(leg.movement_id).length === 0)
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

/**
 * Gives back the rows of a transfer the rule would not make now. One a record names keeps standing: the record would be lost.
 * A row keeps the day a mail gave the transfer: on its earlier day the pair would fit again, and every run would make and withdraw it.
 */
function withdraw({ transfer: transferId, out_day, in_day }: NamedCounterpartVerdict["withdrawn"][number]): boolean {
  if (recordsLost(transferId).length > 0) return false;
  const legs = undoMirrorConversion(transferId);
  for (const [id, day] of [[legs.restored_out_id, out_day], [legs.restored_in_id, in_day]] as const) {
    const row = db.prepare(`SELECT account_id, occurred_on FROM movements WHERE id = ?`).get(id) as { account_id: number; occurred_on: string };
    if (row.occurred_on !== day) redateMovementKeepingBankDay({ movementId: id, accountId: row.account_id, occurredOn: day, bankPostedOn: bankPostedOn(id, row.account_id) });
  }
  console.log(`transfer ${transferId}, paired by itself, withdrawn: another row that fits it is on file, its line names someone else, or a side does not prove it is a transfer's`);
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

/** Converts and withdraws what the module doc says. */
export function settleAutomaticMirrorPairs(): AutomaticMirrorSettlement {
  return movementWrite(() => {
    // The bank's print and a person's answer take their rows before the mails are read.
    const converted = [...convert(ownTraspasos(), "own_traspaso"), ...convert(linkedByHand(), "manual_link")];
    const named = judgeNamedCounterpartPairs();
    const withdrawn = named.withdrawn.filter(withdraw).length;
    // A row given back may have its one pair elsewhere now: judged here, or the next settle would make it.
    const pairs = withdrawn > 0 ? judgeNamedCounterpartPairs().pairs : named.pairs;
    converted.push(...convert(pairs, "named_counterpart"));
    return { converted, withdrawn };
  });
}

/** The transfers {@link settleAutomaticMirrorPairs} made, newest first, for the panel. */
export function listAutomaticMirrorPairs(): AutomaticMirrorPair[] {
  const rows = db
    .prepare(
      `SELECT g.transfer_movement_id, g.created_at, m.from_account_id, f.name AS from_name, m.to_account_id, t.name AS to_name,
              g.out_movement_id, g.out_occurred_on, ${minorAmountSql("g.out_amount_minor", "g.out_currency")} AS out_amount, g.out_currency, g.out_units_delta, g.out_note,
              g.in_movement_id, g.in_occurred_on, ${minorAmountSql("g.in_amount_minor", "g.in_currency")} AS in_amount, g.in_currency, g.in_units_delta, g.in_note
       FROM movement_mirror_merges g
       JOIN movements m ON m.id = g.transfer_movement_id
       JOIN accounts f ON f.id = m.from_account_id
       JOIN accounts t ON t.id = m.to_account_id
       WHERE g.automatic = 1 AND g.in_movement_id IS NOT NULL
       ORDER BY m.occurred_on DESC, g.transfer_movement_id DESC`
    )
    .all() as {
    transfer_movement_id: number;
    created_at: string;
    from_account_id: number;
    from_name: string;
    to_account_id: number;
    to_name: string;
    out_movement_id: number;
    out_occurred_on: string;
    out_amount: number;
    out_currency: string;
    out_units_delta: number | null;
    out_note: string | null;
    in_movement_id: number;
    in_occurred_on: string;
    in_amount: number;
    in_currency: string;
    in_units_delta: number | null;
    in_note: string | null;
  }[];
  return rows.map((r) => ({
    transfer_movement_id: r.transfer_movement_id,
    created_at: r.created_at,
    out: {
      movement_id: r.out_movement_id,
      account_id: r.from_account_id,
      account_name: r.from_name,
      kind_slug: accountKindSlugForAccountId(r.from_account_id),
      occurred_on: r.out_occurred_on,
      amount: r.out_amount,
      currency: r.out_currency,
      units_delta: r.out_units_delta,
      note: r.out_note,
    },
    in: {
      movement_id: r.in_movement_id,
      account_id: r.to_account_id,
      account_name: r.to_name,
      kind_slug: accountKindSlugForAccountId(r.to_account_id),
      occurred_on: r.in_occurred_on,
      amount: r.in_amount,
      currency: r.in_currency,
      units_delta: r.in_units_delta,
      note: r.in_note,
    },
  }));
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
