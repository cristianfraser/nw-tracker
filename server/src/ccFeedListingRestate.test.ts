import { minorAmountSql } from "./moneySql.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CardListingLine } from "nw-tracker-contracts";
import { db } from "./db.js";
import { toMinorIn } from "./displayUnits.js";
import { applyListing, listing, listingCard, listingLine } from "./test/cardListingPayloads.js";
import { convertStatementLineToInstallmentPurchase } from "./ccInstallmentManual.js";
import { flowArrival } from "./flows/flowFirstSeen.js";
import { flowIdForKey } from "./flows/flowIdentity.js";

/**
 * The 2026-12-01 Santander incident end to end, through the card feed (docs/history/listing-restate-plan.md
 * «Why»), on synthetic data: two pairs of identical purchases (A, B) at one shop on one day, each
 * converted by hand to a 12-cuota plan, and a one-shot B the next day; the feed then re-lists the
 * four cuota purchases typed «N/CUOTAS PRECIO CONTADO», under the full merchant, a day later.
 */
const LAST4 = "9944";
const BANK_ACCOUNT = "800099990044";
const CARD_GROUP = "santander";
const CLOSE_CLP = 500_000;
const A = 120_000;
const B = 45_000;
const CUT = "TIENDA VITEST A"; // the feed's 15-character cut
const FULL = "TIENDA VITEST ALAMEDA 4321";

const PRECIO_CONTADO: CardListingLine["cuota_purchase"] = {
  first_cuota_bills: "purchase_cycle",
  cuota_count: null,
  count_source: null,
  stamp_tax_clp: null,
};

/** A plain purchase row as the feeder sends it (its raw text: date, the bank's type, merchant, amount). */
const plain = (date: string, merchant: string, amount: number) =>
  listingLine(date, merchant, amount, { raw: `${date} COMPRA NORMAL ${merchant} ${amount}` });
const contado = (date: string, merchant: string, amount: number) =>
  listingLine(date, merchant, amount, { cuota: PRECIO_CONTADO, raw: `${date} N/CUOTAS PRECIO CONTADO ${merchant} ${amount}` });

describe("card feed: a listing restates the purchases on file (the 2026-12-01 incident)", () => {
  let accountId = 0;
  let tmpDir = "";
  let feedSeq = 0;
  const prevIdentifiers = process.env.NW_TRACKER_ORGANIZE_IDENTIFIERS;

  /** One feed of the card; `stated` = the listing states the close's SALDO INICIAL (pesos proved complete), else no close (unproved). */
  function feed(lines: CardListingLine[], observedAt: string, close: "stated" | "none" = "stated") {
    return applyListing(
      listing(
        [listingCard(BANK_ACCOUNT, lines, close === "stated" ? { date: "2026-11-25", clp: CLOSE_CLP, usd: null } : null)],
        undefined,
        observedAt
      ),
      `card-movements-vitest-restate-${++feedSeq}.json`
    ).accounts[0]!;
  }

  /** The card's latest import batch log (the counters `insertLines` writes). */
  function lastBatchLog(): Record<string, unknown> {
    const row = db
      .prepare(`SELECT raw_text FROM import_batches WHERE raw_text LIKE ? ORDER BY id DESC LIMIT 1`)
      .get(`%"account_id":${accountId},%`) as { raw_text: string };
    return JSON.parse(row.raw_text) as Record<string, unknown>;
  }

  const planCountOnFlow = (flowId: number) =>
    (db.prepare(`SELECT COUNT(*) AS n FROM cc_installment_purchases WHERE flow_id = ?`).get(flowId) as { n: number }).n;

  type LineRow = { id: number; merchant: string; transaction_date: string; amount: number; flow_id: number; cuota_purchase_kind: string | null };
  function cardLines(): LineRow[] {
    return db
      .prepare(
        `SELECT l.id, l.merchant, l.transaction_date, ${minorAmountSql("l.amount_minor", "l.currency")} AS amount, l.flow_id, l.cuota_purchase_kind
         FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE s.account_id = ? ORDER BY l.id`
      )
      .all(accountId) as LineRow[];
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-28T15:00:00Z"));
    const bucket = db
      .prepare(`SELECT id FROM asset_groups WHERE slug IN ('credit_card', 'credit_cards__credit_card') LIMIT 1`)
      .get() as { id: number };
    const importKey = `credit_card_master|santander|vitest-listing-restate-${LAST4}`;
    accountId = Number(
      db
        .prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, 'Vitest · listing restate', ?, ?)`)
        .run(bucket.id, importKey, importKey).lastInsertRowid
    );
    db.prepare(
      `INSERT INTO credit_card_account_config (account_id, billing_cycle_start_day, billing_cycle_end_day, card_last4, issuer)
       VALUES (?, 21, 20, ?, 'santander')`
    ).run(accountId, LAST4);
    db.prepare(
      `INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, period_from, period_to,
         card_last4, layout, currency, monto_facturado_minor, next_period_from, next_period_to)
       VALUES (?, ?, 'vitest-listing-restate 2026-11-25 clp.pdf', '25/11/2026', '25/10/2026', '25/11/2026', ?, 'compact', 'clp', ?, '25/11/2026', '24/12/2026')`
    ).run(accountId, CARD_GROUP, LAST4, CLOSE_CLP);
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vitest-listing-restate-"));
    const identifiers = path.join(tmpDir, "organize-identifiers.json");
    fs.writeFileSync(identifiers, JSON.stringify({ santander_80_account_to_card_last4: { [BANK_ACCOUNT]: LAST4 } }));
    process.env.NW_TRACKER_ORGANIZE_IDENTIFIERS = identifiers;
  });

  afterEach(() => {
    vi.useRealTimers();
    const plans = `SELECT id FROM cc_installment_purchases WHERE account_id = ?`;
    db.prepare(`DELETE FROM cc_installment_payments WHERE purchase_id IN (${plans})`).run(accountId);
    db.prepare(`DELETE FROM cc_feed_installment_plans WHERE purchase_id IN (${plans})`).run(accountId);
    db.prepare(`DELETE FROM cc_installment_purchases WHERE account_id = ?`).run(accountId);
    db.prepare(`DELETE FROM cc_feed_billing_closes WHERE account_id = ?`).run(accountId);
    db.prepare(`DELETE FROM cc_billing_month_metrics WHERE account_id = ?`).run(accountId);
    db.prepare(`DELETE FROM cc_owed_anchors WHERE account_id = ?`).run(accountId);
    db.prepare(`DELETE FROM valuations WHERE account_id = ?`).run(accountId);
    db.prepare(`DELETE FROM flow_categories WHERE account_id = ?`).run(accountId);
    db.prepare(`DELETE FROM flow_notes WHERE account_id = ?`).run(accountId);
    db.prepare(`DELETE FROM cc_statements WHERE account_id = ?`).run(accountId);
    db.prepare(`DELETE FROM import_batches WHERE raw_text LIKE ?`).run(`%"account_id":${accountId},%`);
    db.prepare(`DELETE FROM credit_card_account_config WHERE account_id = ?`).run(accountId);
    db.prepare(`DELETE FROM accounts WHERE id = ?`).run(accountId);
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (prevIdentifiers == null) delete process.env.NW_TRACKER_ORGANIZE_IDENTIFIERS;
    else process.env.NW_TRACKER_ORGANIZE_IDENTIFIERS = prevIdentifiers;
  });

  it("keeps each plan alone on its own line, its days, arrival and key; the one-shot stays; nothing new; a repeat writes nothing", () => {
    // 1. The purchases arrive as plain rows under the cut name; the one-shot B the next day.
    const first = feed(
      [plain("2026-11-26", CUT, A), plain("2026-11-26", CUT, A), plain("2026-11-26", CUT, B), plain("2026-11-26", CUT, B), plain("2026-11-27", CUT, B)],
      "2026-11-27T01:00:00.000Z"
    );
    expect(first.inserted).toBe(5);
    const written = cardLines();
    expect(written).toHaveLength(5);
    const oneShot = written.find((l) => l.transaction_date === "27/11/2026")!;
    const converted = written.filter((l) => l.id !== oneShot.id);

    // 2. Each of the four is converted by hand into its own 12-cuota plan.
    const plans = converted.map((l) => convertStatementLineToInstallmentPurchase(accountId, l.id, 12).id);
    const planRows = () =>
      plans.map(
        (id) =>
          db.prepare(`SELECT id, purchase_date, first_due_month, flow_id FROM cc_installment_purchases WHERE id = ?`).get(id) as {
            id: number;
            purchase_date: string;
            first_due_month: string | null;
            flow_id: number;
          }
      );
    const plansBefore = planRows();
    const linesBefore = cardLines();
    const flowOf = new Map(linesBefore.map((l) => [l.id, l.flow_id]));
    converted.forEach((l, i) => expect(flowOf.get(l.id)).toBe(plansBefore[i]!.flow_id));
    const arrivals = new Map(linesBefore.map((l) => [l.id, flowArrival(l.flow_id)]));

    // 3. The bank re-lists the four as N/CUOTAS PRECIO CONTADO under the full name, a day later,
    //    beside the one-shot B as it was.
    vi.setSystemTime(new Date("2026-11-30T15:00:00Z"));
    const relisting = [
      contado("2026-11-27", FULL, A),
      contado("2026-11-27", FULL, A),
      contado("2026-11-27", FULL, B),
      contado("2026-11-27", FULL, B),
      plain("2026-11-27", CUT, B),
    ];
    const second = feed(relisting, "2026-11-30T01:00:00.000Z");
    expect(second.inserted).toBe(0);
    expect(second.cuota_lines_tagged).toBe(0);
    expect(second.plans_created).toEqual([]);
    expect(second.mirror?.removed).toEqual([]);
    expect(second.annulled).toEqual([]);
    expect(second.listing_plan).toMatchObject({ exact_key: 1, inserted: 0, skipped: [], ambiguous: [], unpaired_line_ids: [] });
    expect(second.listing_plan!.restated.map((r) => [r.line_id, r.rule]).sort()).toEqual(
      converted.map((l) => [l.id, "plan_line"]).sort()
    );

    const after = cardLines();
    // Nothing deleted, nothing new: the same five lines.
    expect(after.map((l) => l.id)).toEqual(linesBefore.map((l) => l.id));
    for (const l of after) {
      // Each line keeps its flow and arrival stamp.
      expect(l.flow_id).toBe(flowOf.get(l.id));
      expect(flowArrival(l.flow_id)).toEqual(arrivals.get(l.id));
      // A plan's line is never tagged as a cuota purchase waiting for its count.
      expect(l.cuota_purchase_kind).toBeNull();
    }
    // The converted lines take the bank's wording and day; the one-shot stays as it was.
    for (const l of after.filter((x) => x.id !== oneShot.id)) {
      expect([l.merchant, l.transaction_date]).toEqual([FULL, "27/11/2026"]);
    }
    expect(after.find((l) => l.id === oneShot.id)).toMatchObject({ merchant: CUT, transaction_date: "27/11/2026", amount: B });
    // Each plan stays alone on its own line's flow, keeps the day it was bought, and its flow still
    // answers to the plan's key. Its first cuota is pinned from the row's type through its line (the
    // type-aware nudge: a precio contado bills in the purchase's own cycle, which the manual guess
    // already read), never from the re-dated row's day.
    expect(planRows()).toEqual(plansBefore.map((p) => ({ ...p, first_due_month: "2026-12" })));
    expect(plansBefore.every((p) => p.first_due_month == null && p.purchase_date === "2026-11-26")).toBe(true);
    expect(second.first_due_nudges.map((n) => [n.purchase_id, n.from, n.to, n.rule]).sort()).toEqual(
      plans.map((id) => [id, null, "2026-12", "feed_type"]).sort()
    );
    for (const p of plansBefore) {
      expect(db.prepare(`SELECT COUNT(*) AS n FROM cc_installment_purchases WHERE flow_id = ?`).get(p.flow_id)).toEqual({ n: 1 });
      expect(flowIdForKey(`installment:${p.id}`)).toBe(p.flow_id);
    }
    expect(db.prepare(`SELECT COUNT(*) AS n FROM cc_installment_purchases WHERE flow_id = ?`).get(oneShot.flow_id)).toEqual({ n: 0 });

    // 4. The same listing again writes nothing.
    const snapshot = () => ({
      lines: db
        .prepare(
          `SELECT l.*, ${minorAmountSql("l.amount_minor", "l.currency")} AS amount, ${minorAmountSql("l.cuota_amount_minor", "l.currency")} AS cuota_amount FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE s.account_id = ? ORDER BY l.id`
        )
        .all(accountId),
      plans: planRows(),
      evidence: db
        .prepare(
          `SELECT e.*, ${minorAmountSql("e.stated_amount_minor", "e.stated_currency")} AS stated_amount FROM flow_evidence e JOIN cc_statement_lines l ON l.id = e.source_row_id AND e.source_table = 'cc_statement_lines'
           JOIN cc_statements s ON s.id = l.statement_id WHERE s.account_id = ? ORDER BY e.id`
        )
        .all(accountId),
    });
    const before = snapshot();
    const third = feed(relisting, "2026-11-30T02:00:00.000Z");
    expect(third.inserted).toBe(0);
    expect(third.listing_plan).toMatchObject({ exact_key: 5, restated: [], inserted: 0, moved_line_ids: [] });
    expect(snapshot()).toEqual(before);
  });
  for (const close of ["stated", "none"] as const) {
    it(`identical purchases, one converted to cuotas, both re-dated and reworded: two restates, the plan stays on its line (${close === "stated" ? "proved" : "unproved"} pesos)`, () => {
      feed([plain("2026-11-26", CUT, B), plain("2026-11-26", CUT, B)], "2026-11-27T01:00:00.000Z");
      const [l1, l2] = cardLines();
      const plan = convertStatementLineToInstallmentPurchase(accountId, l1!.id, 12).id;
      const planFlow = (db.prepare(`SELECT flow_id FROM cc_installment_purchases WHERE id = ?`).get(plan) as { flow_id: number }).flow_id;
      expect(cardLines().find((l) => l.id === l1!.id)!.flow_id).toBe(planFlow);

      vi.setSystemTime(new Date("2026-11-30T15:00:00Z"));
      const again = feed([plain("2026-11-27", FULL, B), plain("2026-11-27", FULL, B)], "2026-11-30T01:00:00.000Z", close);
      expect(again.listing_plan).toMatchObject({ inserted: 0, skipped: [], ambiguous: [], unpaired_line_ids: [] });
      expect(again.listing_plan!.restated.map((r) => r.line_id).sort()).toEqual([l1!.id, l2!.id].sort());
      expect(again.mirror?.removed ?? []).toEqual([]);
      const after = cardLines();
      expect(after.map((l) => [l.id, l.merchant, l.transaction_date])).toEqual([
        [l1!.id, FULL, "27/11/2026"],
        [l2!.id, FULL, "27/11/2026"],
      ]);
      // The plan stays alone on its line's flow; the other line keeps its own.
      expect(after[0]!.flow_id).toBe(planFlow);
      expect(planCountOnFlow(planFlow)).toBe(1);
      expect(after[1]!.flow_id).toBe(l2!.flow_id);
      expect(planCountOnFlow(l2!.flow_id)).toBe(0);
    });
  }

  it("a restate patches the line's plastic from a row that names one, and keeps it when the row names none", () => {
    // The last statement prints the additional card (what makes a feed row's «additional» its plastic).
    const closed = db.prepare(`SELECT id FROM cc_statements WHERE account_id = ? AND source_pdf LIKE 'vitest-listing-restate %'`).get(accountId) as { id: number };
    db.prepare(
      `INSERT INTO cc_statement_lines (statement_id, transaction_date, merchant, amount_minor, installment_flag, dedupe_key, origin_card_last4)
       VALUES (?, '15/11/2026', 'KIOSKO VITEST', 1000, 0, 'vitest-listing-restate-additional', '4999')`
    ).run(closed.id);
    const additional = { ...plain("2026-11-26", CUT, B), holder: "additional" as const };
    feed([additional], "2026-11-27T01:00:00.000Z");
    const line = cardLines().find((l) => l.merchant === CUT);
    const origin = () => (db.prepare(`SELECT origin_card_last4 FROM cc_statement_lines WHERE id = ?`).get(line!.id) as { origin_card_last4: string | null }).origin_card_last4;
    expect(origin()).toBe("4999");
    // The same row again: nothing to patch.
    feed([additional], "2026-11-27T02:00:00.000Z");
    expect(origin()).toBe("4999");
    expect(lastBatchLog()).toMatchObject({ linesOriginCardPatched: 0 });
    // A row that names no plastic (a pending feed row) keeps the additional card's: «not stated» is
    // not «Titular».
    feed([plain("2026-11-26", CUT, B)], "2026-11-27T03:00:00.000Z");
    expect(origin()).toBe("4999");
    expect(lastBatchLog()).toMatchObject({ linesOriginCardPatched: 0 });
    // A «Titular» row moves it to the card's own, counted.
    feed([{ ...plain("2026-11-26", CUT, B), holder: "titular" as const }], "2026-11-27T03:30:00.000Z");
    expect(origin()).toBe(LAST4);
    expect(lastBatchLog()).toMatchObject({ linesOriginCardPatched: 1 });
    // The additional card's row patches it back, counted.
    feed([additional], "2026-11-27T04:00:00.000Z");
    expect(origin()).toBe("4999");
    expect(lastBatchLog()).toMatchObject({ linesOriginCardPatched: 1 });
  });

  it("a line whose flow holds two cuota plans throws, naming the line and the plans", () => {
    feed([plain("2026-11-26", CUT, A)], "2026-11-27T01:00:00.000Z");
    const [line] = cardLines();
    const plan = convertStatementLineToInstallmentPurchase(accountId, line!.id, 12).id;
    const flowId = (db.prepare(`SELECT flow_id FROM cc_installment_purchases WHERE id = ?`).get(plan) as { flow_id: number }).flow_id;
    const second = Number(
      db
        .prepare(
          `INSERT INTO cc_installment_purchases (account_id, card_group, canonical_row_id, purchase_date, total_amount_minor, currency, cuotas_totales, merchant, source)
           VALUES (?, ?, 'vitest-listing-restate-second-plan', '2026-11-26', ?, 'clp', 6, ?, 'manual')`
        )
        .run(accountId, CARD_GROUP, toMinorIn(A, "clp"), CUT).lastInsertRowid
    );
    db.prepare(`UPDATE cc_installment_purchases SET flow_id = ? WHERE id = ?`).run(flowId, second);
    expect(planCountOnFlow(flowId)).toBe(2);

    vi.setSystemTime(new Date("2026-11-30T15:00:00Z"));
    const ids = [plan, second].sort((a, b) => a - b).join(", ");
    expect(() => feed([plain("2026-11-27", FULL, A)], "2026-11-30T01:00:00.000Z")).toThrow(
      new RegExp(`card line ${line!.id}: its flow holds several cuota plans \\(${ids}\\).*split the plans onto their own flows`)
    );
  });

  it("a restate moves a line listed before the close into the row's bucket (lines_moved_forward)", () => {
    // A purchase listed before the close, in the closing month's open bucket under the feed's key.
    feed([plain("2026-11-26", CUT, B)], "2026-11-27T01:00:00.000Z", "none");
    const [line] = cardLines();
    const bucketOf = (id: number) =>
      (db.prepare(`SELECT s.source_pdf FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE l.id = ?`).get(id) as { source_pdf: string }).source_pdf;
    const earlier = Number(
      db
        .prepare(
          `INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, card_last4, layout, currency)
           VALUES (?, ?, 'import:web-paste|open|2026-11|clp', '25/11/2026', ?, 'compact', 'clp')`
        )
        .run(accountId, CARD_GROUP, LAST4).lastInsertRowid
    );
    db.prepare(`UPDATE cc_statement_lines SET statement_id = ? WHERE id = ?`).run(earlier, line!.id);
    const before = bucketOf(line!.id);
    // The listing with its close: the row belongs to the next facturación, its line moves there in place.
    const withClose = feed([plain("2026-11-26", CUT, B)], "2026-11-27T02:00:00.000Z");
    expect(withClose.listing_plan).toMatchObject({ exact_key: 1, inserted: 0, moved_line_ids: [line!.id] });
    expect(withClose.feed_close?.lines_moved_forward).toBe(1);
    expect(bucketOf(line!.id)).not.toBe(before);
    expect(cardLines().map((l) => [l.id, l.flow_id])).toEqual([[line!.id, line!.flow_id]]);
  });

  it("a re-dating restate purges the daily stamps its old day contradicts", () => {
    feed([plain("2026-11-26", CUT, B)], "2026-11-27T01:00:00.000Z");
    const stamp = db.prepare(`INSERT OR REPLACE INTO valuations (account_id, as_of_date, value, currency) VALUES (?, ?, ?, 'clp')`);
    stamp.run(accountId, "2026-11-24", 111_111);
    stamp.run(accountId, "2026-11-27", 222_222);
    vi.setSystemTime(new Date("2026-11-30T15:00:00Z"));
    // The bank re-dates the purchase two days later: evidence moved from the 26th, so the stamp of
    // the 27th (between the old and the new day) is contradicted; the 24th's is not.
    const again = feed([plain("2026-11-28", CUT, B)], "2026-11-30T01:00:00.000Z");
    expect(again.listing_plan!.restated).toEqual([expect.objectContaining({ rule: "reworded", date: "2026-11-28" })]);
    const dates = (db.prepare(`SELECT as_of_date FROM valuations WHERE account_id = ?`).all(accountId) as { as_of_date: string }[]).map((r) => r.as_of_date);
    expect(dates).toContain("2026-11-24");
    expect(dates).not.toContain("2026-11-27");
  });
});
