/**
 * A card's true history told by its documents, as each bank cuts it, delivered in any order and some of them twice: every
 * purchase and payment is one line, under the document that has the last word on it, and equal ones stay as many as they were.
 * Santander's listing states its last close, and a purchase of the close day is the next cycle's; Lider's states only the cupo
 * used, and that purchase is the closed one's. Nothing is voided or renamed here: a voided purchase beside an equal one
 * (within four days, under another name) reads as the same one restated, which no document can tell apart.
 */
import fc from "fast-check";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearAggregationCache, ensureCacheFresh } from "../cacheRegistry.js";
import { db } from "../db.js";
import { rolledBack } from "../ingestReceiver.js";
import { billedLine, listingDocument, statementDocument, type TestCard } from "../test/cardDocuments.js";
import { listingLine } from "../test/cardListingPayloads.js";
import { snapshotCardDerivedTables } from "../test/snapshotTables.js";
import { createTempCardMaster } from "../test/tempCardMaster.js";
import { minorAmountSql } from "../moneySql.js";

const restoreDerivedCardState = snapshotCardDerivedTables();
afterAll(() => restoreDerivedCardState());
beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"] }).setSystemTime(new Date("2026-07-28T15:00:00Z")));
afterEach(() => void vi.useRealTimers());

const LAST4 = "4973";
const ADDITIONAL = "4974";
const NUMBER = "000049730000";
const SHOPS = ["CAFE DEMO", "LIBRERIA DEMO", "TIENDA ALFA CENTRO"];
/** Bought before the history starts, one a month: more than any payment here, since a cupo used is never negative. */
const RENT = 100_000;
const PAYMENT = "MONTO CANCELADO";
const CLOSES = ["2026-05-19", "2026-06-19", "2026-07-19"] as const;
const FIRST = Date.UTC(2026, 5, 9);
const isoOf = (day: number, from = FIRST): string => new Date(from + day * 86_400_000).toISOString().slice(0, 10);

type Move = { day: number; shop: string; amount: number; currency: "clp" | "usd"; lag: number; additional: boolean };
type History = { issuer: "santander" | "bci"; moves: Move[]; reads: number[] };

const move = fc.record({
  day: fc.integer({ min: 0, max: 20 }),
  shop: fc.constantFrom(...SHOPS, PAYMENT),
  amount: fc.constantFrom(3_000, 5_000),
  currency: fc.constantFrom("clp" as const, "clp" as const, "clp" as const, "usd" as const),
  lag: fc.integer({ min: 0, max: 1 }),
  additional: fc.boolean(),
});
const history: fc.Arbitrary<History> = fc
  .record({
    issuer: fc.constantFrom("santander" as const, "bci" as const),
    moves: fc.array(move, { minLength: 1, maxLength: 4 }),
    twins: fc.array(fc.record({ of: fc.nat(3), later: fc.integer({ min: 0, max: 1 }), additional: fc.boolean() }), { maxLength: 2 }),
    reads: fc.uniqueArray(fc.integer({ min: 0, max: 30 }), { minLength: 1, maxLength: 4 }),
  })
  .map(({ issuer, moves, twins, reads }) => ({
    issuer,
    moves: [...moves, ...twins.map((t) => ({ ...moves[t.of % moves.length]!, day: moves[t.of % moves.length]!.day + t.later, additional: t.additional }))]
      .map((m) => (m.shop === PAYMENT ? { ...m, currency: "clp" as const } : m))
      .map((m) => ({
        ...m,
        // Only Santander's listing says whose plastic a row is; a payment is the card's.
        additional: m.additional && issuer === "santander" && m.shop !== PAYMENT,
        amount: (m.shop === PAYMENT ? -1 : 1) * (m.currency === "usd" ? m.amount / 1_000 : m.amount),
      })),
    reads: reads.sort((a, b) => a - b),
  }));

/** Which close bills it. */
const cycleOf = (h: History, m: Move): number => CLOSES.findIndex((c) => (h.issuer === "santander" ? isoOf(m.day) < c : isoOf(m.day) <= c));
const nameOf = (m: Move): string => [isoOf(m.day), m.shop, m.currency, m.amount, m.additional ? "additional" : "own"].join(" | ");

/** The documents of the history, the May statement first, and what they say all together. */
function documentsOf(h: History): { documents: ((c: TestCard) => void)[]; truth: string[] } {
  const billed = (cycle: number, currency: string) => h.moves.filter((m) => cycleOf(h, m) === cycle && m.currency === currency);
  const rent = (cycle: number, currency: string) => (currency === "clp" && cycle < 2 ? RENT : 0);
  const total = (ms: Move[]) => ms.reduce((sum, m) => sum + m.amount, 0);
  const documents = [
    (c: TestCard) => statementDocument(c, { from: "2026-04-20", close: CLOSES[0] }, [billedLine("2026-05-04", "PANADERIA DEMO", RENT)])(),
  ];
  const last = isoOf(h.reads.at(-1)!);
  const truth: string[] = [];
  for (const currency of ["clp", "usd"] as const) {
    const lines = billed(1, currency).map((m, n) => billedLine(isoOf(m.day), m.shop, m.amount, { currency, n, ...(m.additional ? { plastic: ADDITIONAL } : {}) }));
    if (currency === "clp") lines.push(billedLine("2026-06-01", "PANADERIA DEMO", RENT));
    if (last <= CLOSES[1] || lines.length === 0) continue;
    documents.push((c) => statementDocument(c, { from: "2026-05-20", close: CLOSES[1] }, lines, currency)());
    truth.push(...billed(1, currency).map((m) => `billed | ${nameOf(m)}`));
  }
  const onAStatement = new Set(truth.length > 0 ? h.moves.filter((m) => truth.includes(`billed | ${nameOf(m)}`)) : []);
  const listed = new Set<Move>();
  for (const read of h.reads) {
    const closed = isoOf(read) > CLOSES[1] ? 1 : 0;
    const rows = h.moves.filter((m) => cycleOf(h, m) > closed && m.day + m.lag <= read);
    for (const m of rows) listed.add(m);
    const facturado = (currency: string) => rent(closed, currency) + (closed === 0 ? 0 : total(billed(1, currency)));
    const used = (currency: string) => facturado(currency) + (closed === 0 ? rent(1, currency) : 0) + total(rows.filter((m) => m.currency === currency));
    const lines = rows.map((m) => ({
      ...listingLine(isoOf(m.day), m.shop, m.amount, { currency: m.currency }),
      ...(h.issuer === "santander" ? { holder: m.additional ? ("additional" as const) : ("titular" as const) } : {}),
    }));
    if (closed === 0) lines.push(listingLine("2026-06-01", "PANADERIA DEMO", RENT));
    const stated = h.issuer === "santander" ? { close: { date: CLOSES[closed]!, clp: facturado("clp"), usd: facturado("usd") } } : { used: { clp: used("clp"), usd: used("usd") } };
    documents.push((c) => listingDocument(c, `${isoOf(read)}T20:00:00.000Z`, lines, stated)());
  }
  for (const m of h.moves) if (!onAStatement.has(m) && listed.has(m)) truth.push(`open | ${nameOf(m)}`);
  return { documents, truth: truth.sort() };
}

type OnFile = { id: number; flow_id: number; text: string };
function linesOf(accountId: number): OnFile[] {
  const rows = db
    .prepare(
      `SELECT l.id, l.flow_id, s.source_kind AS source, l.transaction_date AS day, l.merchant, l.currency,
              ${minorAmountSql("l.amount_minor", "l.currency")} AS amount, l.origin_card_last4 AS plastic
       FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE s.account_id = ? AND l.merchant <> 'PANADERIA DEMO'`
    )
    .all(accountId) as { id: number; flow_id: number; source: string; day: string; merchant: string; currency: string; amount: number; plastic: string | null }[];
  return rows.map((l) => ({
    id: l.id,
    flow_id: l.flow_id,
    text: [
      l.source === "listing_open" ? "open" : "billed",
      l.day.includes("/") ? l.day.split("/").reverse().join("-") : l.day,
      l.merchant,
      l.currency,
      l.amount,
      l.plastic == null || l.plastic === LAST4 ? "own" : "additional",
    ].join(" | "),
  }));
}

/** What the documents leave in this order, with a person's category on the first line filed of `chosen` (null: none was). */
function deliver(h: History, documents: ((c: TestCard) => void)[], chosen: string): { lines: string[]; annulled: number; category: string | null } {
  let out: ReturnType<typeof deliver> | null = null;
  rolledBack(() => {
    const accountId = createTempCardMaster({ issuer: h.issuer, last4: LAST4, key: "vitest-document-order" });
    if (h.issuer === "santander") {
      db.prepare(`INSERT INTO card_contracts (issuer, contract_number, account_id, card_last4) VALUES ('santander', ?, ?, ?)`).run(NUMBER, accountId, LAST4);
    }
    const card: TestCard = { accountId, issuer: h.issuer, number: h.issuer === "santander" ? NUMBER : LAST4, last4: LAST4 };
    const { id: category } = db.prepare(`SELECT id FROM cc_expense_categories WHERE slug <> 'additional_card' ORDER BY id LIMIT 1`).get() as { id: number };
    let filed = false;
    for (const document of documents) {
      document(card);
      const line = filed ? undefined : linesOf(accountId).find((l) => l.text.endsWith(chosen));
      if (!line) continue;
      db.prepare(`INSERT INTO flow_categories (flow_id, portion, piece_seq, account_id, category_id) VALUES (?, 'gastos', -1, ?, ?)`).run(line.flow_id, accountId, category);
      filed = true;
    }
    const lines = linesOf(accountId);
    const holds = db.prepare(`SELECT 1 FROM flow_categories WHERE flow_id = ? AND category_id = ?`);
    out = {
      lines: lines.map((l) => l.text).sort(),
      annulled: (db.prepare(`SELECT COUNT(*) AS n FROM cc_annulled_purchases WHERE account_id = ?`).get(accountId) as { n: number }).n,
      category: filed ? (lines.filter((l) => holds.get(l.flow_id, category) != null).map((l) => l.text.replace(/^\w+ \| /, "")).join(" + ") || "lost") : null,
    };
  });
  clearAggregationCache();
  ensureCacheFresh();
  return out!;
}

it("a card's documents in any order, some sent twice, leave its true lines and a person's category on its own", { timeout: 300_000 }, () => {
  fc.assert(
    fc.property(history, fc.array(fc.nat(), { minLength: 8, maxLength: 8 }), fc.array(fc.nat(), { maxLength: 2 }), (h, picks, again) => {
      const { documents, truth } = documentsOf(h);
      const [may, ...rest] = documents;
      const order = rest.map((document, i) => ({ document, at: picks[i]! })).sort((a, b) => a.at - b.at).map((d) => d.document);
      const sent = [may!, ...order, ...again.map((i) => documents[i % documents.length]!)];
      const mine = h.moves.find((m) => !m.additional && m.shop !== PAYMENT);
      const got = deliver(h, sent, mine ? nameOf(mine) : "no line");
      expect(got.lines).toEqual(truth);
      expect(got.annulled).toBe(0);
      if (got.category != null) expect(got.category).toBe(nameOf(mine!));
    }),
    { numRuns: 60 }
  );
});
