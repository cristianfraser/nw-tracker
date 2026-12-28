/**
 * Bank lines that print a broker the install has an account for, while no movement of that broker is their other
 * side. Read only: for the deposits reconciliation page and the nightly `broker-lines:<broker>` condition. A credit
 * nobody booked at the broker is money the fund still shows as units.
 *
 * What a line prints is `brokersPrintedOnFile` (`brokerBankLines.ts`), and only peso checking accounts are read. A line has
 * its other side, and is left out, when
 *  - a deposit link says what it funded, or the income filter paired it with a withdrawal on the ledger;
 *  - a movement of the broker for the same pesos, the other way, is inside the pairing window and no other line has
 *    taken it, unless a person refused that pair. If the mirrors panel offers the two to a person the line is
 *    returned as `waiting_for_person`, with the movements it waits on, and the page leaves out what it lists already;
 *  - a person said the bank sent the wire back (`handReturnLinks.ts`): the line and its credit are each other's side.
 *    While a credit may be a wire's return and nobody answered, the wire is `waiting_for_person` on that credit.
 *
 * The broker's history on file runs from the first to the last movement of its accounts, balances held before the
 * first document and rows known only from the bank aside (`cashOpeningBalances.ts` reads a first day the same way).
 * It may have holes: «no matching row» says there are movements before and after the line and none is its money. A
 * line is judged only once that history goes past the pairing window after it: until then a deposit may still arrive, and
 * a withdrawal's mail may still be on its way behind another movement of the same days.
 */
import { addDaysIso, daysBetweenIso } from "nw-tracker-contracts";
import { brokerByAccount, brokersPrintedOnFile, lineMayBeOf } from "./brokerBankLines.js";
import { brokerAccountIds } from "./brokerMoneyOnFile.js";
import type { BrokerSlug } from "./brokerSlug.js";
import { listCheckingMovements } from "./checkingCartolaLoaders.js";
import { db } from "./db.js";
import { HOME_CURRENCY } from "./displayUnits.js";
import { CHECKING_LISTED_SOURCE_KINDS, movementSourceKindInSql } from "./flows/flowEvidence.js";
import { movementFlowId } from "./flows/flowIdentity.js";
import { outflowFlowClaimKey } from "./flowsCheckingGastos.js";
import { handReturnLinks } from "./handReturnLinks.js";
import { loadCapitalReturnClaimsAndOffers, type CapitalReturnOffers } from "./flowsCheckingInflows.js";
import { minorAmountSql } from "./moneySql.js";
import { listMovementBalanceCashAccountIds } from "./movementBalanceCashAccounts.js";
import { FLOW_KIND_OPENING_BALANCE, FLOW_KIND_OPENING_UNITS } from "./movementFlowType.js";
import { listMirrorPairCandidates, MIRROR_PAIR_MAX_DAY_GAP, mirrorPairDaysAllowed, type MirrorPairCandidate } from "./movementMirrorPairs.js";
import { transferBankEvidence } from "./transferBankEvidence.js";
import { compareSameDay } from "./sameDayOrder.js";

export type BrokerNamedLineReason = "waiting_for_person" | "no_matching_row" | "after_last_document" | "before_first_document";

export type BrokerNamedLine = {
  movement_id: number;
  occurred_on: string;
  account_id: number;
  broker: BrokerSlug;
  /** What the bank printed. */
  description: string;
  /** Signed for the bank account: a credit positive, a debit negative. */
  amount_clp: number;
  reason: BrokerNamedLineReason;
  /** The movements the mirrors panel offers for it, and the credits that may be its return. */
  waits_on: number[];
};

/**
 * The first and last day of each broker's history on file; a broker with none has no entry. A transfer paired with
 * a movement of the broker counts, though its evidence is the bank line that lists it (`transferBankLine.ts`).
 */
function brokerHistories(brokers: ReadonlySet<BrokerSlug>): Map<BrokerSlug, { first: string; last: string }> {
  const out = new Map<BrokerSlug, { first: string; last: string }>();
  for (const broker of brokers) {
    const accounts = brokerAccountIds(broker).join(",");
    const span = db
      .prepare(
        `SELECT MIN(m.occurred_on) AS first, MAX(m.occurred_on) AS last FROM movements m
         WHERE (m.account_id IN (${accounts}) OR m.from_account_id IN (${accounts}) OR m.to_account_id IN (${accounts}))
           AND COALESCE(m.flow_kind, '') NOT IN ('${FLOW_KIND_OPENING_BALANCE}', '${FLOW_KIND_OPENING_UNITS}')
           AND (${movementSourceKindInSql("m", ["cartola", "daily_listing"])} AND m.account_id IS NULL OR NOT COALESCE(${movementSourceKindInSql("m", CHECKING_LISTED_SOURCE_KINDS)}, 0))`
      )
      .get() as { first: string | null; last: string | null };
    if (span.first != null && span.last != null) out.set(broker, { first: span.first, last: span.last });
  }
  return out;
}

/** Each line a deposit link starts from, with the accounts of the deposits it funded, and those deposits. */
function depositLinks(): { accountsByLine: Map<number, number[]>; deposits: Set<number> } {
  const rows = db
    .prepare(
      `SELECT o.id AS line_id, d.id AS deposit_id, COALESCE(d.account_id, d.to_account_id) AS account_id
       FROM flow_links l JOIN movements o ON o.flow_id = l.flow_id JOIN movements d ON d.flow_id = l.counterpart_flow_id
       WHERE l.kind = 'funded_deposit'`
    )
    .all() as { line_id: number; deposit_id: number; account_id: number }[];
  const accountsByLine = new Map<number, number[]>();
  for (const r of rows) accountsByLine.set(r.line_id, [...(accountsByLine.get(r.line_id) ?? []), r.account_id]);
  return { accountsByLine, deposits: new Set(rows.map((r) => r.deposit_id)) };
}

/** The legs the mirrors panel offers for each leg, both ways, with the account of each. */
function offeredCounterparts(candidates: readonly MirrorPairCandidate[]): Map<number, { movement_id: number; account_id: number }[]> {
  const out = new Map<number, { movement_id: number; account_id: number }[]>();
  const add = (leg: { movement_id: number }, other: { movement_id: number; account_id: number }) =>
    out.set(leg.movement_id, [...(out.get(leg.movement_id) ?? []), other]);
  const pair = (o: MirrorPairCandidate["out"], i: MirrorPairCandidate["in"]) => {
    add(o, i);
    add(i, o);
  };
  for (const c of candidates) {
    pair(c.out, c.in);
    for (const a of c.in_alternatives) pair(c.out, a.leg);
    for (const a of c.out_alternatives) pair(a.leg, c.in);
  }
  return out;
}

type BrokerRow = { id: number; day: string; account_id: number | null; from_account_id: number | null; to_account_id: number | null; pesos: number };

/** Whether a movement of the broker nobody has taken may be the other side of a line. */
function freeRowReader(checking: ReadonlySet<number>, linkedDeposits: ReadonlySet<number>, claimedOutflows: ReadonlySet<string>): (line: BrokerNamedLine) => boolean {
  const checkingList = [...checking].join(",");
  const bankHolds = transferBankEvidence();
  const refused = db.prepare(`SELECT 1 FROM movement_mirror_pair_rejections WHERE out_movement_id = ? AND in_movement_id = ?`);
  const pesos = minorAmountSql("m.amount_minor", "m.currency");
  const counter = minorAmountSql("m.counter_amount_minor", "m.counter_currency");
  /** The broker's rows that may be the other side of a line of one direction, by their pesos: read once, not per line. */
  const read = new Map<string, Map<number, BrokerRow[]>>();
  const rowsByPesos = (broker: BrokerSlug, arrives: boolean): Map<number, BrokerRow[]> => {
    const key = `${broker}|${arrives}`;
    let byPesos = read.get(key);
    if (byPesos == null) {
      read.set(key, (byPesos = new Map()));
      const accounts = brokerAccountIds(broker).filter((id) => !checking.has(id)).join(",");
      const [far, near] = arrives ? ["m.to_account_id", "m.from_account_id"] : ["m.from_account_id", "m.to_account_id"];
      const rows = db
        .prepare(
          `SELECT m.id, m.occurred_on AS day, m.account_id, m.from_account_id, m.to_account_id,
                  CASE WHEN m.account_id IS NULL AND m.counter_currency = '${HOME_CURRENCY}' THEN ${counter} ELSE ${pesos} END AS pesos
           FROM movements m
           WHERE '${HOME_CURRENCY}' IN (m.currency, m.counter_currency)
             AND ((m.account_id IN (${accounts}) AND (m.flow_kind IS NULL OR m.flow_kind IN ('deposit', 'withdrawal')))
                  OR (${far} IN (${accounts}) AND ${near} IN (${checkingList})))`
        )
        .all() as BrokerRow[];
      for (const r of rows) {
        const same = byPesos.get(r.pesos);
        if (same == null) byPesos.set(r.pesos, [r]);
        else same.push(r);
      }
    }
    return byPesos;
  };
  return (line) => {
    const arrives = line.amount_clp < 0;
    const byPesos = rowsByPesos(line.broker, arrives);
    // A transfer's pesos are positive; a single row's are signed for the broker's account.
    const rows = [...(byPesos.get(-line.amount_clp) ?? []), ...(arrives ? [] : (byPesos.get(line.amount_clp) ?? []))];
    return rows.some((r) => {
      if (r.account_id == null) {
        const at = arrives ? r.from_account_id : r.to_account_id;
        if (at == null) throw new Error(`transfer ${r.id} of ${line.broker} has no checking side`);
        // A transfer states its other end, and is taken once the bank's documents hold it.
        return r.pesos === Math.abs(line.amount_clp) && Math.abs(daysBetweenIso(r.day, line.occurred_on)) <= MIRROR_PAIR_MAX_DAY_GAP && !bankHolds(r.id, at);
      }
      if (r.pesos !== -line.amount_clp) return false;
      const [out, inn] = arrives ? [line.movement_id, r.id] : [r.id, line.movement_id];
      if (!(arrives ? mirrorPairDaysAllowed(line.occurred_on, r.day) : mirrorPairDaysAllowed(r.day, line.occurred_on))) return false;
      if (refused.get(out, inn) != null) return false;
      return arrives ? !linkedDeposits.has(r.id) : !claimedOutflows.has(outflowFlowClaimKey(r.account_id, movementFlowId(r.id)));
    });
  };
}

/**
 * The bank lines that name a broker and have no movement of it, newest first. The two inputs are what the caller
 * may have read already; both are of the present database state.
 */
export function listBrokerNamedLines(
  candidates: () => readonly MirrorPairCandidate[] = listMirrorPairCandidates,
  returns: () => { claimed: ReadonlyMap<number, string>; wires: CapitalReturnOffers["wires"] } = () => {
    const { claims, offers } = loadCapitalReturnClaimsAndOffers();
    return { claimed: claims.byCredit, wires: offers.wires };
  }
): BrokerNamedLine[] {
  const accountBroker = brokerByAccount();
  const installed = new Set(accountBroker.values());
  if (installed.size === 0) return [];
  const checking = new Set(listMovementBalanceCashAccountIds());
  const printed = brokersPrintedOnFile();
  if (printed.size === 0) return [];
  const named = [...checking].flatMap((account_id) =>
    (["in", "out"] as const).flatMap((direction) =>
      listCheckingMovements(account_id, direction).flatMap((m) => {
        const broker = printed.get(m.id);
        return broker != null && installed.has(broker) ? [{ movement_id: m.id, occurred_on: m.occurred_on, account_id, broker, description: m.description, amount_clp: m.amount_clp }] : [];
      })
    )
  );
  if (named.length === 0) return [];

  /** Whether an account may be the broker's: another broker's and the checking accounts are not. */
  const mayBe = (accountId: number, broker: BrokerSlug) => !checking.has(accountId) && lineMayBeOf(broker, accountBroker.get(accountId) ?? null);
  const links = depositLinks();
  const { claimed, wires } = returns();
  const sentBack = new Set(handReturnLinks().filter((l) => l.sent_back).flatMap((l) => [l.withdrawal_movement_id, l.credit_movement_id]));
  const offered = offeredCounterparts(candidates());
  const histories = brokerHistories(installed);
  const hasFreeRow = freeRowReader(checking, links.deposits, new Set(claimed.values()));

  const out: BrokerNamedLine[] = [];
  for (const l of named) {
    if (sentBack.has(l.movement_id)) continue;
    if ((links.accountsByLine.get(l.movement_id) ?? []).some((id) => mayBe(id, l.broker))) continue;
    const claim = claimed.get(l.movement_id);
    if (claim != null && mayBe(Number(claim.split("|")[0]), l.broker)) continue;
    const inMirrors = (offered.get(l.movement_id) ?? []).filter((o) => mayBe(o.account_id, l.broker)).map((o) => o.movement_id);
    const waits_on = [...inMirrors, ...(wires.get(l.movement_id) ?? []).flat()];
    const history = histories.get(l.broker);
    const reason: BrokerNamedLineReason =
      waits_on.length > 0
        ? "waiting_for_person"
        : history == null || l.occurred_on < history.first
          ? "before_first_document"
          : addDaysIso(l.occurred_on, MIRROR_PAIR_MAX_DAY_GAP) > history.last
            ? "after_last_document"
            : "no_matching_row";
    const line = { ...l, reason, waits_on };
    if (waits_on.length === 0 && hasFreeRow(line)) continue;
    out.push(line);
  }
  return out.sort((a, b) => b.occurred_on.localeCompare(a.occurred_on) || compareSameDay(b.movement_id, a.movement_id));
}
