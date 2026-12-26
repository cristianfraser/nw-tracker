/**
 * The broker-mail family's rules: what a mail no template reads prints, held to the broker's booked
 * movements and open differences. Slices are built by hand; one test cuts a slice from a synthetic
 * `broker_mail_unclassified` row (`<vitest-broker-mail-…>`), dated 2037, far from the Vitest
 * person's movements.
 */
import { afterAll, describe, expect, it } from "vitest";
import { conditionFindingSubmitSchema } from "nw-tracker-contracts/requests/conditionFindings";
import { db } from "../../db.js";
import type { RulesFinding } from "../investigate/rulesDraft.js";
import { MOVED_MONEY_QUESTION, explainBrokerMail, mailFigures, type BrokerMailSlice } from "./brokerMail.js";
import { familyRules } from "./index.js";

const NO_ANSWERS = { answers: [] };
const SUBJECT = "Vendiste 12,5 acciones de Vitest Corp";
const SNIPPET = "Cantidad de acciones 12,5 Precio por acción US $ 80,00 Total US $ 1.000,00 Comisión US $ 0,00 Recibiste US $ 1.000,00";

function slice(over: Partial<BrokerMailSlice> = {}, text: { subject: string; snippet: string | null } = { subject: SUBJECT, snippet: SNIPPET }): BrokerMailSlice {
  return {
    key: "broker-mail:fintual:0123456789abcdef",
    mail: { broker: "fintual", ...text, day: "2037-01-20" },
    figures: mailFigures(`${text.subject} ${text.snippet ?? ""}`),
    movements: [],
    differences: [],
    ...over,
  };
}

function expectValid(r: RulesFinding | null): RulesFinding {
  if (r == null) throw new Error("expected a finding, the rules decided nothing");
  const parsed = conditionFindingSubmitSchema.safeParse({
    ...r.draft,
    condition_key: "broker-mail:fintual:0123456789abcdef",
    episode_message_id: 1,
    basis_message_id: 1,
    answers_seen: r.answers_seen,
    snapshot_at: "2037-01-21T12:00:00.000Z",
    job_id: 1,
  });
  expect(parsed.error?.issues ?? []).toEqual([]);
  return r;
}

describe("the broker mail rules", () => {
  it("reads amounts by currency and share counts, in either number format", () => {
    // Every reading of a printed number is kept: «1.000,00» is one thousand Chilean, nothing US.
    const fintual = mailFigures(`${SUBJECT} ${SNIPPET}`);
    expect(fintual.amounts).toContainEqual({ value: 80, currency: "usd" });
    expect(fintual.amounts).toContainEqual({ value: 1000, currency: "usd" });
    expect(fintual.amounts.every((a) => a.currency === "usd" && a.value > 0)).toBe(true);
    expect(fintual.shares).toContain(12.5);
    const racional = mailFigures("Vendiste Vitest ETF (VTX) Acciones compradas Acciones vendidas 12.40518672 Monto vendido US$6202.59 · CLP 1.234");
    expect(racional.shares).toContain(12.40518672);
    expect(racional.amounts).toContainEqual({ value: 6202.59, currency: "usd" });
    expect(racional.amounts).toContainEqual({ value: 1234, currency: "clp" });
    expect(mailFigures("Nueva función en tu app")).toEqual({ amounts: [], shares: [] });
  });

  it("R1: a figure a booked movement carries is money already in the ledger, still a missing template", () => {
    const r = expectValid(
      explainBrokerMail(
        slice({ movements: [{ id: 9001, occurred_on: "2037-01-21", flow_kind: "stock_sell", amounts: [{ value: 1000, currency: "usd" }], units: [12.5] }] }),
        NO_ANSWERS
      )
    );
    expect(r.draft).toMatchObject({ verdict: "code_bug", confidence: "high" });
    expect(r.draft.summary).toContain("already in the ledger");
    expect(r.draft.options[0]?.code_pointers[0]?.file).toBe("ingest/src/brokers/brokerEmail.ts");
    expect(r.draft.evidence.map((e) => e.ref)).toContain("movements:9001");
  });

  it("R2: a figure equal to an open shares or cash difference is the movement it waits for", () => {
    const shares = expectValid(
      explainBrokerMail(
        slice({ differences: [{ key: "broker-holding:fintual:VTX", kind: "shares", currency: null, symbol: "VTX", diff: 12.5, read_id: 7 }] }),
        NO_ANSWERS
      )
    );
    expect(shares.draft).toMatchObject({ verdict: "code_bug", confidence: "high" });
    expect(shares.draft.summary).toContain("shares difference of VTX");
    const cash = explainBrokerMail(
      slice({ differences: [{ key: "broker-balance:1:usd", kind: "cash", currency: "usd", symbol: null, diff: -1000, read_id: 8 }] }),
      NO_ANSWERS
    );
    expect(cash?.draft.evidence.map((e) => e.ref)).toContain("broker_balance_reads:8");
    // Another currency's difference of the same number is not this mail's.
    expect(
      explainBrokerMail(slice({ differences: [{ key: "broker-balance:2:clp", kind: "cash", currency: "clp", symbol: null, diff: -1000, read_id: 9 }] }), NO_ANSWERS)
        ?.draft.verdict
    ).toBe("unknown");
  });

  it("R3: a mail that prints no figure is a by-hand resolve", () => {
    const r = expectValid(explainBrokerMail(slice({}, { subject: "Una novedad para ti", snippet: "Conoce lo nuevo de tu app" }), NO_ANSWERS));
    expect(r.draft.verdict).toBe("data_fix");
    expect(r.draft.options[0]).toMatchObject({ label: "Resolve it: it moves nothing", actions: [], pattern: null });
    expect(explainBrokerMail(slice({}, { subject: "Una novedad para ti", snippet: null }), NO_ANSWERS)?.draft.confidence).toBe("low");
  });

  it("R4: figures nothing carries ask once whether it moved money", () => {
    const r = expectValid(explainBrokerMail(slice(), NO_ANSWERS));
    expect(r.draft.verdict).toBe("unknown");
    expect(r.draft.questions[0]?.text).toBe(MOVED_MONEY_QUESTION);
    const answered = { answers: [{ id: 1, finding_id: 1, question_id: "q1", answer: "no", question: MOVED_MONEY_QUESTION }] };
    expect(explainBrokerMail(slice(), answered)).toBeNull();
  });
});

describe("the broker mail slice", () => {
  const KEY = "broker-mail:fintual:vitest00000000a";
  afterAll(() => {
    db.prepare(`DELETE FROM broker_mail_unclassified WHERE condition_key = ?`).run(KEY);
  });

  it("is cut from the stored mail, its preview included; a key not on file throws", () => {
    db.prepare(
      `INSERT INTO broker_mail_unclassified (condition_key, broker, message_id, subject, snippet, occurred_at) VALUES (?, 'fintual', ?, ?, ?, ?)`
    ).run(KEY, "<vitest-broker-mail-a>", SUBJECT, SNIPPET, "2037-01-20T14:35:00.000Z");
    const r = familyRules(KEY, 30, { ...NO_ANSWERS, now: new Date(), listed: {} }).rules;
    expect(r?.draft.verdict).toBe("unknown");
    expect(r?.draft.summary).toContain("1000 usd");
    expect(() => familyRules("broker-mail:fintual:vitest00000000b", 30, { ...NO_ANSWERS, now: new Date(), listed: {} })).toThrow(/no row/);
  });
});
