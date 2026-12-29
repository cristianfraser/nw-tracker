import { describe, expect, it } from "vitest";
import type { CardPlanForMatching } from "./purchases.js";
import {
  assertListingLinePlanInvariant,
  listingRowsCountedOnOpenCycle,
  planListingLines,
  type ListingLinePlan,
  type ListingLinePlanInput,
  type ListingPlanFileLine,
  type ListingPlanRow,
} from "./listingLinePlan.js";

// Synthetic merchants and amounts only. The plan's 2026-12-01 Santander incident, in shape: two
// pairs of identical purchases (A, B) converted to cuotas, listed again re-dated, under the full
// name and typed «N/CUOTAS PRECIO CONTADO», beside a one-shot B of the same amount.
const CUT_A = "TIENDA VITEST A"; // 15 characters: the feed's pending cut
const FULL_A = "TIENDA VITEST ALAMEDA 1234";
const CUT_B = "COMERCIO VITEST";
const FULL_B = "COMERCIO VITEST BELLAVISTA";

let seq = 0;
function row(
  date: string,
  merchant: string,
  amount: number,
  opts: { key?: string; type?: string | null; currency?: string; role?: ListingPlanRow["role"]; repeat?: boolean } = {}
): ListingPlanRow {
  const key = opts.key ?? `row-${++seq}`;
  return {
    key,
    keys: opts.repeat ? [] : [key],
    statement_key: "bucket",
    bucket_month: "2026-12",
    currency: opts.currency ?? "clp",
    amount,
    merchant,
    date,
    type: opts.type ?? null,
    role: opts.role ?? (amount > 0 ? "charge" : "credit"),
    repeat: opts.repeat ?? false,
    payment_like: false,
  };
}

function fileLine(
  id: number,
  date: string,
  merchant: string,
  amount: number,
  opts: Partial<Omit<ListingPlanFileLine, "id" | "date" | "merchant" | "amount">> = {}
): ListingPlanFileLine {
  return {
    id,
    statement_id: 1,
    source: "listing",
    bucket_month: "2026-12",
    in_window: true,
    dedupe_key: `line-${id}`,
    currency: "clp",
    amount,
    merchant,
    date,
    type: null,
    role: "charge",
    under_plan: false,
    installment: false,
    planted_payment: null,
    ...opts,
  };
}

function input(rows: ListingPlanRow[], lines: ListingPlanFileLine[], opts: Partial<ListingLinePlanInput> = {}): ListingLinePlanInput {
  return {
    account_id: 1,
    rows,
    lines,
    plans: [],
    annulments: [],
    proved_currencies: new Set(["clp"]),
    window_days: 4,
    planted_window: { daysBefore: 0, daysAfter: 3 },
    other_payments: [],
    payment_evidence: [],
    paste: false,
    restates: true,
    relist: null,
    recurring_pending: null,
    ...opts,
  };
}

/** Each row's outcome, compact: `restate:<line>:<rule>` / `insert` / `skip:<reason>`. */
function outcomes(plan: ListingLinePlan): string[] {
  return plan.rows.map((o) =>
    o.kind === "restate" ? `restate:${o.line_id}:${o.rule}` : o.kind === "insert" ? "insert" : `skip:${o.reason}`
  );
}

function linePlan(id: number, merchant: string, total: number, purchaseDate: string, ownLines: number[] = []): CardPlanForMatching {
  return {
    id,
    purchase_date: purchaseDate,
    total_amount: total,
    currency: "clp",
    cuotas_totales: 12,
    merchant,
    twin_index: 0,
    source: "manual",
    cuota_split: { split: "round_half_up_last_absorbs", evidenced: true },
    printed_cuotas: [],
    ...(ownLines.length > 0 ? { own_line_ids: ownLines } : {}),
  };
}

describe("listing line planner", () => {
  it("restates converted twins re-dated, reworded and re-typed onto their own plan lines, in order", () => {
    const lines = [
      fileLine(11, "2026-11-28", CUT_A, 120_000, { under_plan: true }),
      fileLine(12, "2026-11-28", CUT_A, 120_000, { under_plan: true }),
    ];
    const rows = [
      row("2026-11-29", FULL_A, 120_000, { type: "precio_contado" }),
      row("2026-11-29", FULL_A, 120_000, { type: "precio_contado" }),
    ];
    const plan = planListingLines(input(rows, lines));
    expect(outcomes(plan)).toEqual(["restate:11:plan_line", "restate:12:plan_line"]);
    expect(plan.ambiguous).toEqual([]);
    expect(plan.unpaired_line_ids).toEqual([]);
  });

  it("a converted line re-listed as a cuota purchase is its plan's line", () => {
    const plan = planListingLines(
      input([row("2026-11-29", FULL_A, 120_000, { type: "precio_contado" })], [fileLine(11, "2026-11-28", CUT_A, 120_000, { under_plan: true })])
    );
    expect(outcomes(plan)).toEqual(["restate:11:plan_line"]);
  });

  it("a one-shot beside cuota purchases of its amount keeps its own row, the plans' lines take the cuota rows", () => {
    // The one-shot B listed again exactly (its COMPRA NORMAL row under the cut name), the two
    // converted B purchases re-listed as N/CUOTAS under the full name a day later.
    const lines = [
      fileLine(21, "2026-11-28", CUT_B, 45_000, { under_plan: true }),
      fileLine(22, "2026-11-28", CUT_B, 45_000, { under_plan: true }),
      fileLine(23, "2026-11-29", CUT_B, 45_000, { dedupe_key: "oneshot-b" }),
    ];
    const rows = [
      row("2026-11-29", FULL_B, 45_000, { type: "precio_contado" }),
      row("2026-11-29", FULL_B, 45_000, { type: "precio_contado" }),
      row("2026-11-29", CUT_B, 45_000, { key: "oneshot-b" }),
    ];
    expect(outcomes(planListingLines(input(rows, lines)))).toEqual(["restate:21:plan_line", "restate:22:plan_line", "restate:23:exact_key"]);

    // The same, all on one day and the one-shot re-dated: it still pairs its plain row (the same
    // listing type first), never a cuota row.
    const sameDay = [
      fileLine(21, "2026-11-28", CUT_B, 45_000, { under_plan: true }),
      fileLine(22, "2026-11-28", CUT_B, 45_000, { under_plan: true }),
      fileLine(23, "2026-11-28", CUT_B, 45_000),
    ];
    const sameDayRows = [
      row("2026-11-28", FULL_B, 45_000, { type: "precio_contado" }),
      row("2026-11-29", CUT_B, 45_000),
      row("2026-11-28", FULL_B, 45_000, { type: "precio_contado" }),
    ];
    expect(outcomes(planListingLines(input(sameDayRows, sameDay)))).toEqual(["restate:21:plan_line", "restate:23:reworded", "restate:22:plan_line"]);
  });

  it("three identical rows are three lines", () => {
    const three = () => [row("2026-11-20", "CAFE VITEST", 3_500), row("2026-11-20", "CAFE VITEST", 3_500), row("2026-11-20", "CAFE VITEST", 3_500)];
    expect(outcomes(planListingLines(input(three(), [])))).toEqual(["insert", "insert", "insert"]);

    // Two on file under their keys, the third new.
    const rows = three();
    const lines = [
      fileLine(31, "2026-11-20", "CAFE VITEST", 3_500, { dedupe_key: rows[0]!.key }),
      fileLine(32, "2026-11-20", "CAFE VITEST", 3_500, { dedupe_key: rows[1]!.key }),
    ];
    expect(outcomes(planListingLines(input(rows, lines)))).toEqual(["restate:31:exact_key", "restate:32:exact_key", "insert"]);

    // All three re-dated by the bank: three identical lines, three identical rows, paired in order.
    const moved = [31, 32, 33].map((id) => fileLine(id, "2026-11-19", "CAFE VITEST", 3_500));
    expect(outcomes(planListingLines(input(three(), moved)))).toEqual(["restate:31:reworded", "restate:32:reworded", "restate:33:reworded"]);
  });

  it("pairs a 15-character cut with its full name, and a pending authorization with its settled row on its day", () => {
    const cut = planListingLines(
      input([row("2026-11-11", "MERPAGO*PRUEBASCANALDEVEN", 25_000)], [fileLine(41, "2026-11-10", "MERPAGO*PRUEBAS", 25_000)])
    );
    expect(outcomes(cut)).toEqual(["restate:41:reworded"]);

    const settled = planListingLines(input([row("2026-11-30", "ZORBA 7204", 18_000)], [fileLine(42, "2026-11-30", "ZORBA", 18_000)]));
    expect(outcomes(settled)).toEqual(["restate:42:reworded"]);
    // Another shop of the amount on the same day is another purchase (an unproved currency keeps the line).
    const otherShop = planListingLines(
      input([row("2026-11-30", "PELUQUERIA VITEST", 18_000)], [fileLine(42, "2026-11-30", "ZORBA", 18_000)], { proved_currencies: new Set() })
    );
    expect(outcomes(otherShop)).toEqual(["insert"]);
    expect(otherShop.unpaired_line_ids).toEqual([42]);
  });

  it("a hand paste's cut row never restates a line holding the full name", () => {
    const plan = planListingLines(
      input([row("2026-11-10", "MERPAGO*PRUEBAS", 25_000)], [fileLine(41, "2026-11-11", "MERPAGO*PRUEBASCANALDEVEN", 25_000)], { paste: true })
    );
    expect(outcomes(plan)).toEqual(["skip:paste_cut_of_fuller"]);
  });

  it("reports an ambiguous pair and pairs nothing, without failing", () => {
    const plan = planListingLines(
      input([row("2026-11-10", "UBER VITEST", 7_000), row("2026-11-12", "UBER VITEST", 7_000)], [fileLine(51, "2026-11-11", "UBER VITEST", 7_000)], {
        proved_currencies: new Set(),
      })
    );
    expect(outcomes(plan)).toEqual(["insert", "insert"]);
    expect(plan.ambiguous).toEqual([
      { pass: "reworded", row_keys: [plan.rows[0]!.row_key], line_ids: [51] },
      { pass: "reworded", row_keys: [plan.rows[1]!.row_key], line_ids: [51] },
    ]);
    expect(plan.unpaired_line_ids).toEqual([51]);
  });

  it("restates under another name or amount only in a currency the listing proves complete", () => {
    const rows = () => [row("2026-11-10", "SUPERMERCADO VITEST LTDA.", 18_636)];
    const lines = [fileLine(61, "2026-11-10", "EXPRESS VITEST", 18_636)];
    expect(outcomes(planListingLines(input(rows(), lines)))).toEqual(["restate:61:restatement"]);
    expect(outcomes(planListingLines(input(rows(), lines, { proved_currencies: new Set() })))).toEqual(["insert"]);

    // The same shop at another amount is never restated, even in a proved currency: a settled
    // pre-authorization and a voided purchase beside a new one read alike. The row is a new line,
    // the line is left for the mirror.
    const settle = planListingLines(input([row("2026-11-12", "HOTEL VITEST", 51_000)], [fileLine(62, "2026-11-10", "HOTEL VITEST", 50_000)]));
    expect(outcomes(settle)).toEqual(["insert"]);
    expect(settle.unpaired_line_ids).toEqual([62]);
    expect(settle.ambiguous).toEqual([]);
  });

  it("identical rows take identical purchases' lines that differ only by a plan, pieces or a tag", () => {
    // Two identical purchases on file, one converted to cuotas (or tagged as a cuota purchase); the
    // bank re-dates and rewords both. Which row takes which line does not matter: both restate.
    for (const proved of [new Set(["clp"]), new Set<string>()]) {
      for (const other of [{ under_plan: true }, { type: "cuota_comercio" }]) {
        const lines = [fileLine(91, "2026-11-20", CUT_A, 30_000, other), fileLine(92, "2026-11-20", CUT_A, 30_000)];
        const rows = [row("2026-11-21", FULL_A, 30_000), row("2026-11-21", FULL_A, 30_000)];
        const plan = planListingLines(input(rows, lines, { proved_currencies: proved, plans: [linePlan(903, CUT_A, 30_000, "2026-11-20", [91])] }));
        // (A tagged line pairs after the untagged one: the same listing type first.)
        expect(outcomes(plan).sort()).toEqual(["restate:91:reworded", "restate:92:reworded"]);
        expect(plan.ambiguous).toEqual([]);
        expect(plan.unpaired_line_ids).toEqual([]);
      }
    }
    // More lines than identical rows: which lines the rows are is a real choice, reported.
    const three = [
      fileLine(91, "2026-11-20", CUT_A, 30_000, { under_plan: true }),
      fileLine(92, "2026-11-20", CUT_A, 30_000),
      fileLine(93, "2026-11-20", CUT_A, 30_000),
    ];
    const over = planListingLines(input([row("2026-11-21", FULL_A, 30_000), row("2026-11-21", FULL_A, 30_000)], three, { proved_currencies: new Set() }));
    expect(outcomes(over)).toEqual(["insert", "insert"]);
    expect(over.ambiguous).toEqual([{ pass: "reworded", row_keys: over.rows.map((o) => o.row_key), line_ids: [91, 92, 93] }]);
  });

  it("pairs dollar rows by exact key and reworded, as pesos", () => {
    const usd = { currency: "usd" };
    const rows = [row("2026-11-20", "STEAM VITEST", 19.99, { ...usd, key: "usd-key" }), row("2026-11-21", "APPLE.COM/BILL VITEST", 4.99, usd)];
    const lines = [
      fileLine(101, "2026-11-20", "STEAM VITEST", 19.99, { ...usd, dedupe_key: "usd-key" }),
      fileLine(102, "2026-11-20", "APPLE.COM/BILL", 4.99, usd),
    ];
    const plan = planListingLines(input(rows, lines, { proved_currencies: new Set(["usd"]) }));
    expect(outcomes(plan)).toEqual(["restate:101:exact_key", "restate:102:reworded"]);
    // Another dollar amount is another purchase.
    expect(outcomes(planListingLines(input([row("2026-11-21", "APPLE.COM/BILL VITEST", 5.99, usd)], [lines[1]!])))).toEqual(["insert"]);
  });

  it("a statement line holds one listed row, in any currency: the second equal row is another purchase", () => {
    for (const money of [{ currency: "usd", amount: 4.99 }, { currency: "clp", amount: 4_990 }]) {
      const { currency, amount } = money;
      const billed = (id: number, date = "2026-11-10") => fileLine(id, date, "APPLE.COM/BILL", amount, { currency, source: "statement", in_window: false });
      const listed = (date = "2026-11-10") => row(date, "APPLE.COM/BILL VITEST", amount, { currency });
      expect(outcomes(planListingLines(input([listed()], [billed(71)])))).toEqual(["skip:statement_line"]);
      expect(outcomes(planListingLines(input([listed(), listed()], [billed(71)])))).toEqual(["skip:statement_line", "insert"]);
      expect(outcomes(planListingLines(input([listed(), listed()], [billed(71), billed(72)])))).toEqual(["skip:statement_line", "skip:statement_line"]);
      expect(outcomes(planListingLines(input([listed("2026-11-12")], [billed(71)])))).toEqual(["insert"]);
    }
  });

  it("skips a row a statement line or a plan on file already is, and a planted charge's later listing", () => {
    const r1 = row("2026-11-10", "FARMACIA VITEST", 9_990);
    const r2 = row("2026-11-12", "MUNICIPALIDAD VITEST", 26_500);
    const r3 = row("2026-11-12", "EXPRESS VITEST, SANTIAGO", 12_340);
    const plan = planListingLines(
      input(
        [r1, r2, r3],
        [
          fileLine(71, "2026-11-10", "FARMACIA VITEST", 9_990, { source: "statement", in_window: false, dedupe_key: r1.key }),
          fileLine(72, "2026-11-10", "EXPRESS VITEST, SANTIAGO", 12_340, { role: "planted_charge" }),
        ],
        { plans: [linePlan(901, "MUNICIPALIDAD VITEST", 26_500, "2026-11-12")] }
      )
    );
    expect(outcomes(plan)).toEqual(["skip:statement_line", "skip:plan_on_file", "skip:planted_charge"]);
    expect(plan.rows[1]).toMatchObject({ plan_id: 901 });
  });

  it("a plan whose own line a row took stands for no other row of its facts", () => {
    const plans = [linePlan(902, CUT_B, 45_000, "2026-11-28", [21])];
    const rows = [row("2026-11-28", FULL_B, 45_000, { type: "precio_contado" }), row("2026-11-28", CUT_B, 45_000)];
    const plan = planListingLines(input(rows, [fileLine(21, "2026-11-28", CUT_B, 45_000, { under_plan: true })], { plans }));
    expect(outcomes(plan)).toEqual(["restate:21:plan_line", "insert"]);
  });

  it("re-lists a standing annulment onto the row's new line", () => {
    const plan = planListingLines(
      input([row("2026-11-11", "MERCADOLIBRE VITEST", 84_800)], [], {
        annulments: [{ id: 7, currency: "clp", amount: 84_800, merchant: "MERCADOLIBRE VITEST", purchase_date: "2026-11-10" }],
      })
    );
    expect(plan.rows).toEqual([{ kind: "insert", row_key: plan.rows[0]!.row_key, annulment_id: 7 }]);
  });

  it("holds the invariant: row side, line side, nothing claimed twice", () => {
    const rows = [row("2026-11-20", "CAFE VITEST", 3_500), row("2026-11-21", "PAN VITEST", 2_000)];
    const lines = [fileLine(81, "2026-11-20", "CAFE VITEST", 3_500), fileLine(82, "2026-11-15", "OTRO VITEST", 1_000)];
    const inp = input(rows, lines);
    const plan = planListingLines(inp);
    expect(outcomes(plan)).toEqual(["restate:81:reworded", "insert"]);
    expect(plan.unpaired_line_ids).toEqual([82]);
    // Row side: a row without an outcome.
    expect(() => assertListingLinePlanInvariant(inp, { ...plan, rows: plan.rows.slice(0, 1) })).toThrow(/1 outcomes for 2 rows/);
    // Nothing claimed twice.
    const twice: ListingLinePlan = {
      ...plan,
      rows: [plan.rows[0]!, { kind: "restate", row_key: rows[1]!.key, line_id: 81, rule: "reworded", keep_statement_id: null }],
    };
    expect(() => assertListingLinePlanInvariant(inp, twice)).toThrow(/line 81 claimed by two rows/);
    // Line side: an in-window line of a proved currency that is neither a row's nor named unpaired.
    expect(() => assertListingLinePlanInvariant(inp, { ...plan, unpaired_line_ids: [] })).toThrow(/in-window line 82/);
    // A line not on file.
    const ghost: ListingLinePlan = { ...plan, rows: [{ ...plan.rows[0]!, line_id: 99 } as ListingLinePlan["rows"][number], plan.rows[1]!] };
    expect(() => assertListingLinePlanInvariant(inp, ghost)).toThrow(/line 99, which is not on file/);
  });

  it("a planted payment the bank lists in its own wording: the planted line restated (pass 4d); a planting writer holds instead", () => {
    const bankRow = { ...row("2026-11-21", "PAGO EN CAJA VITEST", -50_000), payment_like: true };
    const planted = fileLine(91, "2026-11-20", "PAGO", -50_000, { role: "planted_payment", planted_payment: { currency: "clp", amount: 50_000, paid_on: "2026-11-20" } });
    expect(outcomes(planListingLines(input([bankRow], [planted])))).toEqual(["restate:91:planted_payment"]);
    // Two planted payments of the money on different days (not interchangeable): nothing pairs, reported.
    const twin = { ...planted, id: 92, dedupe_key: "line-92", date: "2026-11-19", planted_payment: { currency: "clp", amount: 50_000, paid_on: "2026-11-19" } };
    const amb = planListingLines(input([bankRow], [planted, twin]));
    expect(outcomes(amb)).toEqual(["insert"]);
    expect(amb.ambiguous).toEqual([{ pass: "planted_payment", row_keys: [bankRow.key], line_ids: [91, 92] }]);
    // A writer that never restates (a receipt) holds a row a line on file stands for.
    const held = planListingLines(input([row("2026-11-20", "CAFE VITEST", 3_500)], [fileLine(93, "2026-11-20", "CAFE VITEST LAS CONDES", 3_500)], { restates: false }));
    expect(outcomes(held)).toEqual(["skip:held_by_line"]);
  });

  it("an automatic charge's pending listing (pass 4e): restated as the posted row, folded when both are on file, its row skipped", () => {
    const fits = (p: { merchant: string | null }, s: { merchant: string | null }) => (p.merchant === "CONVENIO VITEST" && s.merchant === "SEGURO VITEST" ? "seguro" : null);
    const pendingLine = fileLine(95, "2026-11-03", "CONVENIO VITEST", 21_000);
    const posted = row("2026-11-07", "SEGURO VITEST", 21_000);
    // The pending line on file, the posted row new: one line, restated.
    const a = planListingLines(input([posted], [pendingLine], { recurring_pending: fits, proved_currencies: new Set() }));
    expect(outcomes(a)).toEqual(["restate:95:recurring_pending"]);
    // Both rows listed together, only the pending line on file: the posted row restates it, the pending row is skipped.
    const pendingRow = row("2026-11-03", "CONVENIO VITEST", 21_000, { key: "line-95" });
    const b = planListingLines(input([pendingRow, posted], [pendingLine], { recurring_pending: fits }));
    expect(outcomes(b)).toEqual(["skip:recurring_pending", "restate:95:recurring_pending"]);
    // Both on file as lines of their own: the pending line folds into the posted one.
    const postedLine = fileLine(96, "2026-11-07", "SEGURO VITEST", 21_000);
    const postedRow = row("2026-11-07", "SEGURO VITEST", 21_000, { key: "line-96" });
    const c = planListingLines(input([pendingRow, postedRow], [pendingLine, postedLine], { recurring_pending: fits }));
    expect(outcomes(c)).toEqual(["skip:recurring_pending", "restate:96:exact_key"]);
    expect(c.folds).toEqual([{ from_line_id: 95, into_line_id: 96, reason: "recurring_pending", entry: "seguro" }]);
    expect(c.unpaired_line_ids).toEqual([]);
  });

  it("a payment being planted that a statement already bills (pass 3c): one line holds one payment", () => {
    const planting = (date: string): ListingPlanRow => ({ ...row(date, "PAGO", -50_000, { role: "credit" }), payment_like: true });
    const billed = (id: number, date: string) => fileLine(id, date, "MONTO CANCELADO", -50_000, { source: "statement", in_window: false, role: "credit" });
    const evidence = (l: ListingPlanFileLine) => ({ kind: `${l.source}_line` as const, line_id: l.id, statement_id: l.statement_id, currency: l.currency, amount: -l.amount, date: l.date! });
    const plan = (rows: ListingPlanRow[], lines: ListingPlanFileLine[], other: ListingLinePlanInput["other_payments"] = []) =>
      outcomes(planListingLines(input(rows, lines, { restates: false, other_payments: other, payment_evidence: lines.map(evidence) })));
    expect(plan([planting("2026-11-20")], [billed(60, "2026-11-22")])).toEqual(["skip:statement_line"]);
    // Another payment of the money, made first, is the line's; the one being planted has none.
    const earlier = { currency: "clp", amount: 50_000, paid_on: "2026-11-19", settled: true };
    expect(plan([planting("2026-11-20")], [billed(60, "2026-11-22")], [earlier])).toEqual(["insert"]);
    expect(plan([planting("2026-11-20")], [billed(60, "2026-11-19"), billed(61, "2026-11-22")], [earlier])).toEqual(["skip:statement_line"]);
    // One the bank only listed is planted: the next listing folds it.
    expect(plan([planting("2026-11-20")], [fileLine(62, "2026-11-22", "PAGO EN CAJA", -50_000, { role: "credit" })])).toEqual(["insert"]);
    // A payment too far before the line, or of other money, takes nothing.
    expect(plan([planting("2026-11-20")], [billed(60, "2026-11-22")], [{ ...earlier, paid_on: "2026-11-10" }, { ...earlier, amount: 40_000 }])).toEqual(["skip:statement_line"]);
    // A payment the statement states only in its header is on file too, unless another payment is that one.
    const header = { kind: "header" as const, line_id: null, statement_id: 1, currency: "clp", amount: 50_000, date: "2026-11-21" };
    const withHeader = (other: ListingLinePlanInput["other_payments"]) =>
      outcomes(planListingLines(input([planting("2026-11-20")], [], { restates: false, other_payments: other, payment_evidence: [header] })));
    expect(withHeader([])).toEqual(["skip:statement_header"]);
    expect(withHeader([earlier])).toEqual(["insert"]);
    // Two rows of one planting and one line: the line takes one.
    expect(plan([planting("2026-11-20"), planting("2026-11-21")], [billed(60, "2026-11-22")])).toEqual(["skip:statement_line", "insert"]);
  });

  it("a payment planted after the bank listed it (pass 4d): the planted line folds into the bank's own line", () => {
    const bankRow = { ...row("2026-11-21", "PAGO EN CAJA VITEST", -50_000, { key: "line-97" }), payment_like: true };
    const bankLine = fileLine(97, "2026-11-21", "PAGO EN CAJA VITEST", -50_000, { role: "credit" });
    const planted = fileLine(98, "2026-11-21", "PAGO", -50_000, { role: "planted_payment", planted_payment: { currency: "clp", amount: 50_000, paid_on: "2026-11-21" } });
    const plan = planListingLines(input([bankRow], [bankLine, planted]));
    expect(outcomes(plan)).toEqual(["restate:97:exact_key"]);
    expect(plan.folds).toEqual([{ from_line_id: 98, into_line_id: 97, reason: "planted_payment", entry: null }]);
    // A planting writer pairs no planted payment.
    expect(planListingLines(input([bankRow], [bankLine, planted], { restates: false })).folds).toEqual([]);
  });

  it("an annulment undone by hand (pass 1b): the first of twins re-listed is the annulment's, not held by the twin's line", () => {
    const annulment = { id: 7, currency: "clp", amount: 3_200, merchant: "VITEST TWIN", purchase_date: "2026-11-20" };
    const rows = [row("2026-11-20", "VITEST TWIN", 3_200, { key: "k" })];
    const twinLine = fileLine(71, "2026-11-20", "VITEST TWIN", 3_200, { dedupe_key: "k#dup1" });
    const undo = planListingLines(input(rows, [twinLine], { restates: false, annulments: [annulment], relist: { row_key: "k", annulment_id: 7 }, proved_currencies: new Set() }));
    expect(undo.rows).toEqual([{ kind: "insert", row_key: "k", annulment_id: 7 }]);
    // Without the relist the twin's line holds the row (the old failure).
    expect(outcomes(planListingLines(input(rows, [twinLine], { restates: false, annulments: [annulment], proved_currencies: new Set() })))).toEqual(["skip:held_by_line"]);
  });

  it("a planting source reaches a reworded line only on the row's day, and takes no planted charge", () => {
    const line = fileLine(72, "2026-11-18", "VITEST SHOP LAS CONDES", 5_400);
    const later = row("2026-11-20", "VITEST SHOP", 5_400);
    expect(outcomes(planListingLines(input([later], [line], { restates: false })))).toEqual(["insert"]);
    expect(outcomes(planListingLines(input([later], [line])))).toEqual(["restate:72:reworded"]);
    expect(outcomes(planListingLines(input([row("2026-11-18", "VITEST SHOP", 5_400)], [line], { restates: false })))).toEqual(["skip:held_by_line"]);
    const planted = fileLine(73, "2026-11-19", "VITEST SHOP", 5_400, { role: "planted_charge" });
    expect(outcomes(planListingLines(input([later], [planted], { restates: false, proved_currencies: new Set() })))).toEqual(["insert"]);
    expect(outcomes(planListingLines(input([later], [planted], { proved_currencies: new Set() })))).toEqual(["skip:planted_charge"]);
  });

  it("an automatic charge whose posted row stands on a cuota plan's line: nothing folds into it, reported", () => {
    const fits = (p: { merchant: string | null }, s: { merchant: string | null }) => (p.merchant === "CONVENIO VITEST" && s.merchant === "SEGURO VITEST" ? "seguro" : null);
    const pendingLine = fileLine(95, "2026-11-03", "CONVENIO VITEST", 21_000);
    const postedLine = fileLine(96, "2026-11-07", "SEGURO VITEST", 21_000, { under_plan: true });
    const pendingRow = row("2026-11-03", "CONVENIO VITEST", 21_000, { key: "line-95" });
    const postedRow = row("2026-11-07", "SEGURO VITEST", 21_000, { key: "line-96" });
    const plan = planListingLines(input([pendingRow, postedRow], [pendingLine, postedLine], { recurring_pending: fits }));
    expect(outcomes(plan)).toEqual(["restate:95:exact_key", "restate:96:exact_key"]);
    expect(plan.folds).toEqual([]);
    expect(plan.recurring).toEqual([expect.objectContaining({ pending_line_id: 95, outcome: "left_plan_line" })]);
    // The invariant refuses a fold into a plan's line.
    const inp = input([pendingRow, postedRow], [pendingLine, postedLine], { recurring_pending: fits });
    expect(() =>
      assertListingLinePlanInvariant(inp, {
        ...plan,
        rows: [{ kind: "skip", row_key: "line-95", reason: "recurring_pending", line_id: null, plan_id: null, annulment_id: null }, plan.rows[1]!],
        folds: [{ from_line_id: 95, into_line_id: 96, reason: "recurring_pending", entry: "seguro" }],
      })
    ).toThrow(/a cuota plan's line/);
  });

  it("the rows the app counts: inserted and restated onto plain lines; never a plan's purchase, its line, a statement line's row or a repeat", () => {
    const plans = [linePlan(904, "VITEST CUOTAS", 120_000, "2026-10-02", [81])];
    const rows = [
      row("2026-11-20", "VITEST NEW", 4_000, { key: "new" }),
      row("2026-11-19", "VITEST ON FILE", 6_000, { key: "line-80" }),
      row("2026-11-18", "VITEST CUOTAS", 120_000, { key: "line-81" }),
      // The Lider site re-lists a billed cuota of the plan at its purchase day.
      row("2026-10-02", "VITEST CUOTAS", 10_000, { key: "relisted-cuota" }),
      row("2026-11-20", "VITEST NEW", 4_000, { key: "rep", repeat: true }),
      row("2026-11-10", "VITEST BILLED", 2_500, { key: "line-82" }),
    ];
    const lines = [
      fileLine(80, "2026-11-19", "VITEST ON FILE", 6_000),
      fileLine(81, "2026-11-18", "VITEST CUOTAS", 120_000, { under_plan: true }),
      fileLine(82, "2026-11-10", "VITEST BILLED", 2_500, { source: "statement", bucket_month: null, in_window: false }),
    ];
    const plan = planListingLines(input(rows, lines, { plans: [{ ...plans[0]!, own_line_ids: [] }, linePlan(905, "VITEST CUOTAS", 120_000, "2026-11-18", [81])] }));
    expect(outcomes(plan)).toEqual(["insert", "restate:80:exact_key", "restate:81:exact_key", "skip:plan_on_file", "skip:repeat", "skip:statement_line"]);
    expect(listingRowsCountedOnOpenCycle(input(rows, lines), plan).map((r) => r.row_key)).toEqual(["new", "line-80"]);
  });
});
