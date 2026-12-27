/**
 * How much of the owner's own money that moved between two accounts is known to be one move, as counts by family:
 * what a document replay reports of its pairing (`documentReplaySummary.ts`). Read from any database without the
 * app's own `db`, so it counts by structure and does not judge a pair:
 *
 *  - `paired`: one transfer with a checking account, or a row with a deposit link;
 *  - `for_a_person`: still a row alone, while a checking row nobody explains has its pesos the other way near its day;
 *  - `unpaired`: a row alone, and no such checking row.
 *
 * In pesos only. Left out, since no bank line is expected: a row whose kind says it is something else, one a person
 * classified as income (a savings deposit someone else paid in, a credit that is no own money), a deposit
 * renewed the same day, contributions to pension and unemployment funds (a payroll's), and coins (bought from the
 * broker's cash).
 */
import type Database from "better-sqlite3";
import { daysBetweenIso } from "nw-tracker-contracts";
import { fixedBankDescriptionPattern } from "./cards/bankDescriptionRules.js";
import { MATCH_WINDOWS } from "./matching/windows.js";

export type PairingCounts = { paired: number; for_a_person: number; unpaired: number };
export type OwnMoneyPairing = Record<string, PairingCounts>;

const CHECKING: ReadonlySet<string> = new Set(["cash_eqs__cuenta_corriente", "cash_eqs__cuenta_vista", "cash_eqs__checking_accounts"]);
const TERM_DEPOSIT = "cash_eqs__dap";
/** Its rows are dated on the last day of their month. */
const HOUSING_SAVINGS = "cash_eqs__cuenta_ahorro_vivienda";
const CARD = "credit_cards__credit_card";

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
  text: string | null;
};

export function ownMoneyPairing(db: Database.Database, kindOf: ReadonlyMap<number, string>): OwnMoneyPairing {
  const rows = db
    .prepare(
      `SELECT m.id, m.account_id, m.from_account_id, m.to_account_id, m.occurred_on, m.amount_minor AS amount, m.flow_kind,
              EXISTS (SELECT 1 FROM flow_links l WHERE l.kind = 'funded_deposit' AND m.flow_id IN (l.flow_id, l.counterpart_flow_id)) AS linked,
              (SELECT e.stated_description FROM flow_evidence e WHERE e.source_table = 'movements' AND e.source_row_id = m.id) AS text
       FROM movements m WHERE m.currency = 'clp' AND m.counter_currency IS NULL AND m.amount_minor <> 0
         AND NOT EXISTS (SELECT 1 FROM flow_income_overrides o WHERE o.flow_id = m.flow_id AND o.is_excluded = 0 AND (o.income_kind IS NOT NULL OR o.force_include = 1))`
    )
    .all() as Row[];
  const kind = (id: number | null): string => (id == null ? "" : (kindOf.get(id) ?? ""));
  const out: OwnMoneyPairing = {};
  const add = (family: string, state: keyof PairingCounts) => {
    out[family] ??= { paired: 0, for_a_person: 0, unpaired: 0 };
    out[family][state]++;
  };

  // A row with no kind is signed; one that states it is a savings account's or a broker's.
  const plain = rows.filter((r) => r.account_id != null && (r.flow_kind == null || r.flow_kind === "deposit" || r.flow_kind === "withdrawal"));
  const signed = (r: Row): number => (r.flow_kind === "withdrawal" ? -Math.abs(r.amount) : r.amount);
  const free = plain.filter((r) => CHECKING.has(kind(r.account_id)) && r.linked === 0);
  const freeByAmount = new Map<number, Row[]>();
  for (const r of free) freeByAmount.set(signed(r), [...(freeByAmount.get(signed(r)) ?? []), r]);
  const mayBe = (r: Row): boolean =>
    (freeByAmount.get(-signed(r)) ?? []).some((line) =>
      kind(r.account_id) === HOUSING_SAVINGS
        ? line.occurred_on.slice(0, 7) === r.occurred_on.slice(0, 7)
        : line.account_id !== r.account_id && Math.abs(daysBetweenIso(line.occurred_on, r.occurred_on)) <= MATCH_WINDOWS.mirror_pair.daysAfter
    );

  const depositRows = new Set(plain.filter((r) => kind(r.account_id) === TERM_DEPOSIT).map((r) => `${r.account_id}|${r.occurred_on}|${r.amount}`));
  for (const r of plain) {
    if (CHECKING.has(kind(r.account_id))) {
      if (r.linked === 1 || r.text == null) continue;
      const own = fixedBankDescriptionPattern(signed(r) < 0 ? "corriente_vista_outflow" : "own_traspaso_inflow").test(r.text);
      if (own) add("between_checking_accounts", mayBe(r) ? "for_a_person" : "unpaired");
      else if (signed(r) < 0 && fixedBankDescriptionPattern("cc_payment").test(r.text)) add("card_payments", "unpaired");
      continue;
    }
    const family = familyOf(kind(r.account_id), signed(r) > 0);
    if (family == null || (kind(r.account_id) === TERM_DEPOSIT && depositRows.has(`${r.account_id}|${r.occurred_on}|${-r.amount}`))) continue;
    add(family, r.linked === 1 ? "paired" : mayBe(r) ? "for_a_person" : "unpaired");
  }
  for (const r of rows) {
    if (r.from_account_id == null || r.to_account_id == null) continue;
    const [from, to] = [kind(r.from_account_id), kind(r.to_account_id)];
    if (CHECKING.has(from) && CHECKING.has(to)) add("between_checking_accounts", "paired");
    else if (CHECKING.has(from) && to === CARD) add("card_payments", "paired");
    else if (CHECKING.has(from) || CHECKING.has(to)) {
      const family = familyOf(CHECKING.has(from) ? to : from, CHECKING.has(from));
      if (family != null) add(family, "paired");
    }
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}
