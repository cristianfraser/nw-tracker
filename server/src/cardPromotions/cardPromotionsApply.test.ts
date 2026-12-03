import { cardPromotionsKind, type CardPromotionsApplyDetails, type CardPromotionsPayload } from "nw-tracker-contracts";
import { afterAll, describe, expect, it } from "vitest";
import { db } from "../db.js";
import { receiveIngest } from "../ingestHandlers.js";

/**
 * `card.promotions` (`cardPromotionsApply.ts`): synthetic pages of a made-up address and
 * far-future days, removed afterwards.
 */
const URL_A = "https://promos.vitest.test/a";
const URL_B = "https://promos.vitest.test/b";
let seq = 0;

function read(o: { url?: string; at: string; promo: CardPromotionsPayload["promo"] }): CardPromotionsApplyDetails {
  const payload: CardPromotionsPayload = { issuer: "santander", read_at: o.at, source_url: o.url ?? URL_A, promo: o.promo };
  const result = receiveIngest("card.promotions", payload, { source: { channel: "api", ref: `<vitest-promos-${++seq}>` } });
  expect(result.status).toBe("applied");
  return result.details as CardPromotionsApplyDetails;
}

const promo = (from: string | null, until: string, raw: string): NonNullable<CardPromotionsPayload["promo"]> => ({
  title: "3 CUOTAS SIN INTERÉS EN TODO",
  installments: 3,
  valid_from: from,
  valid_until: until,
  raw_text: raw,
});

const rows = (url: string) =>
  db.prepare(`SELECT * FROM card_promotions WHERE source_url = ? ORDER BY id`).all(url) as {
    id: number;
    valid_from: string | null;
    valid_until: string;
    raw_text: string;
    first_seen_at: string;
    last_seen_at: string;
  }[];

afterAll(() => {
  db.prepare(`DELETE FROM card_promotions WHERE source_url LIKE 'https://promos.vitest.test/%'`).run();
  db.prepare(`DELETE FROM ingest_documents WHERE source_ref LIKE '<vitest-promos-%'`).run();
});

describe("card.promotions", () => {
  it("writes nothing for a read that names no promotion", () => {
    expect(read({ url: URL_B, at: "2096-03-01T12:00:00Z", promo: null })).toEqual({ outcome: "none", promotion_id: null });
    expect(rows(URL_B)).toHaveLength(0);
  });

  it("stores a promotion once and keeps its stored dates while the same wording is read again", () => {
    const first = read({ at: "2096-03-05T12:00:00Z", promo: promo("2096-03-05", "2096-03-07", "válido del 05 al 07 de marzo") });
    expect(first.outcome).toBe("inserted");
    // The same sentence, parsed to other days on a later read: the stored days stand.
    const again = read({ at: "2096-03-06T12:00:00Z", promo: promo("2097-03-05", "2097-03-07", "válido del 05 al 07 de marzo") });
    expect(again).toEqual({ outcome: "seen", promotion_id: first.promotion_id });
    const [row] = rows(URL_A);
    expect(rows(URL_A)).toHaveLength(1);
    expect(row).toMatchObject({ valid_from: "2096-03-05", valid_until: "2096-03-07", first_seen_at: "2096-03-05T12:00:00.000Z", last_seen_at: "2096-03-06T12:00:00.000Z" });
    // A later read the same Chile day leaves `last_seen_at` alone (no hourly change-log write).
    const before = (db.prepare(`SELECT COUNT(*) AS n FROM mark_input_changes WHERE source = 'card_promotions'`).get() as { n: number }).n;
    read({ at: "2096-03-06T20:00:00Z", promo: promo("2096-03-05", "2096-03-07", "válido del 05 al 07 de marzo") });
    expect(rows(URL_A)[0]!.last_seen_at).toBe("2096-03-06T12:00:00.000Z");
    const after = (db.prepare(`SELECT COUNT(*) AS n FROM mark_input_changes WHERE source = 'card_promotions'`).get() as { n: number }).n;
    expect(after).toBe(before);
  });

  it("keeps a promotion extended in place as a second row, the newest the one seen last", () => {
    const extended = read({ at: "2096-03-07T12:00:00Z", promo: promo("2096-03-05", "2096-03-11", "válido del 05 al 11 de marzo") });
    expect(extended.outcome).toBe("inserted");
    const all = rows(URL_A);
    expect(all.map((r) => r.valid_until)).toEqual(["2096-03-07", "2096-03-11"]);
    expect(all[1]!.last_seen_at).toBe("2096-03-07T12:00:00.000Z");
    expect(all[0]!.last_seen_at).toBe("2096-03-06T12:00:00.000Z");
  });

  it("stores the same wording read after the promotion ended as a new promotion", () => {
    const next = read({ at: "2097-03-05T12:00:00Z", promo: promo("2097-03-05", "2097-03-07", "válido del 05 al 07 de marzo") });
    expect(next.outcome).toBe("inserted");
    expect(rows(URL_A).map((r) => r.valid_until)).toEqual(["2096-03-07", "2096-03-11", "2097-03-07"]);
  });

  it("only bumps the row that already ends the same day under another wording", () => {
    const d = read({ at: "2097-03-06T12:00:00Z", promo: promo("2097-03-05", "2097-03-07", "válida entre el 5 y el 7 de marzo") });
    expect(d.outcome).toBe("seen");
    expect(rows(URL_A)).toHaveLength(3);
  });

  it("logs a write in the change log, and the kind refuses a range that ends before it starts", () => {
    const before = (db.prepare(`SELECT COUNT(*) AS n FROM mark_input_changes WHERE source = 'card_promotions'`).get() as { n: number }).n;
    read({ url: URL_B, at: "2096-05-01T12:00:00Z", promo: promo(null, "2096-05-10", "válido hasta el 10 de mayo") });
    const after = (db.prepare(`SELECT COUNT(*) AS n FROM mark_input_changes WHERE source = 'card_promotions'`).get() as { n: number }).n;
    expect(after).toBeGreaterThan(before);
    expect(rows(URL_B)[0]!.valid_from).toBeNull();
    const bad = cardPromotionsKind.payload.safeParse({ issuer: "santander", read_at: "2096-05-01T12:00:00Z", source_url: URL_B, promo: promo("2096-05-11", "2096-05-10", "x") });
    expect(bad.success).toBe(false);
  });

  it("refuses a promotion that already ended on the day it is read", () => {
    const payload: CardPromotionsPayload = { issuer: "santander", read_at: "2096-06-12T12:00:00Z", source_url: URL_B, promo: promo(null, "2096-06-10", "válido hasta el 10 de junio") };
    expect(() => receiveIngest("card.promotions", payload, { source: { channel: "api", ref: `<vitest-promos-${++seq}>` } })).toThrow(/ended on 2096-06-10/);
    expect(rows(URL_B).some((r) => r.valid_until === "2096-06-10")).toBe(false);
  });
});
