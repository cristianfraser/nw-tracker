import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { bankAccountBalancesKind, bankAccountMovementsKind, cardStatementKind, cardUnbilledMovementsKind } from "nw-tracker-contracts";
import { liderCardFeedPayload, type LiderCardFeedFile } from "../lider/cardFeed.js";
import { santanderAccountBalances, santanderCardFeedPayload, type SantanderMovementsFile } from "../santander/cardFeed.js";
import { santanderUsdMovementsPayload } from "../santander/checkingUsdFeed.js";
import { assembleSantanderStatementBatch, parseSantanderStatementBody, statementGroupPayload } from "../santander/statementJson.js";
import { isRecord } from "./scrubEngine.js";

// Replays the scrubbed fixtures (`npm run scrub:capture`, one per kind from the newest real
// capture) through the real decoders and the contracts. No stored expected payloads: the
// assertions are the identities the decoders and the server rely on.

const SRC = path.resolve(import.meta.dirname, "..");
const fixture = (rel: string): unknown => {
  // json-ok: a synthetic fixture this suite wrote; every field is read through the decoders below
  return JSON.parse(fs.readFileSync(path.join(SRC, rel), "utf8")) as unknown;
};

function obj(v: unknown): Record<string, unknown> {
  if (!isRecord(v)) throw new Error("not an object");
  return v;
}

function arr(v: unknown): unknown[] {
  if (!Array.isArray(v)) throw new Error("not a list");
  return v;
}

function str(v: unknown): string {
  if (typeof v !== "string") throw new Error("not a string");
  return v;
}

describe("replay: Santander card feed", () => {
  const file = fixture("santander/testdata/replay/santander.card_feed.json") as SantanderMovementsFile;

  it("decodes, satisfies card.unbilled_movements, one close per card with every line after it", () => {
    const payload = cardUnbilledMovementsKind.payload.parse(santanderCardFeedPayload(file));
    expect(payload.cards.length).toBeGreaterThan(0);
    for (const card of payload.cards) {
      if (!card.close) continue;
      for (const line of card.lines) expect(line.date > card.close.date).toBe(true);
    }
    // D/H against the line kinds the contract checks: a credit note is a credit, a prepayment a peso debit.
    for (const line of payload.cards.flatMap((c) => c.lines)) {
      if (line.credit_note) expect(line.amount).toBeLessThan(0);
      if (line.plan_prepayment) expect(line.amount).toBeGreaterThan(0);
    }
  });

  it("cupo rows hold limit = used + available and name the feed's cards", () => {
    const payload = santanderCardFeedPayload(file);
    const balances = payload.issuer_balances;
    if (balances?.status !== "observed") throw new Error("want observed cupos");
    const cards = new Set(payload.cards.map((c) => c.account.number));
    for (const row of balances.rows) {
      expect(Math.round(row.limit * 100)).toBe(Math.round(row.used * 100) + Math.round(row.available * 100));
      expect(cards.has(row.account.number)).toBe(true);
    }
  });

  it("deposit balances satisfy bank_account.balances", () => {
    const { payload } = santanderAccountBalances(file);
    expect(payload).not.toBeNull();
    bankAccountBalancesKind.payload.parse(payload);
  });
});

describe("replay: Lider BCI card feed", () => {
  it("decodes and satisfies card.unbilled_movements, cupo rows adding up", () => {
    const file = fixture("lider/testdata/replay/lider.card_feed.json") as LiderCardFeedFile;
    const payload = cardUnbilledMovementsKind.payload.parse(liderCardFeedPayload(file));
    expect(payload.cards).toHaveLength(1);
    expect(payload.cards[0]?.account.number).toMatch(/^\d{4}$/);
    expect(payload.issuer_balances?.status).toBe("observed");
    const observed = new Date(payload.observed_at).toISOString().slice(0, 10);
    for (const line of payload.cards[0]?.lines ?? []) expect(line.date <= observed).toBe(true);
  });
});

describe("replay: Santander statement JSON", () => {
  it("pairs into one facturación and satisfies card.statement", () => {
    const files = arr(obj(fixture("santander/testdata/replay/santander.statement_json.json")).files).map((f) => {
      const file = obj(f);
      const parsed = parseSantanderStatementBody(str(file.name), obj(file.body));
      if (!parsed) throw new Error("not a statement body");
      return parsed;
    });
    const { groups, duplicates } = assembleSantanderStatementBatch(files);
    expect(groups).toHaveLength(1);
    expect(duplicates).toHaveLength(0);
    const group = groups[0];
    if (!group) throw new Error("no group");
    const payload = statementGroupPayload(group);
    if (!payload) throw new Error("the fixture has no national side");
    const parsed = cardStatementKind.payload.parse(payload);
    if (parsed.format !== "issuer_statement") throw new Error("want an issuer statement");
    if (parsed.pay_by) expect(parsed.close < parsed.pay_by).toBe(true);
    if (parsed.next_close) expect(parsed.close < parsed.next_close).toBe(true);
    for (const side of parsed.statements) {
      for (const line of side.lines) {
        expect(line.transaction_date <= parsed.close).toBe(true);
        if (line.installment) expect(line.installment.number).toBeLessThanOrEqual(line.installment.count);
      }
    }
  });
});

describe("replay: Santander dollar account capture", () => {
  it("decodes for the configured account and satisfies bank_account.movements", () => {
    const capture = obj(fixture("santander/testdata/replay/santander.usd_checking.json"));
    const request = obj(capture.request);
    const payload = bankAccountMovementsKind.payload.parse(
      santanderUsdMovementsPayload(
        { dir: "fixture", stamp: "fixture", request: { url: str(request.url), body: str(request.body) }, response: capture.response, fetchedAt: str(obj(capture.meta).fetchedAt), accountNumber: null },
        str(capture.configured_account_number),
      ),
    );
    expect(payload.account.currency).toBe("usd");
    for (const m of payload.movements) {
      if (m.description.startsWith("Rec Or de Pago")) expect(m.wire_reference).toMatch(/^\d+$/);
    }
    // Oldest first after decoding: posting days never go back.
    const days = payload.movements.map((m) => m.date);
    expect([...days].sort()).toEqual(days);
  });
});
