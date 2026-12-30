import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db.js";
import { billedLine, cardLedger, listingDocument, statementDocument, type TestCard } from "../test/cardDocuments.js";
import { listingLine } from "../test/cardListingPayloads.js";
import { snapshotCardDerivedTables } from "../test/snapshotTables.js";
import { createTempCardMaster, deleteTempCardMaster } from "../test/tempCardMaster.js";

/** A card's documents leave the same ledger in whatever order they arrive (`olderListing.ts`). */
const restoreDerivedCardState = snapshotCardDerivedTables();
afterAll(() => restoreDerivedCardState());

const LAST4 = "4971";
const NUMBER = "000049710000";
type Issuer = TestCard["issuer"];
type Document = () => void;

function orders<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  return items.flatMap((x, i) => orders([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [x, ...rest]));
}

describe("a card listing that arrives late", () => {
  let card: TestCard | null = null;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-28T15:00:00Z"));
  });
  afterEach(() => {
    drop();
    vi.useRealTimers();
  });

  function open(issuer: Issuer): TestCard {
    const accountId = createTempCardMaster({ issuer, last4: LAST4, key: "vitest-older-listing" });
    if (issuer === "santander") {
      db.prepare(`INSERT INTO card_contracts (issuer, contract_number, account_id, card_last4) VALUES ('santander', ?, ?, ?)`).run(NUMBER, accountId, LAST4);
    }
    return (card = { accountId, issuer, number: issuer === "santander" ? NUMBER : LAST4, last4: LAST4 });
  }
  function drop(): void {
    if (card) {
      deleteTempCardMaster(card.accountId);
      db.prepare(`DELETE FROM cc_bank_cupo_captures WHERE source_file LIKE ?`).run(`vitest-doc listing ${LAST4} %`);
    }
    card = null;
  }

  /** The ledger after `first`, then the documents in order; the same for every order of them. */
  function sameInEveryOrder(issuer: Issuer, documents: (c: TestCard) => { first?: Document[]; any: Document[] }) {
    const count = documents(open(issuer)).any.length;
    drop();
    const inTime = orders([...Array(count).keys()]);
    let expected: ReturnType<typeof cardLedger> | null = null;
    for (const order of inTime) {
      const c = open(issuer);
      const { first, any } = documents(c);
      for (const d of first ?? []) d();
      for (const i of order) any[i]!();
      const ledger = cardLedger(c.accountId);
      expected ??= ledger;
      expect(ledger, `order ${order.join(",")}`).toEqual(expected);
      drop();
    }
    return expected!;
  }

  const MAY = { from: "2026-04-20", close: "2026-05-19" };
  const JUNE = { from: "2026-05-20", close: "2026-06-19" };
  const may = (c: TestCard) => statementDocument(c, MAY, [billedLine("2026-05-04", "PANADERIA DEMO", 2_000)]);

  for (const issuer of ["santander", "bci"] as const) {
    const stated = issuer === "santander" ? { close: { date: "2026-05-19", clp: 2_000 } } : {};

    it(`${issuer}: a purchase under the shop's legal name, a payment and a refund are the ones the statement bills`, () => {
      const ledger = sameInEveryOrder(issuer, (c) => ({
        first: [may(c)],
        any: [
          listingDocument(
            c,
            "2026-06-10T15:00:00.000Z",
            [
              listingLine("2026-06-03", "COMERCIAL INDUSTRIAL ALFA LIMITADA", 7_000),
              listingLine("2026-06-04", "LIBRERIA DEMO", 5_000),
              listingLine("2026-06-05", "PAGO TARJETA WEB", -2_000),
              listingLine("2026-06-08", "LIBRERIA DEMO", -1_500),
            ],
            stated
          ),
          statementDocument(c, JUNE, [
            billedLine("2026-06-03", "TIENDA ALFA CENTRO", 7_000),
            billedLine("2026-06-04", "LIBRERIA DEMO", 5_000),
            billedLine("2026-06-05", "MONTO CANCELADO", -2_000),
            billedLine("2026-06-08", "NOTA DE CREDITO", -1_500),
          ]),
          listingDocument(c, "2026-06-25T15:00:00.000Z", [listingLine("2026-06-24", "CINE DEMO", 8_000)], issuer === "santander" ? { close: { date: "2026-06-19", clp: 10_500 } } : {}),
        ],
      }));
      expect(ledger.lines).toHaveLength(6);
      expect(ledger.annulled).toEqual([]);
    });

    it(`${issuer}: two equal purchases of one day both stay`, () => {
      const ledger = sameInEveryOrder(issuer, (c) => ({
        first: [may(c)],
        any: [
          listingDocument(c, "2026-06-10T15:00:00.000Z", [listingLine("2026-06-03", "CAFE DEMO", 3_000), listingLine("2026-06-03", "CAFE DEMO", 3_000)], stated),
          statementDocument(c, JUNE, [billedLine("2026-06-03", "CAFE DEMO", 3_000), billedLine("2026-06-03", "CAFE DEMO", 3_000, { n: 1 })]),
        ],
      }));
      expect(ledger.lines).toHaveLength(3);
      expect(ledger.annulled).toEqual([]);
    });
  }

  it("a list the Lider site has not rolled yet the day after the close shows the cycle just billed", () => {
    const ledger = sameInEveryOrder("bci", (c) => ({
      first: [may(c)],
      any: [
        listingDocument(c, "2026-06-20T15:00:00.000Z", [listingLine("2026-06-18", "COMERCIAL INDUSTRIAL ALFA LIMITADA", 7_000), listingLine("2026-06-20", "CINE DEMO", 8_000)]),
        statementDocument(c, JUNE, [billedLine("2026-06-18", "TIENDA ALFA CENTRO", 7_000)]),
      ],
    }));
    expect(ledger.lines).toHaveLength(3);
    expect(ledger.annulled).toEqual([]);
  });

  it("a purchase the Lider site lists twice while it settles is one purchase", () => {
    const ledger = sameInEveryOrder("bci", (c) => ({
      first: [
        may(c),
        listingDocument(
          c,
          "2026-06-10T15:00:00.000Z",
          [listingLine("2026-06-03", "TIENDA ALFA CENTRO", 7_000), listingLine("2026-06-04", "LIBRERIA DEMO", 5_000)],
          { used: { clp: 14_000 } }
        ),
      ],
      any: [
        listingDocument(
          c,
          "2026-06-11T15:00:00.000Z",
          [listingLine("2026-06-03", "COMERCIAL INDUSTRIAL ALFA LIMITADA", 7_000), listingLine("2026-06-03", "TIENDA ALFA CENTRO", 7_000), listingLine("2026-06-04", "LIBRERIA DEMO", 5_000)],
          { used: { clp: 14_000 } }
        ),
        statementDocument(c, JUNE, [billedLine("2026-06-03", "TIENDA ALFA CENTRO", 7_000), billedLine("2026-06-04", "LIBRERIA DEMO", 5_000)]),
      ],
    }));
    expect(ledger.lines).toHaveLength(3);
    expect(ledger.annulled).toEqual([]);
  });

  for (const [when, day, first, second] of [
    ["in its cycle", "2026-06-10", "2026-06-10T15:00:00.000Z", "2026-06-11T15:00:00.000Z"],
    ["the night after its close", "2026-06-19", "2026-06-20T04:31:00.000Z", "2026-06-20T15:00:00.000Z"],
  ] as const) {
    it(`a purchase the Lider site renames ${when}, its statement missing between two others, is the one that statement bills`, () => {
      vi.setSystemTime(new Date("2026-07-28T15:00:00Z"));
      const ledger = sameInEveryOrder("bci", (c) => ({
        first: [may(c)],
        any: [
          listingDocument(c, first, [listingLine(day, "COMERCIAL INDUSTRIAL ALFA LIMITADA", 7_000)]),
          listingDocument(c, second, [listingLine(day, "TIENDA ALFA CENTRO", 7_000)]),
          statementDocument(c, JUNE, [billedLine(day, "TIENDA ALFA CENTRO", 7_000)]),
          statementDocument(c, { from: "2026-06-20", close: "2026-07-19" }, [billedLine("2026-07-04", "LIBRERIA DEMO", 5_000)]),
        ],
      }));
      expect(ledger.lines).toHaveLength(3);
      expect(ledger.annulled).toEqual([]);
    });
  }

  it("a purchase the Lider site lists the day after a close, not on that close's statement on file, waits in the next cycle", () => {
    const ledger = sameInEveryOrder("bci", (c) => ({
      first: [may(c), statementDocument(c, JUNE, [billedLine("2026-06-04", "LIBRERIA DEMO", 5_000)])],
      any: [listingDocument(c, "2026-06-20T15:00:00.000Z", [listingLine("2026-06-19", "TIENDA ALFA CENTRO", 7_000)])],
    }));
    expect(ledger.lines).toContain("listing_open | 20/07/2026 | 19/06/2026 | TIENDA ALFA CENTRO | clp | 7000 | 4971 | card_purchase");
  });

  it("dollars: a purchase under another name is the one the dollar statement bills, also when the peso statement comes first", () => {
    const ledger = sameInEveryOrder("santander", (c) => ({
      first: [may(c)],
      any: [
        listingDocument(
          c,
          "2026-06-10T15:00:00.000Z",
          [listingLine("2026-06-03", "ALFA HOLDINGS INC", 12.5, { currency: "usd" }), listingLine("2026-06-04", "BETA SOFTWARE", 9.99, { currency: "usd" })],
          { close: { date: "2026-05-19", clp: 2_000, usd: 0 } }
        ),
        statementDocument(c, JUNE, [billedLine("2026-06-03", "ALFA STORE", 12.5, { currency: "usd" }), billedLine("2026-06-04", "BETA SOFTWARE", 9.99, { currency: "usd" })], "usd"),
        statementDocument(c, JUNE, [billedLine("2026-06-04", "LIBRERIA DEMO", 5_000)]),
      ],
    }));
    expect(ledger.lines).toHaveLength(4);
    expect(ledger.annulled).toEqual([]);
  });

  it("a purchase of the close day, listed before the bank rolled its list, waits in the next cycle", () => {
    const ledger = sameInEveryOrder("santander", (c) => ({
      first: [may(c)],
      any: [
        listingDocument(c, "2026-06-20T01:00:00.000Z", [listingLine("2026-06-04", "LIBRERIA DEMO", 5_000), listingLine("2026-06-19", "CINE DEMO", 8_000)], {
          close: { date: "2026-05-19", clp: 2_000 },
        }),
        statementDocument(c, JUNE, [billedLine("2026-06-04", "LIBRERIA DEMO", 5_000)]),
      ],
    }));
    expect(ledger.lines.filter((l) => l.startsWith("listing_open"))).toEqual(["listing_open | 20/07/2026 | 19/06/2026 | CINE DEMO | clp | 8000 | 4971 | card_purchase"]);
    expect(ledger.annulled).toEqual([]);
  });

  it("a purchase the bank dropped before the close stays as an annulled one, dated by the first listing without it", () => {
    const ledger = sameInEveryOrder("santander", (c) => ({
      first: [may(c)],
      any: [
        listingDocument(c, "2026-06-08T13:00:00.000Z", [listingLine("2026-06-07", "HOTEL DEMO", 90_000), listingLine("2026-06-04", "LIBRERIA DEMO", 5_000)], {
          close: { date: "2026-05-19", clp: 2_000 },
        }),
        listingDocument(c, "2026-06-10T13:00:00.000Z", [listingLine("2026-06-04", "LIBRERIA DEMO", 5_000)], { close: { date: "2026-05-19", clp: 2_000 } }),
        listingDocument(c, "2026-06-12T13:00:00.000Z", [listingLine("2026-06-04", "LIBRERIA DEMO", 5_000)], { close: { date: "2026-05-19", clp: 2_000 } }),
        statementDocument(c, JUNE, [billedLine("2026-06-04", "LIBRERIA DEMO", 5_000)]),
      ],
    }));
    expect(ledger.annulled).toEqual(["2026-06-07 | 2026-06-10 | HOTEL DEMO | clp | 90000 | feed_drop | 0"]);
  });

  it("the same purchase the day before the close and on the close day is two: one billed, one waiting in the next cycle", () => {
    const ledger = sameInEveryOrder("santander", (c) => ({
      first: [may(c)],
      any: [
        listingDocument(c, "2026-06-18T20:00:00.000Z", [listingLine("2026-06-18", "CAFE DEMO", 3_000)], { close: { date: "2026-05-19", clp: 2_000 } }),
        statementDocument(c, JUNE, [billedLine("2026-06-18", "CAFE DEMO", 3_000)]),
        listingDocument(c, "2026-06-24T20:00:00.000Z", [listingLine("2026-06-19", "CAFE DEMO", 3_000)], { close: { date: "2026-06-19", clp: 3_000 } }),
      ],
    }));
    expect(ledger.lines.filter((l) => l.includes("CAFE DEMO"))).toEqual([
      "listing_open | 20/07/2026 | 19/06/2026 | CAFE DEMO | clp | 3000 | 4971 | card_purchase",
      "statement_pdf | 19/06/2026 | 18/06/2026 | CAFE DEMO | clp | 3000 | 4971 | card_purchase",
    ]);
    expect(ledger.annulled).toEqual([]);
  });

  it("of the same purchase on two days in a row, the one the statement does not bill is the one annulled", () => {
    const ledger = sameInEveryOrder("bci", (c) => ({
      first: [may(c)],
      any: [
        listingDocument(c, "2026-06-18T20:00:00.000Z", [listingLine("2026-06-16", "CAFE DEMO", 3_000), listingLine("2026-06-17", "CAFE DEMO", 3_000)]),
        statementDocument(c, JUNE, [billedLine("2026-06-17", "CAFE DEMO", 3_000)]),
      ],
    }));
    expect(ledger.lines).toHaveLength(2);
    expect(ledger.annulled).toEqual(["2026-06-16 | 2026-06-19 | CAFE DEMO | clp | 3000 | statement_close | 0"]);
  });

  it("a dollar purchase of a cycle whose only statement on file is the peso one waits as an annulled one, once, until the dollar one bills it", () => {
    for (const issuer of ["santander", "bci"] as const) {
      const stated = issuer === "santander" ? { close: { date: "2026-05-19", clp: 2_000, usd: 0 } } : {};
      const ledger = sameInEveryOrder(issuer, (c) => ({
        first: [may(c)],
        any: [
          listingDocument(c, "2026-06-14T15:00:00.000Z", [listingLine("2026-06-13", "ALFA STORE", 12.5, { currency: "usd" })], stated),
          listingDocument(c, "2026-06-17T15:00:00.000Z", [listingLine("2026-06-13", "ALFA STORE", 12.5, { currency: "usd" })], stated),
          statementDocument(c, JUNE, [billedLine("2026-06-04", "LIBRERIA DEMO", 5_000)]),
          statementDocument(c, JUNE, [billedLine("2026-06-13", "ALFA STORE", 12.5, { currency: "usd" })], "usd"),
        ],
      }));
      expect(ledger.lines).toHaveLength(3);
      expect(ledger.annulled).toEqual([]);
    }
  });

  it("a statement sent again takes back no annulled purchase equal to one it bills", () => {
    const c = open("santander");
    may(c)();
    listingDocument(c, "2026-06-17T20:00:00.000Z", [listingLine("2026-06-12", "CAFE DEMO", 3_000), listingLine("2026-06-15", "CAFE DEMO", 3_000)], { close: { date: "2026-05-19", clp: 2_000 } })();
    const june = statementDocument(c, JUNE, [billedLine("2026-06-12", "CAFE DEMO", 3_000)]);
    june();
    const once = cardLedger(c.accountId);
    expect(once.annulled).toEqual(["2026-06-15 | 2026-06-19 | CAFE DEMO | clp | 3000 | statement_close | 0"]);
    june();
    expect(cardLedger(c.accountId)).toEqual(once);
  });

  it("a purchase two listings name two ways, voided before the close, is one annulled purchase in any order", () => {
    const stated = { close: { date: "2026-05-19", clp: 2_000 } };
    const library = listingLine("2026-06-04", "LIBRERIA DEMO", 5_000);
    for (const order of orders([0, 1, 2])) {
      const c = open("santander");
      may(c)();
      const documents = [
        listingDocument(c, "2026-06-12T15:00:00.000Z", [listingLine("2026-06-11", "COMERCIAL INDUSTRIAL ALFA LIMITADA", 7_000), library], stated),
        listingDocument(c, "2026-06-13T15:00:00.000Z", [listingLine("2026-06-11", "TIENDA ALFA CENTRO", 7_000), library], stated),
        listingDocument(c, "2026-06-16T15:00:00.000Z", [library], stated),
      ];
      for (const i of order) documents[i]!();
      const ledger = cardLedger(c.accountId);
      expect(ledger.annulled, `order ${order.join(",")}`).toHaveLength(1);
      expect(ledger.lines).toHaveLength(2);
      drop();
    }
  });

  it("equal purchases dropped together are each kept, and the one the bank bills in cuotas is its plan's", () => {
    const close = { close: { date: "2026-05-19", clp: 2_000 } };
    const c = open("santander");
    may(c)();
    statementDocument(c, JUNE, [billedLine("2026-06-04", "LIBRERIA DEMO", 5_000)])();
    db.prepare(
      `INSERT INTO cc_installment_purchases (account_id, card_group, canonical_row_id, purchase_date, total_amount_minor, currency, cuotas_totales, merchant, source)
       VALUES (?, 'santander', 'vitest-older-plan', '2026-06-08', 60000, 'clp', 12, 'TIENDA BETA CENTRO', 'pdf')`
    ).run(c.accountId);
    listingDocument(
      c,
      "2026-06-08T23:00:00.000Z",
      [0, 1, 2].map(() => listingLine("2026-06-07", "TIENDA BETA CEN", 60_000)),
      close
    )();
    expect(cardLedger(c.accountId).annulled).toEqual([0, 1].map(() => "2026-06-07 | 2026-06-19 | TIENDA BETA CEN | clp | 60000 | statement_close | 0"));
  });

  it("listings of the open cycle in any order: the newest is what the card shows, and what it dropped is annulled", () => {
    const close = { close: { date: "2026-06-19", clp: 5_000 } };
    const ledger = sameInEveryOrder("santander", (c) => ({
      first: [may(c), statementDocument(c, JUNE, [billedLine("2026-06-04", "LIBRERIA DEMO", 5_000)])],
      any: [
        listingDocument(c, "2026-06-22T13:00:00.000Z", [listingLine("2026-06-21", "HOTEL DEMO", 90_000), listingLine("2026-06-21", "VIVERO", 3_000)], close),
        listingDocument(c, "2026-06-24T13:00:00.000Z", [listingLine("2026-06-21", "HOTEL DEMO", 90_000), listingLine("2026-06-21", "VIVERO DEMO", 3_000)], close),
        listingDocument(c, "2026-06-25T13:00:00.000Z", [listingLine("2026-06-21", "VIVERO DEMO", 3_000), listingLine("2026-06-25", "CINE DEMO", 8_000)], close),
      ],
    }));
    expect(ledger.annulled).toEqual(["2026-06-21 | 2026-06-25 | HOTEL DEMO | clp | 90000 | feed_drop | 0"]);
    expect(ledger.lines.filter((l) => l.startsWith("listing_open"))).toHaveLength(2);
  });
});
