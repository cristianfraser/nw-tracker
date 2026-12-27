/**
 * How much of the owner's own money that moved between two accounts is known to be one move, as counts by family:
 * what a document replay reports of its pairing (`documentReplaySummary.ts`). Read through the app's own `db` and by
 * the app's own rules, so a line counts here exactly when the app lists it (`oneSidedOwnTransfers.ts`):
 *
 *  - `paired`: one transfer with a checking account, or a row with a deposit link;
 *  - `for_a_person`: still a row alone, while a checking row nobody explains has its pesos the other way near its day;
 *  - `unpaired`: a row alone, and no such checking row, by what is on file of the other side ({@link otherSideState}).
 *
 * In pesos only. Left out, since no bank line is expected: a row whose kind says it is something else, one a person
 * classified as income (a savings deposit someone else paid in, a credit that is no own money), a deposit
 * renewed the same day, contributions to pension and unemployment funds (a payroll's), and coins (bought from the
 * broker's cash). Paying the overdraft line is no card payment (`checkingTextPaysCard`), as for the pairs.
 */
import { addDaysIso, daysBetweenIso, LATE_DOCUMENT_RECENT_DAYS, monthEndUtcYmd } from "nw-tracker-contracts";
import { accountKindSlugForAccountId } from "./accountBucket.js";
import { CARTOLA_CHECKING_KIND_SLUGS } from "./accountRoles.js";
import { bankDocumentsCover, bankDocumentsSettledThrough } from "./bankDataCoverage.js";
import { normalizeTransactionDateIso } from "./ccInstallmentPayBy.js";
import { checkingTextPaysCard } from "./ccPaymentLines.js";
import { listCreditCardMasterAccountIds } from "./creditCardTree.js";
import { db } from "./db.js";
import { MATCH_WINDOWS } from "./matching/windows.js";
import { listMovementBalanceCashAccountIds } from "./movementBalanceCashAccounts.js";
import { oneSidedOwnTransfers } from "./oneSidedOwnTransfers.js";
import { unpairedTermDeposits } from "./termDepositPairs.js";

export type UnpairedCounts = {
  /** The app holds no account it could be on. */
  other_account_not_held: number;
  /** An account it may be on has no document for those days: a history gap, or before its first statement. */
  other_side_history_missing: number;
  /** The document that would list it has not arrived yet. */
  other_side_not_stated_yet: number;
  /** Every account it may be on has its documents for those days: nothing is left to wait for. */
  both_sides_on_file: number;
};
export type PairingCounts = { paired: number; for_a_person: number; unpaired: UnpairedCounts };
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

/** The days one account's documents answer for: whether they cover a span, and the last day any of them states. */
type DaysOnFile = { cover: (from: string, to: string) => boolean; last: string | null };

function cardDaysOnFile(cardId: number): DaysOnFile {
  const spans = (db.prepare(`SELECT DISTINCT period_from, period_to FROM cc_statements WHERE account_id = ? AND period_from IS NOT NULL AND period_to IS NOT NULL`).all(cardId) as { period_from: string; period_to: string }[])
    .map((p) => ({ first: normalizeTransactionDateIso(p.period_from), last: normalizeTransactionDateIso(p.period_to) }))
    // A printed day that does not read answers for no day.
    .filter((s): s is { first: string; last: string } => s.first != null && s.last != null)
    .sort((a, b) => a.first.localeCompare(b.first));
  return {
    cover: (from, to) => {
      let unknownFrom = from;
      for (const s of spans) {
        if (s.first > unknownFrom) break;
        if (s.last >= unknownFrom) unknownFrom = addDaysIso(s.last, 1);
      }
      return unknownFrom > to;
    },
    last: spans.reduce<string | null>((max, s) => (max == null || s.last > max ? s.last : max), null),
  };
}

function daysOnFile(accountId: number): DaysOnFile {
  const kind = accountKindSlugForAccountId(accountId) ?? "";
  if (CARTOLA_CHECKING_KIND_SLUGS.has(kind)) {
    return { cover: (from, to) => bankDocumentsCover(accountId, from, to), last: bankDocumentsSettledThrough(accountId) };
  }
  if (kind === "credit_card") return cardDaysOnFile(accountId);
  // No document of any other account says which days it answers for: known from its first movement on.
  const first = db.prepare(`SELECT MIN(occurred_on) FROM movements WHERE ? IN (account_id, from_account_id, to_account_id)`).pluck().get(accountId) as string | null;
  return { cover: (from) => first != null && first <= from, last: null };
}

/**
 * What is on file of the other side of a move of `from`–`to` that may be on any of `others`. An account whose
 * documents stopped long before is not where it went, unless every one's did.
 */
function otherSideState(others: readonly number[], from: string, to: string, onFile: (accountId: number) => DaysOnFile): keyof UnpairedCounts {
  if (others.length === 0) return "other_account_not_held";
  const states = others.map((id) => {
    const { cover, last } = onFile(id);
    if (cover(from, to)) return "covered";
    if (last == null || to <= last || !(from > last || cover(from, last))) return "missing";
    return daysBetweenIso(last, from) > LATE_DOCUMENT_RECENT_DAYS ? "stopped" : "later";
  });
  const reaching = states.filter((s) => s !== "stopped");
  if (reaching.length === 0 || reaching.includes("missing")) return "other_side_history_missing";
  return reaching.includes("later") ? "other_side_not_stated_yet" : "both_sides_on_file";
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

/** `kindOf`: each account's kind (`accountKinds`, documentReplaySummary.ts). */
export function ownMoneyPairing(kindOf: ReadonlyMap<number, string>): OwnMoneyPairing {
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
  const out: OwnMoneyPairing = {};
  const countsOf = (family: string): PairingCounts =>
    (out[family] ??= {
      paired: 0,
      for_a_person: 0,
      unpaired: { other_account_not_held: 0, other_side_history_missing: 0, other_side_not_stated_yet: 0, both_sides_on_file: 0 },
    });
  const known = new Map<number, DaysOnFile>();
  const onFile = (id: number): DaysOnFile => {
    const days = known.get(id) ?? daysOnFile(id);
    known.set(id, days);
    return days;
  };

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
  const addAlone = (family: string, r: Line, others: readonly number[]) => {
    const counts = countsOf(family);
    if (opposite(r, freeChecking)) counts.for_a_person++;
    else counts.unpaired[otherSideState(others, ...window(r), onFile)]++;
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
    if (!depositLines.has(l.movement_id)) addAlone("between_checking_accounts", line, l.others);
    else if (!opposite(line, freeDeposits)) {
      const counts = countsOf(l.amount_clp < 0 ? "term_deposit_openings" : "term_deposit_payouts");
      counts.unpaired[otherSideState(l.others, ...window(line), onFile)]++;
    }
  }

  const cards = listCreditCardMasterAccountIds();
  const checking = listMovementBalanceCashAccountIds();
  const depositRows = new Set(plain.filter((r) => kind(r.account_id) === TERM_DEPOSIT).map((r) => `${r.account_id}|${r.occurred_on}|${r.amount}`));
  for (const r of plain) {
    if (CHECKING.has(kind(r.account_id))) {
      if (r.linked === 1 || r.text == null || named.has(r.id) || r.amount >= 0 || !checkingTextPaysCard(r.text)) continue;
      const { daysBefore, daysAfter } = MATCH_WINDOWS.payment_mirror;
      countsOf("card_payments").unpaired[otherSideState(cards, addDaysIso(r.occurred_on, -daysBefore), addDaysIso(r.occurred_on, daysAfter), onFile)]++;
      continue;
    }
    const family = familyOf(kind(r.account_id), r.amount > 0);
    if (family == null || (kind(r.account_id) === TERM_DEPOSIT && depositRows.has(`${r.account_id}|${r.occurred_on}|${-r.amount}`))) continue;
    if (r.linked === 1) countsOf(family).paired++;
    else addAlone(family, r, checking);
  }
  for (const r of rows) {
    if (r.from_account_id == null || r.to_account_id == null) continue;
    const [from, to] = [kind(r.from_account_id), kind(r.to_account_id)];
    if (CHECKING.has(from) && CHECKING.has(to)) countsOf("between_checking_accounts").paired++;
    else if (CHECKING.has(from) && to === CARD) countsOf("card_payments").paired++;
    else if (CHECKING.has(from) || CHECKING.has(to)) {
      const family = familyOf(CHECKING.has(from) ? to : from, CHECKING.has(from));
      if (family != null) countsOf(family).paired++;
    }
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}
