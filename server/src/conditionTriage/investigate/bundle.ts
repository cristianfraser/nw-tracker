/**
 * The model's bundle (docs/condition-triage-plan.md §2.2–§2.3, §3.1): a verified reproduction's slice
 * with every row named by a reference — A1… accounts, M1… movements in date order, R1… reads oldest
 * first, L1… the list's problems, `diff` the judge's difference. The model answers in references;
 * `mapBack.ts` turns them into the real rows by the same positions in the real slice (a verified
 * reproduction has the same shape, which its signature asserts). Pure.
 */
import type { Explanation } from "./explain.js";
import type { VerdictSignature } from "./signature.js";
import { readTable } from "./sliceShape.js";
import type { ConditionSlice } from "./slice.js";

export type SliceRef = { ref: string; table: string; id: number; describe: string };

/** How a finding about the real slice writes `{diff}`. */
export function diffDescription(slice: ConditionSlice): string {
  return `the difference (${slice.diff})`;
}

/** Every reference of a slice, in the bundle's order. Built the same way from the real slice and its reproduction. */
export function sliceRefs(slice: ConditionSlice): SliceRef[] {
  const reads = readTable(slice);
  return [
    ...slice.accounts.map((a, i) => ({ ref: `A${i + 1}`, table: "accounts", id: a.id, describe: `«${a.name}» (account ${a.id})` })),
    ...slice.movements.map((m, i) => ({
      ref: `M${i + 1}`,
      table: "movements",
      id: m.id,
      describe: `the ${m.flow_kind ?? "movement"} of ${m.occurred_on} (movement ${m.id}, ${m.effect})`,
    })),
    ...slice.reads.map((r, i) => ({ ref: `R${i + 1}`, table: reads, id: r.id, describe: `the read of ${r.day}` })),
    ...slice.list_problems.map((p, i) => ({
      ref: `L${i + 1}`,
      table: "broker_list_compares",
      id: p.compare_id,
      describe: `the list's ${p.problem.kind} ${p.problem.listed == null ? "" : `${p.problem.listed.kind} of ${p.problem.listed.occurred_on} `}(compare ${p.compare_id})`,
    })),
  ];
}

export type TriageBundle = {
  /** The reproduction's file name, the one database the model's SQL tool opens. */
  database: string;
  condition: { family: string; key: string; judge: string };
  diff: number;
  tolerance: number;
  window: { since: string; days: number };
  accounts: { ref: string; id: number; role: string; name: string; ticker: string | null; group: string }[];
  movements: (Record<string, unknown> & { ref: string })[];
  reads: (Record<string, unknown> & { ref: string })[];
  list_problems: (Record<string, unknown> & { ref: string })[];
  hypotheses: { class: string; explaining_listed: string[]; explaining_ledger: string[] };
  signature: VerdictSignature;
};

const JUDGES = {
  "broker-holding:":
    "diff = the shares the ledger holds of the symbol at the broker on the newest read's Chile day (trades against the broker's dollar cash account, splits scaling them) minus the shares the broker stated; within tolerance it agrees.",
  "broker-balance:": "diff = the cash account's ledger balance in its currency on the newest read's Chile day minus the cash the broker stated.",
  "bank-balance:":
    "diff = the bank account's ledger balance in its currency on the newest read's Chile day (a movement dated that day counts) minus the balance the bank stated at that login; equal to the coin, else a mismatch.",
  "bank-cupo:":
    "diff = what the app says the card owes in the currency on the newest read's Chile day (the latest closed bill, the plan cuotas no close has billed, every later line: charges positive, payments and credits negative) minus the bank's «cupo utilizado»; equal to the coin is ok; a feed stating another close than the app's is indeterminate. Movements are the open cycle's lines in the currency.",
} satisfies Record<ConditionSlice["family"], string>;

/** The bundle of a reproduced slice (the synthetic one: it is what leaves the machine). */
export function buildTriageBundle(synthetic: ConditionSlice, explanation: Explanation, signature: VerdictSignature, database: string): TriageBundle {
  const refs = sliceRefs(synthetic);
  const refOf = (table: string, id: number) => refs.find((r) => r.table === table && r.id === id)?.ref ?? null;
  const accountRef = (role: string | null) => (role == null ? null : (refs[synthetic.accounts.findIndex((a) => a.role === role)]?.ref ?? null));
  const judge = JUDGES[synthetic.family];
  return {
    database,
    condition: { family: synthetic.family, key: synthetic.key, judge },
    diff: synthetic.diff,
    tolerance: synthetic.tolerance,
    window: { since: synthetic.since, days: synthetic.window_days },
    accounts: synthetic.accounts.map((a, i) => ({ ref: `A${i + 1}`, id: a.id, role: a.role, name: a.name, ticker: a.ticker, group: a.group_slug })),
    movements: synthetic.movements.map((m, i) => ({
      ref: `M${i + 1}`,
      id: m.id,
      occurred_on: m.occurred_on,
      flow_kind: m.flow_kind,
      effect: m.effect,
      amount: m.amount,
      currency: m.currency,
      units_delta: m.units_delta,
      from: accountRef(m.from_role),
      to: accountRef(m.to_role),
      account: accountRef(m.account_role),
    })),
    reads: synthetic.reads.map((r, i) => ({ ref: `R${i + 1}`, ...r })),
    list_problems: synthetic.list_problems.map((p, i) => ({ ref: `L${i + 1}`, compare_id: p.compare_id, read_at: p.read_at, ...p.problem })),
    hypotheses: {
      class: explanation.class,
      explaining_listed: explanation.missing.map((p) => `L${synthetic.list_problems.indexOf(p) + 1}`),
      explaining_ledger: explanation.matching_movements.map((m) => refOf("movements", m.id) ?? "?"),
    },
    signature,
  };
}
