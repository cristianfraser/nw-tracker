import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CardListingLine } from "nw-tracker-contracts";
import { db } from "./db.js";
import { applyListing, listing, listingCard, listingLine } from "./test/cardListingPayloads.js";
import { convertStatementLineToInstallmentPurchase } from "./ccInstallmentManual.js";
import { flowArrival } from "./flows/flowFirstSeen.js";
import { flowIdForKey } from "./flows/flowIdentity.js";

/**
 * The 2026-12-01 Santander incident end to end, through the card feed (docs/listing-restate-plan.md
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

  function feed(lines: CardListingLine[], observedAt: string) {
    return applyListing(
      listing([listingCard(BANK_ACCOUNT, lines, { date: "2026-11-25", clp: CLOSE_CLP, usd: null })], undefined, observedAt),
      `card-movements-vitest-restate-${++feedSeq}.json`
    ).accounts[0]!;
  }

  type LineRow = { id: number; merchant: string; transaction_date: string; amount: number; flow_id: number; cuota_purchase_kind: string | null };
  function cardLines(): LineRow[] {
    return db
      .prepare(
        `SELECT l.id, l.merchant, l.transaction_date, l.amount, l.flow_id, l.cuota_purchase_kind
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
         card_last4, layout, currency, monto_facturado, next_period_from, next_period_to)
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
          `SELECT l.* FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE s.account_id = ? ORDER BY l.id`
        )
        .all(accountId),
      plans: planRows(),
      evidence: db
        .prepare(
          `SELECT e.* FROM flow_evidence e JOIN cc_statement_lines l ON l.id = e.source_row_id AND e.source_table = 'cc_statement_lines'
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
});
