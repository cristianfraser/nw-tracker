/**
 * The investigation library on synthetic fixtures (docs/condition-triage-plan.md §2.3–§2.4, §3.1):
 * the slice of a broker-holding condition, the coded rule that books a listed movement the ledger
 * lacks (proved through `proveOption`, a buy and a sell), the reproduction planted with invented
 * values and verified by its signature, the leak check, and the model's answer mapped back.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { brokerBalancesKind, brokerHoldingsKind } from "nw-tracker-contracts";
import { conditionFindingSubmitSchema } from "nw-tracker-contracts/requests/conditionFindings";
import { applyBrokerBalances, brokerBalanceConditionKey, brokerCashLedgerBalance } from "../../brokerBalances.js";
import { applyBrokerHoldings, brokerHoldingConditionKey } from "../../brokerHoldings.js";
import { db } from "../../db.js";
import { insertMovement } from "../../movementWrites.js";
import { proveOption } from "../apply.js";
import { recordBrokerListCompare, type BrokerListProblem } from "../brokerListCompares.js";
import { scrubAnswers, scrubText, withoutAnswered } from "./answers.js";
import { buildTriageBundle, sliceRefs } from "./bundle.js";
import { explainSlice, rulesFinding } from "./explain.js";
import { rulesTriage } from "./rulesTriage.js";
import { plantedLeaks } from "./leakCheck.js";
import { clipText, mapFinding, ModelAnswerRefused, resolveText } from "./mapBack.js";
import type { ModelFinding } from "./modelAnswer.js";
import { verdictSignature } from "./signature.js";
import { cutSlice, synthesizeSlice } from "../families/index.js";
import { verifyReproduction } from "./synthesize.js";
import { APP_EVIDENCE } from "../../flows/movementEvidence.js";

const PREFIX = "vitest triage investigate";
const READ_DAY = "2097-03-31";
let wallet = 0;
const accounts: number[] = [];
let compareFloor = 0;
let minute = 0;

function account(slug: string, name: string, ticker: string | null = null): number {
  const group = db.prepare(`SELECT id FROM asset_groups WHERE slug = ?`).get(slug) as { id: number };
  const id = Number(
    db
      .prepare(
        `INSERT INTO accounts (asset_group_id, name, exclude_from_group_totals, created_at, import_key, equity_ticker) VALUES (?, ?, 0, datetime('now'), ?, ?)`
      )
      .run(group.id, `${PREFIX} ${name}`, `vitest:triage-investigate|${name}`, ticker).lastInsertRowid
  );
  accounts.push(id);
  return id;
}

function read(ticker: string, shares: string): void {
  minute += 1;
  const at = `${READ_DAY}T12:${String(minute).padStart(2, "0")}:00-03:00`;
  applyBrokerHoldings(brokerHoldingsKind.payload.parse({ broker: "fintual", read_at: at, holdings: [{ symbol: ticker, shares }] }), "vitest-triage-investigate");
}

function listedMissing(ticker: string, kind: "buy" | "sell", units: number, day: string): BrokerListProblem {
  return {
    kind: "listed_missing",
    movement_id: null,
    listed: {
      list_id: `vitest-list-${ticker}-${kind}`,
      occurred_on: day,
      occurred_at: `${day}T15:00:00Z`,
      kind,
      ticker,
      amount: 41.37,
      currency: "usd",
      units,
      counter_amount: null,
      counter_currency: null,
      title: `${kind} ${ticker} listed`,
    },
    why: "not in the ledger",
    booked_units: null,
    gate: "shares",
  };
}

beforeAll(() => {
  compareFloor = (db.prepare(`SELECT COALESCE(MAX(id), 0) AS id FROM broker_list_compares`).get() as { id: number }).id;
  wallet = account("cash_eqs__cash_savings__broker_usd__usd", "USD");
  db.prepare(`INSERT INTO account_roles (account_id, role, param) VALUES (?, 'broker_cash', 'fintual|usd')`).run(wallet);
});

afterAll(() => {
  const ids = db.prepare(`SELECT id FROM accounts WHERE name LIKE ? OR name LIKE 'triage synthetic %'`).all(`${PREFIX}%`) as { id: number }[];
  const all = ids.map((r) => r.id);
  const ph = all.map(() => "?").join(", ");
  db.prepare(`DELETE FROM app_messages WHERE condition_key LIKE 'broker-holding:fintual:ZZI%' OR condition_key LIKE 'broker-holding:fintual:ZQ%'`).run();
  db.prepare(`DELETE FROM app_messages WHERE condition_key = ?`).run(brokerBalanceConditionKey(wallet, "usd")); // convention-ok: the Fintual wallet is the broker's dollar account
  db.prepare(`DELETE FROM broker_holding_reads WHERE source_ref IN ('vitest-triage-investigate', 'triage-synthetic')`).run();
  db.prepare(`DELETE FROM broker_balance_reads WHERE source_ref = 'vitest-triage-investigate'`).run();
  db.prepare(`DELETE FROM broker_list_compares WHERE id > ?`).run(compareFloor);
  db.prepare(`DELETE FROM movements WHERE from_account_id IN (${ph}) OR to_account_id IN (${ph}) OR account_id IN (${ph})`).run(...all, ...all, ...all);
  db.prepare(`DELETE FROM account_roles WHERE account_id IN (${ph})`).run(...all);
  db.prepare(`DELETE FROM accounts WHERE id IN (${ph})`).run(...all);
});

function balanceRead(cash: number): void {
  minute += 1;
  const at = `${READ_DAY}T12:${String(minute).padStart(2, "0")}:00-03:00`;
  applyBrokerBalances(
    brokerBalancesKind.payload.parse({ broker: "fintual", read_at: at, balances: [{ currency: "usd", cash, stated: {}, stated_at: null }] }), // convention-ok: the Fintual wallet is the broker's dollar account
    "vitest-triage-investigate"
  );
}

function listedCash(kind: "interest" | "withdrawal", amount: number, day: string): BrokerListProblem {
  return {
    kind: "listed_missing",
    movement_id: null,
    listed: {
      list_id: `vitest-list-cash-${kind}`,
      occurred_on: day,
      occurred_at: `${day}T15:00:00Z`,
      kind,
      ticker: null,
      amount,
      currency: "usd", // convention-ok: the Fintual wallet is the broker's dollar account
      units: null,
      counter_amount: null,
      counter_currency: null,
      title: `${kind} listed`,
    },
    why: "not in the ledger",
    booked_units: null,
    gate: "cash",
  };
}

describe("the broker.listed_missing rule on the wallet's balance", () => {
  it("books listed interest and proves it; leaves a listed withdrawal (not booked from the list) alone", () => {
    const key = brokerBalanceConditionKey(wallet, "usd"); // convention-ok: the Fintual wallet is the broker's dollar account
    insertMovement({ accountId: wallet, amount: 500, currency: "usd", occurredOn: "2097-03-01", flowKind: "deposit", evidence: APP_EVIDENCE }); // convention-ok: the Fintual wallet is the broker's dollar account
    // The broker holds 1.83 more than the ledger: one listed interest payment it lacks.
    const brokerCash = brokerCashLedgerBalance(wallet, "usd", READ_DAY) + 1.83; // convention-ok: the Fintual wallet is the broker's dollar account
    balanceRead(brokerCash);
    balanceRead(brokerCash);
    recordBrokerListCompare({ broker: "fintual", readAt: `${READ_DAY}T15:58:00-03:00`, list: null, problems: [listedCash("interest", 1.83, "2097-03-25")], written: 0 });

    const slice = cutSlice(key, 30);
    expect(slice.family).toBe("broker-balance:");
    const explanation = explainSlice(slice);
    expect(explanation.class).toBe("listed_missing");
    const draft = rulesFinding(slice, explanation, { fintual: { broker: "fintual", wallet, pesoBalance: null } })?.draft;
    const option = draft?.options[0];
    if (option == null) throw new Error("no option");
    expect(option.actions[0]).toMatchObject({ account_id: wallet, body: { flow_kind: "savings_earnings", note: expect.not.stringContaining("import:") } });
    expect(draft?.summary).toMatch(/^Fintual's list has an interest on 2097-03-25/);
    // A broker whose list the rules do not book from (none named for it) gets no rule.
    expect(rulesFinding(slice, explanation, {})).toBeNull();
    const proved = proveOption(key, option);
    expect(proved.refusal).toBeNull();
    expect(proved.proof?.within_tolerance).toBe(true);

    // A listed withdrawal of the same size explains it too, but the list's import never books one.
    const withdrawn = { ...slice, list_problems: slice.list_problems.map((p) => ({ ...p, problem: listedCash("withdrawal", 1.83, "2097-03-25") })) };
    const flipped = { ...withdrawn, diff: 1.83 };
    expect(explainSlice(flipped).class).toBe("listed_missing");
    expect(rulesFinding(flipped, explainSlice(flipped), { fintual: { broker: "fintual", wallet, pesoBalance: null } })).toBeNull();
  });
});

describe("the listed_missing rule on IBKR", () => {
  it("books IBKR's listed interest on its own cash account, under its own list's note", () => {
    const ibkr = account("cash_eqs__cash_savings__broker_usd__usd", "IBKR USD");
    db.prepare(`INSERT INTO account_roles (account_id, role, param) VALUES (?, 'broker_cash', 'ibkr|usd')`).run(ibkr);
    insertMovement({ accountId: ibkr, amount: 200, currency: "usd", occurredOn: "2097-03-01", flowKind: "deposit", evidence: APP_EVIDENCE }); // convention-ok: IBKR's cash account is in dollars
    const stated = brokerCashLedgerBalance(ibkr, "usd", READ_DAY) + 4.12; // convention-ok: IBKR's cash account is in dollars
    for (let i = 0; i < 2; i++) {
      minute += 1;
      const at = `${READ_DAY}T12:${String(minute).padStart(2, "0")}:00-03:00`;
      applyBrokerBalances(
        brokerBalancesKind.payload.parse({ broker: "ibkr", read_at: at, balances: [{ currency: "usd", cash: stated, stated: {}, stated_at: null }] }), // convention-ok: IBKR's cash account is in dollars
        "vitest-triage-investigate"
      );
    }
    const base = listedCash("interest", 4.12, "2097-03-26");
    if (base.listed == null) throw new Error("listedCash lists a movement");
    const problem: BrokerListProblem = { ...base, listed: { ...base.listed, list_id: "vitest-ibkr-interest" } };
    recordBrokerListCompare({ broker: "ibkr", readAt: `${READ_DAY}T12:59:00-03:00`, list: null, problems: [problem], written: 0 });
    const key = brokerBalanceConditionKey(ibkr, "usd"); // convention-ok: IBKR's cash account is in dollars

    const r = rulesTriage(key, 30, new Date(`${READ_DAY}T15:00:00-03:00`));
    db.prepare(`DELETE FROM app_messages WHERE condition_key = ?`).run(key);
    expect(r.draft?.verdict).toBe("data_fix");
    expect(r.draft?.summary).toMatch(/^IBKR's list has an interest on 2097-03-26/);
    const option = r.draft?.options[0];
    expect(option?.actions[0]).toMatchObject({
      account_id: ibkr,
      body: { flow_kind: "savings_earnings", note: expect.not.stringContaining("import:") },
    });
    expect(option?.proof?.within_tolerance).toBe(true);
  });
});

describe("the broker.listed_missing rule", () => {
  it.each([
    { kind: "buy" as const, ticker: "ZZIB", booked: 2.5, stated: "3.75", units: 1.25 },
    { kind: "sell" as const, ticker: "ZZIS", booked: 2.5, stated: "1.75", units: 0.75 },
  ])("books the listed $kind the ledger lacks, as the list's import would, and the proof closes it", ({ kind, ticker, booked, stated, units }) => {
    const stock = account("brokerage_acciones__spy", ticker, ticker);
    insertMovement({ fromAccountId: wallet, toAccountId: stock, amount: 80, currency: "usd", occurredOn: "2097-03-02", unitsDelta: booked, flowKind: "stock_buy", evidence: APP_EVIDENCE });
    read(ticker, String(booked));
    read(ticker, stated);
    read(ticker, stated);
    recordBrokerListCompare({ broker: "fintual", readAt: `${READ_DAY}T15:59:00-03:00`, list: null, problems: [listedMissing(ticker, kind, units, "2097-03-20")], written: 0 });
    const key = brokerHoldingConditionKey("fintual", ticker);

    const slice = cutSlice(key, 30);
    expect(slice.family).toBe("broker-holding:");
    expect(slice.diff).toBeCloseTo(booked - Number(stated), 9);
    expect(slice.movements.map((m) => m.effect)).toEqual([booked]);
    expect(slice.list_problems).toHaveLength(1);

    const explanation = explainSlice(slice);
    expect(explanation.class).toBe("listed_missing");
    const draft = rulesFinding(slice, explanation, { fintual: { broker: "fintual", wallet, pesoBalance: null } })?.draft;
    expect(draft?.model).toBe("rules");
    expect(draft?.disclosure).toBe("none");
    const option = draft?.options[0];
    if (option == null) throw new Error("no option");
    expect(option.pattern).toBe("broker.listed_missing");
    const first = option.actions[0];
    if (first?.kind !== "movement_create") throw new Error("not a movement action");
    expect(first.body).toMatchObject({ counterpart_account_id: wallet, counterpart_role: kind === "buy" ? "from" : "to", flow_kind: `stock_${kind}` });

    const proved = proveOption(key, option);
    expect(proved.refusal).toBeNull();
    expect(proved.proof?.within_tolerance).toBe(true);
    // Rolled back: the ledger still lacks it.
    expect(cutSlice(key, 30).diff).toBeCloseTo(slice.diff, 9);
  });
});

describe("a trade from before a split", () => {
  const TICKER = "ZZISP";
  const EX = "2097-03-20";
  afterAll(() => db.prepare(`DELETE FROM equity_splits WHERE ticker = ?`).run(TICKER));

  it("is sized by the read in the shares it became: the listed purchase closes the difference, and its reproduction does too", () => {
    const stock = account("brokerage_acciones__spy", TICKER, TICKER);
    db.prepare(`INSERT INTO equity_splits (ticker, ex_date, numerator, denominator, source, recorded_at) VALUES (?, ?, 3, 1, 'manual', '2097-03-20T12:00:00Z')`).run(TICKER, EX);
    insertMovement({ fromAccountId: wallet, toAccountId: stock, amount: 80, currency: "usd", occurredOn: "2097-03-10", unitsDelta: 2.5, flowKind: "stock_buy", evidence: APP_EVIDENCE });
    read(TICKER, "7.5");
    read(TICKER, "11.25");
    read(TICKER, "11.25");
    recordBrokerListCompare({ broker: "fintual", readAt: `${READ_DAY}T15:59:00-03:00`, list: null, problems: [listedMissing(TICKER, "buy", 1.25, "2097-03-12")], written: 0 });
    const key = brokerHoldingConditionKey("fintual", TICKER);
    const slice = cutSlice(key, 30);
    expect(slice.diff).toBeCloseTo(-3.75, 9);
    const explanation = explainSlice(slice);
    expect(explanation.class).toBe("listed_missing");
    const option = rulesFinding(slice, explanation, { fintual: { broker: "fintual", wallet, pesoBalance: null } })?.draft.options[0];
    if (option == null) throw new Error("no option");
    expect(proveOption(key, option)).toMatchObject({ refusal: null, proof: { within_tolerance: true } });
    expect(verifyReproduction(slice, synthesizeSlice(slice, 1), cutSlice)).toMatchObject({ reproduced: true, differs_in: [] });
  });
});

describe("the synthetic reproduction", () => {
  it("plants a doubled buy with invented values, reproduces the signature and leaks nothing", () => {
    const ticker = "ZZIR";
    const stock = account("brokerage_acciones__spy", ticker, ticker);
    insertMovement({ fromAccountId: wallet, toAccountId: stock, amount: 52.4, currency: "usd", occurredOn: "2097-03-03", unitsDelta: 1.5, flowKind: "stock_buy", evidence: APP_EVIDENCE });
    read(ticker, "1.5");
    insertMovement({ fromAccountId: wallet, toAccountId: stock, amount: 33.1, currency: "usd", occurredOn: "2097-03-24", unitsDelta: 0.875, flowKind: "stock_buy", evidence: APP_EVIDENCE });
    insertMovement({ fromAccountId: wallet, toAccountId: stock, amount: 33.1, currency: "usd", occurredOn: "2097-03-25", unitsDelta: 0.875, flowKind: "stock_buy", evidence: APP_EVIDENCE });
    read(ticker, "2.375");
    read(ticker, "2.375");
    const key = brokerHoldingConditionKey("fintual", ticker);
    const real = cutSlice(key, 30);
    expect(explainSlice(real).class).toBe("ledger_movement");

    const synthesis = synthesizeSlice(real, 1);
    expect(synthesis.key).not.toBe(key);
    expect(Math.abs(synthesis.shift_days % 7)).toBe(0);
    const verified = verifyReproduction(real, synthesis, cutSlice);
    expect(verified.differs_in).toEqual([]);
    expect(verified.reproduced).toBe(true);
    const synthetic = verified.synthetic;
    if (synthetic == null) throw new Error("no synthetic slice");
    // The broker wallet is the database's own (here the fixture's, in production the synthetic person's).
    const heldByBase = (t: string) => t === `${PREFIX} USD`;
    expect(plantedLeaks(real, synthetic, heldByBase)).toEqual([]);
    // A slice compared with itself leaks every value: the check sees what it should.
    expect(plantedLeaks(real, real, heldByBase)).toEqual(expect.arrayContaining([`text «${ticker}»`, "day 2097-03-24", "figure 0.875"]));

    // The user's answers, scrubbed for the prompt: the slice's figures and names become references,
    // its days move with the reproduction; a figure the slice does not explain leaves the answer out.
    expect(scrubText(`The 33,1 ${ticker} buy of 2097-03-25 is the same as the one of 2097-03-24`, real, -14)).toEqual({
      text: "The {M2} {A2} buy of 2097-03-11 is the same as the one of 2097-03-10",
    });
    expect(scrubText("I bought 2 times, once only on my side", real, -14)).toEqual({ text: "I bought 2 times, once only on my side" });
    expect(scrubText("my balance there was 1.234,56", real, -14)).toEqual({ dropped: expect.stringContaining("figure") });
    expect(scrubText(`see «${PREFIX} USD»`, real, -14)).toEqual({ text: "see «{A1}»" });
    const shown = scrubAnswers(
      [
        { id: 1, finding_id: 9, question_id: "q1", answer: "Twice", question: `Did you buy ${ticker} twice?` },
        { id: 2, finding_id: null, question_id: null, answer: "account 555123", question: null },
      ],
      real,
      -14
    );
    expect(shown).toEqual([
      { id: 1, question: "Did you buy {A2} twice?", answer: "Twice" },
      { id: 2, dropped: expect.stringContaining("figure") },
    ]);
    const asked = [{ text: `Did you buy  ${ticker} twice?` }, { text: "Was the second one cancelled?" }];
    expect(withoutAnswered(asked, [{ id: 1, finding_id: 9, question_id: "q1", answer: "Twice", question: `did you buy ${ticker} twice?` }])).toEqual([
      { text: "Was the second one cancelled?" },
    ]);

    const bundle = buildTriageBundle(synthetic, explainSlice(synthetic), verdictSignature(synthetic, explainSlice(synthetic)), "repro-1.db");
    expect(bundle.hypotheses.explaining_ledger).toEqual(["M2", "M3"]);
    expect(JSON.stringify(bundle)).not.toContain(ticker);

    const answer: ModelFinding = {
      verdict: "unknown",
      confidence: "medium",
      summary: "{M2} and {M3} look like one purchase booked twice; the broker counts it once.",
      evidence: [
        { kind: "row", ref: "M3", note: "Same amount and shares as {M2}, a day later." },
        { kind: "read", ref: "diff", note: "The difference equals one of them." },
      ],
      options: [],
      questions: [{ id: "q1", text: "Did you buy twice on those days?", choices: ["Once", "Twice"], blocks: true }],
      missing_evidence: null,
      expect_by_days: null,
    };
    const draft = mapFinding(answer, {
      real,
      fintual: { broker: "fintual", wallet, pesoBalance: null },
      reproduction: { seed: 1, real_signature: verified.real_signature, synthetic_signature: verified.synthetic_signature, differs_in: [], widened: false },
      model: "opus",
    });
    const realRefs = sliceRefs(real);
    expect(draft.evidence[0]?.ref).toBe(`movements:${realRefs.find((r) => r.ref === "M3")?.id}`);
    expect(draft.summary).toContain("2097-03-24");
    const parsed = conditionFindingSubmitSchema.safeParse({
      ...draft,
      condition_key: key,
      episode_message_id: 1,
      basis_message_id: 1,
      job_id: 1,
      snapshot_at: new Date().toISOString(),
      answers_seen: [],
    });
    expect(parsed.success).toBe(true);

    // A question the model asked is stored written out on the real rows; its answer reaches the next
    // prompt with the question back in the model's references, ids and amounts included.
    const modelQuestion = { id: "q1" as const, text: "Was {M3} the same purchase as the {M2}, on {A1}?", choices: ["Once", "Twice"], blocks: true };
    const stored = mapFinding({ ...answer, questions: [modelQuestion] }, {
      real,
      fintual: { broker: "fintual", wallet, pesoBalance: null },
      reproduction: null,
      model: "opus",
    }).questions[0];
    if (stored == null) throw new Error("no mapped question");
    expect(stored.text).toMatch(/movement \d+/);
    expect(scrubAnswers([{ id: 3, finding_id: 9, question_id: "q1", answer: "Once", question: stored.text }], real, -14)).toEqual([
      { id: 3, question: "Was {M3} the same purchase as {M2}, on {A1}?", answer: "Once" },
    ]);
    // A question opening with a reference is stored capitalised, and still scrubs back.
    const opening = mapFinding({ ...answer, questions: [{ ...modelQuestion, text: "{M3} and {M2}: one purchase?" }] }, {
      real,
      fintual: { broker: "fintual", wallet, pesoBalance: null },
      reproduction: null,
      model: "opus",
    }).questions[0];
    if (opening == null) throw new Error("no mapped question");
    expect(opening.text).toMatch(/^[A-Z]/);
    expect(scrubAnswers([{ id: 4, finding_id: 9, question_id: "q1", answer: "Once", question: opening.text }], real, -14)).toEqual([
      { id: 4, question: "{M3} and {M2}: one purchase?", answer: "Once" },
    ]);
  });
});

describe("the model's texts", () => {
  it.each([
    ["{M1} was booked twice", true],
    ["the buy of 3 shares", false],
    ["{M1} for 2097", false],
  ])("«%s» passes: %s", (text, ok) => {
    const run = () => resolveText(text, (ref) => `<${ref}>`, "summary");
    if (ok) expect(run()).toBe("<M1> was booked twice");
    else expect(run).toThrow(ModelAnswerRefused);
  });
});

describe("the finding's texts read as sentences", () => {
  it("keeps one «the» before a description that opens with its own", () => {
    const describe = (ref: string) => (ref === "M1" ? "the movement of the day" : "«Checking»");
    expect(resolveText("The {M1} and the {A1}, then {M1}", describe, "summary")).toBe("The movement of the day and the «Checking», then the movement of the day");
    expect(resolveText("{M1} came first. {M1} again", describe, "summary")).toBe("The movement of the day came first. The movement of the day again");
  });

  it("clips at a word and says so", () => {
    expect(clipText("short", 10)).toBe("short");
    expect(clipText("one two three four", 12)).toBe("one two…");
    expect(clipText("one two three four", 12).length).toBeLessThanOrEqual(12);
  });
});
