/**
 * The `reminder:` family's coded rules on synthetic slices: facts the brokers' files state become
 * actions you approve, the rest a by-hand option, a clear year nothing to fix.
 */
import { describe, expect, it } from "vitest";
import type { Dj1929Payload } from "nw-tracker-contracts/dto";
import { conditionFindingSubmitSchema } from "nw-tracker-contracts/requests/conditionFindings";
import type { ReminderRow } from "../../reminders.js";
import { explainReminder, type Dj1929ReminderSlice } from "./reminder.js";

const reminder: ReminderRow = {
  id: 7,
  due_on: "2036-04-01",
  title: "Tax season",
  body: "Go over the review.",
  check_kind: "dj1929",
  check_param: "2036",
  resolve: "by_hand",
  created_at: "2036-01-01T00:00:00.000Z",
  raised_at: "2036-04-01T12:00:00.000Z",
  outcome: "raised",
  check_state: null,
};

function payload(p: Partial<Dj1929Payload>): Dj1929Payload {
  return {
    tax_year: 2036,
    income_year: 2035,
    provisional: false,
    year_end_observado_substitution: null,
    status: "built",
    reason: null,
    problems: [],
    valued_on: "2035-12-31",
    year_end_observado: 900,
    rows: [],
    totals: null,
    brokers: [],
    ...p,
  };
}

function slice(p: Dj1929Payload, extra: Partial<NonNullable<Dj1929ReminderSlice["check"]>> = {}): Dj1929ReminderSlice {
  return {
    reminder,
    check: { tax_year: 2036, payload: p, file_rows: [], tickers_by_tax_id: {}, payers_on_file: {}, issuers_on_file: {}, ...extra },
  };
}

/** The finding as the worker would post it, held to the contract. */
function valid(d: ReturnType<typeof explainReminder>["draft"]): void {
  const r = conditionFindingSubmitSchema.safeParse({
    ...d,
    condition_key: "reminder:7",
    episode_message_id: 1,
    basis_message_id: 1,
    answers_seen: [],
    snapshot_at: "2036-04-01T12:00:00.000Z",
    job_id: 1,
  });
  expect(r.success, r.success ? "" : JSON.stringify(r.error.issues)).toBe(true);
}

describe("explainReminder", () => {
  it("turns facts the files state into actions, guarded by what is on file, and the rest into a by-hand option", () => {
    const p = payload({
      status: "blocked",
      problems: [
        { code: "interest_payer_missing", tickers: ["broker:zzbroker", "bank:zzbank"] },
        { code: "issuer_missing", tickers: ["ZZA", "ZZB"] },
        { code: "isin_missing", tickers: ["ZZC"] },
      ],
    });
    const f = explainReminder(
      slice(p, {
        file_rows: [
          { broker: "zzbroker", file_id: 1, operation: 11, name: "ZZ Clearing LLC", tax_id: "12-3456789", country: "US", domicile: null, city: null },
          { broker: "zzbroker", file_id: 1, operation: 10, name: "ZZ A Fund", tax_id: "000000AA1", country: "US", domicile: "1 Example Plaza", city: "Boston" },
        ],
        tickers_by_tax_id: { "000000AA1": ["ZZA"] },
        payers_on_file: { "broker:zzbroker": null, "bank:zzbank": null },
        issuers_on_file: { ZZA: null, ZZB: null },
      })
    ).draft;
    valid(f);
    expect(f.verdict).toBe("data_fix");
    expect(f.options.map((o) => [o.id, o.pattern, o.actions.length])).toEqual([
      ["a", "dj1929.interest_payer_from_file", 1],
      ["b", "dj1929.issuer_from_file", 1],
      ["c", null, 0],
    ]);
    expect(f.options[0]?.actions[0]).toEqual({
      kind: "dj1929_interest_payer_set",
      tax_year: 2036,
      payer_key: "broker:zzbroker",
      value: { name: "ZZ Clearing LLC", tax_id: "12-3456789", country: "US" },
      expect_current: null,
    });
    expect(f.options[1]?.actions[0]).toMatchObject({ kind: "instrument_issuer_set", ticker: "ZZA", value: { domicile: "1 Example Plaza", city: "Boston" } });
    const byHand = f.options[2]?.why ?? "";
    expect(byHand).toContain("interest_payer_missing (bank:zzbank)");
    expect(byHand).toContain("issuer_missing (ZZB)");
    expect(byHand).toContain("isin_missing (ZZC): npm run instrument:set-isin");
    expect(byHand).not.toContain("broker:zzbroker");
  });

  it("offers only the by-hand option when no file states a missing fact, and names a differing file", () => {
    const p = payload({
      problems: [],
      brokers: [{ broker: "zzbroker", file_name: "f.csv", received_at: "2036-03-30", status: "differs", rate: null, price_date: null, rows: [] }],
    });
    const f = explainReminder(slice(p)).draft;
    valid(f);
    expect(f.verdict).toBe("data_fix");
    expect(f.options).toHaveLength(1);
    expect(f.options[0]?.why).toContain("zzbroker's file differs");
  });

  it("finds nothing to fix in a clear year, an open one or a year with no reminder check", () => {
    for (const s of [
      slice(payload({})),
      slice(payload({ provisional: true })),
      slice(payload({ status: "not_required", reason: "nonresident" })),
      { reminder: { ...reminder, check_kind: null, check_param: null }, check: null },
    ]) {
      const f = explainReminder(s).draft;
      valid(f);
      expect(f.verdict).toBe("unknown");
      expect(f.missing_evidence).not.toBeNull();
    }
  });
});
