/**
 * How much of the owner's own money that moved between two accounts is known to be one move, as counts by family:
 * what a document replay reports of its pairing (`documentReplaySummary.ts`). Read through the app's own `db` and by
 * the app's own rules, so a line counts here exactly when the app lists it (`oneSidedOwnTransfers.ts`):
 *
 *  - `paired`: one transfer with a checking account, or a row with a deposit link;
 *  - `for_a_person`: still a row alone, while a checking row nobody explains has its pesos the other way near its day;
 *  - `unpaired`: a row alone, and no such checking row, by what is on file of the other side (`ownMoneyOtherSide.ts`).
 *
 * In pesos only. Left out, since no bank line is expected: a row whose kind says it is something else, one a person
 * classified as income (a savings deposit someone else paid in, a credit that is no own money), a deposit
 * renewed the same day, contributions to pension and unemployment funds (a payroll's), and coins (bought from the
 * broker's cash). Paying the overdraft line is no card payment (`checkingTextPaysCard`), as for the pairs.
 */
import { addDaysIso, daysBetweenIso, monthEndUtcYmd } from "nw-tracker-contracts";
import { checkingTextPaysCard } from "./ccPaymentLines.js";
import { listCreditCardMasterAccountIds } from "./creditCardTree.js";
import { db } from "./db.js";
import { MATCH_WINDOWS } from "./matching/windows.js";
import { listMovementBalanceCashAccountIds } from "./movementBalanceCashAccounts.js";
import { oneSidedOwnTransfers } from "./oneSidedOwnTransfers.js";
import { daysOnFileReader, otherSideState, type OtherSideCounts } from "./ownMoneyOtherSide.js";
import { unpairedTermDeposits } from "./termDepositPairs.js";

export type PairingCounts = { paired: number; for_a_person: number; unpaired: OtherSideCounts };
export type OwnMoneyPairing = Record<string, PairingCounts>;

const CHECKING: ReadonlySet<string> = new Set(["cash_eqs__cuenta_corriente", "cash_eqs__cuenta_vista", "cash_eqs__checking_accounts"]);
const TERM_DEPOSIT = "cash_eqs__dap";
/** Its rows are dated on the last day of their month. */
const HOUSING_SAVINGS = "cash_eqs__cuenta_ahorro_vivienda";
const CARD = "credit_cards__credit_card";
const MAX_DAYS_APART = MATCH_WINDOWS.mirror_pair.daysAfter;

/** The family of a move between checking and an account of `kind`, `into` that account or out of it; null when none is counted. */
function familyOf(kind: string, into: boolean): string | null {
  if (kind === TERM_DEPOSIT) return into ? "term_deposit_openings" : "term_deposit_payouts";
  if (kind === HOUSING_SAVINGS || kind === "cash_eqs__cash_savings") return into ? "savings_deposits" : "savings_withdrawals";
  if (kind === "cash_eqs__fondo_reserva" || kind.startsWith("retirement_apv") || (kind.startsWith("brokerage_") && kind !== "brokerage_crypto")) {
    return into ? "broker_deposits" : "broker_withdrawals";
  }
  if (kind.startsWith("retirement_afp_afc")) return into ? null : "pension_and_unemployment_withdrawals";
  return null;
}

type Row = {
  id: number;
  account_id: number | null;
  from_account_id: number | null;
  to_account_id: number | null;
  occurred_on: string;
  amount: number;
  flow_kind: string | null;
  linked: number;
  /** A person linked it to a bill, so the deposit matcher does not offer it either (`depositDebitPairs.ts`). */
  bill_of_person: number;
  text: string | null;
};
/** A row of one account, its pesos signed for it. */
type Line = { account_id: number; occurred_on: string; amount: number };

/** A move with one side on file. */
export type AloneMove = {
  family: string;
  /** The day it is dated, and the days its other side may be on. */
  day: string;
  from: string;
  to: string;
  /** The own accounts the other side may be on. */
  others: readonly number[];
  /** The bank's line says it is one of them: it names the account, or pays a card. */
  names_account: boolean;
  /** A checking row nobody explains has its pesos the other way near its day. */
  for_a_person: boolean;
};

/** Every move of the owner's own money: how many are known to be one move by family, and each one still alone. `kindOf`: `accountKinds`. */
export function ownMoneyMoves(kindOf: ReadonlyMap<number, string>): { paired: Map<string, number>; alone: AloneMove[] } {
  const rows = db
    .prepare(
      `SELECT m.id, m.account_id, m.from_account_id, m.to_account_id, m.occurred_on, m.amount_minor AS amount, m.flow_kind,
              EXISTS (SELECT 1 FROM flow_links l WHERE l.kind = 'funded_deposit' AND m.flow_id IN (l.flow_id, l.counterpart_flow_id)) AS linked,
              EXISTS (SELECT 1 FROM flow_links l WHERE l.kind = 'bill' AND l.link_source = 'manual' AND l.flow_id = m.flow_id) AS bill_of_person,
              (SELECT e.stated_description FROM flow_evidence e WHERE e.source_table = 'movements' AND e.source_row_id = m.id) AS text
       FROM movements m WHERE m.currency = 'clp' AND m.counter_currency IS NULL AND m.amount_minor <> 0
         AND NOT EXISTS (SELECT 1 FROM flow_income_overrides o WHERE o.flow_id = m.flow_id AND o.is_excluded = 0 AND (o.income_kind IS NOT NULL OR o.force_include = 1))`
    )
    .all() as Row[];
  const kind = (id: number | null): string => (id == null ? "" : (kindOf.get(id) ?? ""));
  const paired = new Map<string, number>();
  const pair = (family: string) => void paired.set(family, (paired.get(family) ?? 0) + 1);
  const alone: AloneMove[] = [];

  // A row with no kind is signed; one that states it is a savings account's or a broker's.
  const plain = rows.flatMap((r) =>
    r.account_id != null && (r.flow_kind == null || r.flow_kind === "deposit" || r.flow_kind === "withdrawal")
      ? [{ ...r, account_id: r.account_id, amount: r.flow_kind === "withdrawal" ? -Math.abs(r.amount) : r.amount }]
      : []
  );
  const byAmount = (lines: readonly Line[]): Map<number, Line[]> => {
    const map = new Map<number, Line[]>();
    for (const l of lines) map.set(l.amount, [...(map.get(l.amount) ?? []), l]);
    return map;
  };
  const freeChecking = byAmount(plain.filter((r) => CHECKING.has(kind(r.account_id)) && r.linked === 0 && r.bill_of_person === 0));
  const opposite = (r: Line, among: ReadonlyMap<number, Line[]>): boolean =>
    (among.get(-r.amount) ?? []).some((line) =>
      kind(r.account_id) === HOUSING_SAVINGS
        ? line.occurred_on.slice(0, 7) === r.occurred_on.slice(0, 7)
        : line.account_id !== r.account_id && Math.abs(daysBetweenIso(line.occurred_on, r.occurred_on)) <= MAX_DAYS_APART
    );
  /** The days the other side may be on: money arrives when it left or up to a few days later. */
  const window = (r: Line): [string, string] => {
    if (kind(r.account_id) === HOUSING_SAVINGS) return [`${r.occurred_on.slice(0, 7)}-01`, monthEndUtcYmd(r.occurred_on.slice(0, 7))];
    return r.amount < 0 ? [r.occurred_on, addDaysIso(r.occurred_on, MAX_DAYS_APART)] : [addDaysIso(r.occurred_on, -MAX_DAYS_APART), r.occurred_on];
  };
  const addAlone = (family: string, r: Line, others: readonly number[], what: Pick<AloneMove, "names_account" | "for_a_person">) => {
    const [from, to] = window(r);
    alone.push({ family, day: r.occurred_on, from, to, others, ...what });
  };

  // Bank lines that name an own account.
  const depositLines = new Set(unpairedTermDeposits().map((l) => l.movement_id));
  const freeDeposits = byAmount(plain.filter((r) => kind(r.account_id) === TERM_DEPOSIT));
  const named = new Set<number>();
  for (const l of oneSidedOwnTransfers()) {
    // A deposit's own row is counted in its family below, and so is the line it could be.
    if (!CHECKING.has(kind(l.account_id))) continue;
    named.add(l.movement_id);
    const line = { account_id: l.account_id, occurred_on: l.occurred_on, amount: l.amount_clp };
    if (!depositLines.has(l.movement_id)) addAlone("between_checking_accounts", line, l.others, { names_account: true, for_a_person: opposite(line, freeChecking) });
    else if (!opposite(line, freeDeposits)) {
      addAlone(l.amount_clp < 0 ? "term_deposit_openings" : "term_deposit_payouts", line, l.others, { names_account: false, for_a_person: false });
    }
  }

  const cards = listCreditCardMasterAccountIds();
  const checking = listMovementBalanceCashAccountIds();
  const depositRows = new Set(plain.filter((r) => kind(r.account_id) === TERM_DEPOSIT).map((r) => `${r.account_id}|${r.occurred_on}|${r.amount}`));
  for (const r of plain) {
    if (CHECKING.has(kind(r.account_id))) {
      if (r.linked === 1 || r.text == null || named.has(r.id) || r.amount >= 0 || !checkingTextPaysCard(r.text)) continue;
      const { daysBefore, daysAfter } = MATCH_WINDOWS.payment_mirror;
      const [from, to] = [addDaysIso(r.occurred_on, -daysBefore), addDaysIso(r.occurred_on, daysAfter)];
      alone.push({ family: "card_payments", day: r.occurred_on, from, to, others: cards, names_account: true, for_a_person: false });
      continue;
    }
    const family = familyOf(kind(r.account_id), r.amount > 0);
    if (family == null || (kind(r.account_id) === TERM_DEPOSIT && depositRows.has(`${r.account_id}|${r.occurred_on}|${-r.amount}`))) continue;
    if (r.linked === 1) pair(family);
    else addAlone(family, r, checking, { names_account: false, for_a_person: opposite(r, freeChecking) });
  }
  for (const r of rows) {
    if (r.from_account_id == null || r.to_account_id == null) continue;
    const [from, to] = [kind(r.from_account_id), kind(r.to_account_id)];
    if (CHECKING.has(from) && CHECKING.has(to)) pair("between_checking_accounts");
    else if (CHECKING.has(from) && to === CARD) pair("card_payments");
    else if (CHECKING.has(from) || CHECKING.has(to)) {
      const family = familyOf(CHECKING.has(from) ? to : from, CHECKING.has(from));
      if (family != null) pair(family);
    }
  }
  return { paired, alone };
}

/** {@link ownMoneyMoves} as counts. */
export function ownMoneyPairing(kindOf: ReadonlyMap<number, string>): OwnMoneyPairing {
  const { paired, alone } = ownMoneyMoves(kindOf);
  const out: OwnMoneyPairing = {};
  const countsOf = (family: string): PairingCounts =>
    (out[family] ??= {
      paired: 0,
      for_a_person: 0,
      unpaired: { other_account_not_held: 0, other_side_history_missing: 0, maybe_a_card_not_held: 0, other_side_not_covered: 0, other_side_not_stated_yet: 0, both_sides_on_file: 0 },
    });
  for (const [family, n] of paired) countsOf(family).paired = n;
  const onFile = daysOnFileReader();
  for (const m of alone) {
    if (m.for_a_person) countsOf(m.family).for_a_person++;
    else countsOf(m.family).unpaired[otherSideState(m.family, m.others, m.from, m.to, onFile)]++;
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}
