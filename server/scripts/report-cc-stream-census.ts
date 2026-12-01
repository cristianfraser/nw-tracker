/**
 * Read-only census of a database COPY for the card statement streams
 * (docs/card-statement-streams-plan.md, S0): counts and statement ids only, never merchants or
 * amounts (a size is a magnitude bucket).
 *
 *   npx tsx scripts/report-cc-stream-census.ts --db=<absolute path to a COPY> [--out=<dir outside the repo>] [--now=<ISO instant>]
 *
 * (a) statement lines by line currency × statement currency × source kind, and the kinds whose
 *     statements mix currencies;
 * (b) statements by layout × currency × source kind × issuer, and every statement whose layout
 *     family (`international_usd` → international; `compact` / `wide` → national) disagrees with a
 *     currency rule — the card's primary currency → national, else international; or the one the
 *     reconcile applies today, pesos → national, else international —, with its source kind, year, whether the import gate enforces it (a corpus PDF
 *     or a statement JSON; OCR not told apart here, see `replay-cc-statement-reconcile.ts`) and
 *     which printed totals it carries;
 * (c) frame-currency statements with no printed billed total that share their `statement_date`
 *     with a statement in another currency of the same card that has lines: the pre-S2 frame
 *     branch (`facturadoFromStatement`, replaced by `streamStatementFacturado` in
 *     docs/card-statement-streams-plan.md S2) sums every line of that date (`billedOneShotLines`: one-shot lines of every
 *     statement of the date, named payments left out, divisas abonos kept, plan-superseded lines and
 *     contract summaries left out; `linesOfClose`: every cuota line of the date, summary rows a
 *     cuota line supersedes left out), so it counts the twin's lines, converted at the debt-frame
 *     rate — per statement: card, month, how many twin lines and the twin part's magnitude;
 * (d) statements not in the card's frame currency with `monto_pagado_anterior` set;
 * (e) the open month (`billingMonthForManualLedgerPurchase`, through
 *     `statementDatesForFacturacion` as `incrementalChargesForBillingMonth` reads it) and every
 *     stored open bucket on its own: the frame side and each other currency's side of what the
 *     open-month facturado sums (payment lines out, pending cuota purchases out of their own side),
 *     flagged where the sides' signs differ, and whether one clamp on the mixed sum (today) differs
 *     from a clamp per stream;
 * (f) cuota lines by line currency × statement currency; plans by plan currency × card frame;
 * (g) every table column (and schema text) holding an open bucket's document string
 *     `import:web-paste|open|…`, with row counts.
 *
 * Opening the copy through `db.ts` migrates it; nothing else is written. `--now` freezes the clock
 * (the open month reads «today»). `--out` writes `census.txt` and `census.json` there (refused
 * inside the repository); without it the census is printed only.
 */
import fs from "node:fs";
import path from "node:path";
import { cliArg, prepareCopyDbEnvironment, requireOutDirOutsideRepo } from "./lib/copyDbScript.js";

const argv = process.argv.slice(2);
const arg = (name: string) => cliArg(argv, name);
const outDir = arg("out") != null ? requireOutDirOutsideRepo(arg("out"), { requireEmpty: true }) : null;
prepareCopyDbEnvironment({ dbArg: arg("db"), label: "report-cc-stream-census", now: arg("now") });

const { db } = await import("../src/db.js");
const { chileCalendarTodayYmd } = await import("../src/chileDate.js");
const { ccIssuerSlugForMasterAccount } = await import("../src/ccIssuerForAccount.js");
const { cardBillingCurrency } = await import("../src/cards/cardCurrencies.js");
const { isCorpusPdfSourceKind, isJsonStatementSourceKind, isListingSourceKind } = await import("../src/ccStatementSourceKind.js");
const { billedOneShotLines, linesOfClose, supersededOneShotLineIds } = await import("../src/cards/purchases.js");
const { isCardPaymentLine, isDivisasAbonoPaymentLine } = await import("../src/ccPaymentLines.js");
const { debtCardLineFrameAmount } = await import("../src/ccExpenseAmountClp.js");
const { balanceUsdFxDateIso } = await import("../src/ccBillingBalances.js");
const { redundantInstallmentSummaryLineIds, isInstallmentContractSummaryMerchant } = await import("../src/ccInstallmentLineDedupe.js");
const { statementDatesForFacturacion } = await import("../src/cards/facturacionByStatementDate.js");
const { billingMonthForManualLedgerPurchase } = await import("../src/cards/facturacion.js");
const { pendingCuotaPurchaseLines } = await import("../src/ccBillingViews.js");
const { OPEN_WEB_PASTE_SOURCE_PREFIX, parseOpenWebPasteBillingMonth } = await import("../src/cards/openWebPasteSource.js");
const { isHomeCurrency } = await import("../src/displayUnits.js");

const out: string[] = [];
const json: Record<string, unknown> = {};
const say = (s = "") => out.push(s);
const countBy = <T>(xs: readonly T[], key: (x: T) => string): Record<string, number> => {
  const m: Record<string, number> = {};
  for (const x of xs) m[key(x)] = (m[key(x)] ?? 0) + 1;
  return Object.fromEntries(Object.keys(m).sort().map((k) => [k, m[k]!]));
};
const table = (title: string, rows: Record<string, number>) => {
  say(title);
  if (Object.keys(rows).length === 0) say("  (none)");
  for (const [k, n] of Object.entries(rows)) say(`  ${k}: ${n}`);
};
/** The order of magnitude of a frame amount (never the amount): «1e3–1e4», «<1», «0». */
const magnitude = (v: number): string => {
  const a = Math.abs(v);
  if (a === 0) return "0";
  if (a < 1) return "<1";
  const e = Math.floor(Math.log10(a));
  return `${v < 0 ? "−" : ""}1e${e}–1e${e + 1}`;
};

type Statement = {
  id: number;
  account_id: number;
  source_pdf: string;
  source_kind: string;
  statement_date: string;
  layout: string;
  currency: string;
  saldo_anterior: number | null;
  abono: number | null;
  compras_cargos: number | null;
  deuda_total: number | null;
  monto_facturado: number | null;
  monto_pagado_anterior: number | null;
  monto_pagado_anterior_date: string | null;
  period_to: string | null;
};
const masters = (db.prepare(`SELECT id FROM accounts WHERE import_key LIKE 'credit_card_master|%' ORDER BY id`).all() as { id: number }[]).map((r) => r.id);
const masterSet = new Set(masters);
const issuerOf = new Map(masters.map((id) => [id, ccIssuerSlugForMasterAccount(id)] as const));
const frameOf = new Map(masters.map((id) => [id, cardBillingCurrency(id)] as const));
const statements = (
  db
    .prepare(
      `SELECT id, account_id, source_pdf, source_kind, statement_date, layout, currency, saldo_anterior, abono, compras_cargos,
              deuda_total, monto_facturado, monto_pagado_anterior, monto_pagado_anterior_date, period_to
       FROM cc_statements ORDER BY id`
    )
    .all() as Statement[]
).filter((s) => masterSet.has(s.account_id));
const statementById = new Map(statements.map((s) => [s.id, s] as const));
const yearOf = (s: Statement) => {
  const m = /(\d{4})$/.exec(s.statement_date) ?? /^(\d{4})/.exec(s.statement_date);
  return m?.[1] ?? "?";
};
const gateEnforcesKind = (kind: string) => isCorpusPdfSourceKind(kind) || isJsonStatementSourceKind(kind);

say(`report-cc-stream-census — today ${chileCalendarTodayYmd()}; ${masters.length} card master(s), ${statements.length} statement(s)`);
say(`card frames: ${masters.map((id) => `#${id} ${issuerOf.get(id)} ${frameOf.get(id)}`).join("; ")}`);

// ── (a) lines by line currency × statement currency × source kind ────────────────────────────
type LineRow = { id: number; statement_id: number; currency: string; installment_flag: number };
const lines = (db.prepare(`SELECT id, statement_id, currency, installment_flag FROM cc_statement_lines ORDER BY id`).all() as LineRow[]).filter((l) =>
  statementById.has(l.statement_id)
);
const linesA = countBy(lines, (l) => {
  const s = statementById.get(l.statement_id)!;
  return `line ${l.currency} × statement ${s.currency} × ${s.source_kind}`;
});
say();
table("(a) statement lines by line currency × statement currency × source kind", linesA);
const mixed = lines.filter((l) => l.currency !== statementById.get(l.statement_id)!.currency);
const mixedStatements = countBy([...new Set(mixed.map((l) => l.statement_id))], (id) => statementById.get(id)!.source_kind);
table("(a) statements holding a line in another currency than their own, by source kind", mixedStatements);
table("(a) such lines by source kind", countBy(mixed, (l) => statementById.get(l.statement_id)!.source_kind));
json.a = { lines: linesA, mixed_statements_by_kind: mixedStatements, mixed_lines_by_kind: countBy(mixed, (l) => statementById.get(l.statement_id)!.source_kind) };

// ── (b) layout × currency × source kind × issuer; layout family vs the currency rule ─────────
const layoutFamily = (layout: string): string =>
  layout === "international_usd" ? "international" : layout === "compact" || layout === "wide" ? "national" : `unknown(${layout})`;
const statementsB = countBy(statements, (s) => `${s.layout} × ${s.currency} × ${s.source_kind} × ${issuerOf.get(s.account_id)}`);
say();
table("(b) statements by layout × currency × source kind × issuer", statementsB);
const printedTotals = (s: Statement) =>
  (["monto_facturado", "saldo_anterior", "abono", "compras_cargos", "deuda_total"] as const).filter((k) => s[k] != null);
// Two currency rules: the card's primary currency (the frame) → national, else international; and the
// one `ccStatementImportReconcile.ts` applies today (`reconcileCurrencyFromRows`): pesos → national,
// any other currency → international. A statement is listed when its layout family disagrees with either.
const byPrimary = (s: Statement) => (s.currency === frameOf.get(s.account_id) ? "national" : "international");
const byHome = (s: Statement) => (isHomeCurrency(s.currency) ? "national" : "international");
const familyMismatch = statements
  .filter((s) => layoutFamily(s.layout) !== byPrimary(s) || layoutFamily(s.layout) !== byHome(s))
  .map((s) => ({
    statement_id: s.id,
    account_id: s.account_id,
    issuer: issuerOf.get(s.account_id)!,
    currency: s.currency,
    layout: s.layout,
    family_by_layout: layoutFamily(s.layout),
    family_by_primary_currency: byPrimary(s),
    family_by_home_currency: byHome(s),
    source_kind: s.source_kind,
    year: yearOf(s),
    gate_enforces_kind: gateEnforcesKind(s.source_kind),
    printed_totals: printedTotals(s),
    lines: lines.filter((l) => l.statement_id === s.id).length,
  }));
say(
  `(b) statements whose layout family disagrees with «primary currency → national, else international»: ${familyMismatch.filter((m) => m.family_by_layout !== m.family_by_primary_currency).length}; ` +
    `with today's reconcile rule «pesos → national, else international»: ${familyMismatch.filter((m) => m.family_by_layout !== m.family_by_home_currency).length}`
);
table(
  "(b) … by issuer × currency × layout × source kind × gate-enforced kind × disagrees with (primary rule / today's rule)",
  countBy(
    familyMismatch,
    (m) =>
      `${m.issuer} × ${m.currency} × ${m.layout} × ${m.source_kind} × enforced=${m.gate_enforces_kind} × ` +
      `${m.family_by_layout !== m.family_by_primary_currency ? "primary" : "-"}/${m.family_by_layout !== m.family_by_home_currency ? "today" : "-"}`
  )
);
for (const m of familyMismatch) {
  say(
    `  #${m.statement_id} card #${m.account_id} ${m.issuer} ${m.currency} ${m.layout} (${m.family_by_layout} by layout; ${m.family_by_primary_currency} by the primary rule, ` +
      `${m.family_by_home_currency} by today's rule) ${m.source_kind} ${m.year} enforced=${m.gate_enforces_kind} lines=${m.lines} printed=[${m.printed_totals.join(",")}]`
  );
}
json.b = { statements: statementsB, family_mismatch: familyMismatch };

// ── (c) frame statements with no printed total co-dated with a twin that has lines ────────────
say();
type TwinRow = {
  statement_id: number;
  account_id: number;
  issuer: string;
  source_kind: string;
  month: string | null;
  own_lines: number;
  twin_statements: { statement_id: number; currency: string; source_kind: string; lines: number }[];
  twin_one_shot_lines_counted: number;
  twin_cuota_lines_counted: number;
  twin_part_magnitude: string | null;
  own_part_sign: string;
  error: string | null;
};
const twinRows: TwinRow[] = [];
const linesByStatement = new Map<number, number>();
for (const l of lines) linesByStatement.set(l.statement_id, (linesByStatement.get(l.statement_id) ?? 0) + 1);
for (const s of statements) {
  const frame = frameOf.get(s.account_id)!;
  if (s.currency !== frame || s.monto_facturado != null) continue;
  const twins = statements.filter(
    (t) => t.account_id === s.account_id && t.statement_date === s.statement_date && t.currency !== frame && (linesByStatement.get(t.id) ?? 0) > 0
  );
  if (twins.length === 0) continue;
  const row: TwinRow = {
    statement_id: s.id,
    account_id: s.account_id,
    issuer: issuerOf.get(s.account_id)!,
    source_kind: s.source_kind,
    month: s.period_to ? s.period_to.slice(-4) + "-" + s.period_to.slice(3, 5) : null,
    own_lines: linesByStatement.get(s.id) ?? 0,
    twin_statements: twins.map((t) => ({ statement_id: t.id, currency: t.currency, source_kind: t.source_kind, lines: linesByStatement.get(t.id) ?? 0 })),
    twin_one_shot_lines_counted: 0,
    twin_cuota_lines_counted: 0,
    twin_part_magnitude: null,
    own_part_sign: "?",
    error: null,
  };
  try {
    // The pre-S2 frame branch (`facturadoFromStatement`, before `streamStatementFacturado`), split into the frame statements' part and the twins'.
    const fxDateIso = balanceUsdFxDateIso(s.account_id, s.statement_date);
    let own = 0;
    let twin = 0;
    for (const r of billedOneShotLines(s.account_id, s.statement_date)) {
      if (isCardPaymentLine(r) && !isDivisasAbonoPaymentLine(r)) continue;
      const v = debtCardLineFrameAmount({ installment_flag: 0, amount: r.amount, currency: r.currency, cuota_amount: null }, frame, fxDateIso, `census line ${r.id}`);
      if (v == null) continue;
      if (r.statement_currency === frame) own += v;
      else {
        twin += v;
        row.twin_one_shot_lines_counted += 1;
      }
    }
    const close = linesOfClose(s.account_id, s.statement_date);
    const redundant = redundantInstallmentSummaryLineIds(
      close.map((r) => ({
        statement_line_id: r.id,
        account_id: s.account_id,
        statement_date: s.statement_date,
        merchant: r.merchant,
        installment_flag: r.installment_flag,
        amount: r.amount,
        currency: r.currency,
        cuota_amount: r.cuota_amount,
        fx_date_iso: fxDateIso,
      }))
    );
    for (const r of close) {
      if (redundant.has(r.id) || r.installment_flag !== 1) continue;
      const v = debtCardLineFrameAmount({ installment_flag: 1, amount: r.amount, currency: r.currency, cuota_amount: r.cuota_amount }, frame, fxDateIso, `census cuota ${r.id}`);
      if (v == null || v <= 0) continue;
      if (r.statement_currency === frame) own += v;
      else {
        twin += v;
        row.twin_cuota_lines_counted += 1;
      }
    }
    row.twin_part_magnitude = magnitude(twin);
    row.own_part_sign = own > 0 ? "positive" : own < 0 ? "negative" : "zero";
  } catch (e) {
    row.error = e instanceof Error ? e.message.slice(0, 160) : String(e);
  }
  twinRows.push(row);
}
const counting = twinRows.filter((r) => r.twin_one_shot_lines_counted + r.twin_cuota_lines_counted > 0);
say(
  `(c) frame-currency statements with no printed total co-dated with another currency's statement that has lines: ${twinRows.length}; ` +
    `whose sum counts twin lines: ${counting.length}`
);
table("(c) … by issuer × source kind", countBy(twinRows, (r) => `${r.issuer} × ${r.source_kind}`));
table("(c) … twin part magnitude (frame units)", countBy(counting, (r) => r.twin_part_magnitude ?? "?"));
for (const r of twinRows) {
  say(
    `  #${r.statement_id} card #${r.account_id} ${r.issuer} ${r.source_kind} month ${r.month} own lines ${r.own_lines} (own part ${r.own_part_sign}); ` +
      `twins ${r.twin_statements.map((t) => `#${t.statement_id} ${t.currency} ${t.source_kind} ${t.lines} line(s)`).join(", ")}; ` +
      `counted ${r.twin_one_shot_lines_counted} one-shot + ${r.twin_cuota_lines_counted} cuota line(s), magnitude ${r.twin_part_magnitude}${r.error ? `; error: ${r.error}` : ""}`
  );
}
json.c = { rows: twinRows };

// ── (d) non-frame statements with a header payment ─────────────────────────────────────────────
say();
const nonFramePaid = statements.filter((s) => s.currency !== frameOf.get(s.account_id) && s.monto_pagado_anterior != null);
const dRows = countBy(
  nonFramePaid,
  (s) => `${issuerOf.get(s.account_id)} × ${s.currency} × ${s.source_kind} × ${s.monto_pagado_anterior_date != null ? "with date" : "no date"}`
);
say(`(d) statements not in the card's frame currency with monto_pagado_anterior set: ${nonFramePaid.length}`);
table("(d) … by issuer × currency × source kind × date", dRows);
if (nonFramePaid.length > 0) say(`  ids: ${nonFramePaid.map((s) => `#${s.id}`).join(", ")}`);
json.d = { count: nonFramePaid.length, by: dRows, ids: nonFramePaid.map((s) => s.id) };

// ── (e) open month and stored open buckets: frame side vs other currencies' sides ──────────────
say();
type Sides = Record<string, { native: number; frame: number }>;
type ERow = {
  account_id: number;
  issuer: string;
  scope: string;
  month: string;
  sides: Record<string, { native_sign: string; frame_magnitude: string }>;
  mixed_signs: boolean;
  clamp_differs: boolean;
  error: string | null;
};
const eRows: ERow[] = [];
const sign = (v: number) => (v > 0 ? "+" : v < 0 ? "−" : "0");
function judge(accountId: number, scope: string, month: string, sides: Sides, error: string | null): void {
  const frame = frameOf.get(accountId)!;
  const frameSide = sides[frame]?.frame ?? 0;
  const others = Object.entries(sides).filter(([c]) => c !== frame);
  const mixedSigns = others.some(([, v]) => (v.frame < 0 && frameSide > 0) || (v.frame > 0 && frameSide < 0));
  const mixedSum = Object.values(sides).reduce((a, v) => a + v.frame, 0);
  const oneClamp = Math.max(0, mixedSum);
  const perStream = Math.max(0, frameSide) + others.reduce((a, [, v]) => a + Math.max(0, v.frame), 0);
  eRows.push({
    account_id: accountId,
    issuer: issuerOf.get(accountId)!,
    scope,
    month,
    sides: Object.fromEntries(Object.entries(sides).map(([c, v]) => [c, { native_sign: sign(v.native), frame_magnitude: magnitude(v.frame) }])),
    mixed_signs: mixedSigns,
    clamp_differs: Math.abs(oneClamp - perStream) > 1e-9,
    error,
  });
}
function addLine(
  sides: Sides,
  accountId: number,
  r: { id: number; kind: string | null; merchant: string | null; amount: number | null; currency: string },
  fxDateIso: string | null
): void {
  if (isCardPaymentLine(r)) return; // the open cycle leaves every payment out (divisas abonos too)
  const v = debtCardLineFrameAmount(
    { installment_flag: 0, amount: r.amount, currency: r.currency, cuota_amount: null },
    frameOf.get(accountId)!,
    fxDateIso,
    `census open line ${r.id}`
  );
  if (v == null) return;
  const side = (sides[r.currency] ??= { native: 0, frame: 0 });
  side.native += r.amount ?? 0;
  side.frame += v;
}
for (const accountId of masters) {
  const pendingByMonth = new Map<string, { currency: string; frame: number }[]>();
  let pendingError: string | null = null;
  try {
    for (const p of pendingCuotaPurchaseLines(accountId)) {
      const cur = (db.prepare(`SELECT currency FROM cc_statement_lines WHERE id = ?`).get(p.statement_line_id) as { currency: string }).currency;
      pendingByMonth.set(p.billing_month, [...(pendingByMonth.get(p.billing_month) ?? []), { currency: cur, frame: p.amount }]);
    }
  } catch (e) {
    pendingError = e instanceof Error ? e.message.slice(0, 160) : String(e);
  }
  const subtractPending = (sides: Sides, month: string) => {
    for (const p of pendingByMonth.get(month) ?? []) {
      const side = (sides[p.currency] ??= { native: 0, frame: 0 });
      side.frame -= p.frame;
    }
  };
  // The open month, as the open-month facturado reads it.
  const open = billingMonthForManualLedgerPurchase(accountId);
  if (open) {
    const sides: Sides = {};
    let error = pendingError;
    try {
      for (const date of statementDatesForFacturacion(accountId, open)) {
        const fx = balanceUsdFxDateIso(accountId, date);
        for (const r of billedOneShotLines(accountId, date)) addLine(sides, accountId, r, fx);
      }
      subtractPending(sides, open);
    } catch (e) {
      error = e instanceof Error ? e.message.slice(0, 160) : String(e);
    }
    judge(accountId, "open month", open, sides, error);
  }
  // Every stored open bucket on its own.
  const superseded = supersededOneShotLineIds(accountId);
  for (const s of statements.filter((x) => x.account_id === accountId && isListingSourceKind(x.source_kind) && parseOpenWebPasteBillingMonth(x.source_pdf) != null)) {
    const month = parseOpenWebPasteBillingMonth(s.source_pdf) ?? "?";
    const sides: Sides = {};
    let error: string | null = null;
    try {
      const fx = balanceUsdFxDateIso(accountId, s.statement_date);
      const rows = db
        .prepare(`SELECT id, kind, merchant, amount, currency FROM cc_statement_lines WHERE statement_id = ? AND installment_flag = 0`)
        .all(s.id) as { id: number; kind: string | null; merchant: string | null; amount: number | null; currency: string }[];
      for (const r of rows) {
        if (superseded.has(r.id) || isInstallmentContractSummaryMerchant(r.merchant)) continue;
        addLine(sides, accountId, r, fx);
      }
      subtractPending(sides, month);
    } catch (e) {
      error = e instanceof Error ? e.message.slice(0, 160) : String(e);
    }
    judge(accountId, `bucket #${s.id}`, month, sides, error);
  }
}
const eFlagged = eRows.filter((r) => r.mixed_signs || r.clamp_differs || r.error);
say(
  `(e) open month + stored open buckets: ${eRows.length} card-month scope(s); with another currency's side: ${eRows.filter((r) => Object.keys(r.sides).length > 1).length}; ` +
    `mixed signs: ${eRows.filter((r) => r.mixed_signs).length}; one clamp ≠ clamp per stream: ${eRows.filter((r) => r.clamp_differs).length}; errors: ${eRows.filter((r) => r.error).length}`
);
for (const r of eRows) {
  const flag = r.mixed_signs || r.clamp_differs || r.error ? " ◀" : "";
  say(
    `  card #${r.account_id} ${r.issuer} ${r.scope} ${r.month}: ${Object.entries(r.sides)
      .map(([c, v]) => `${c} ${v.native_sign} (${v.frame_magnitude})`)
      .join(", ") || "no lines"}${r.mixed_signs ? " mixed-signs" : ""}${r.clamp_differs ? " clamp-differs" : ""}${r.error ? ` error: ${r.error}` : ""}${flag}`
  );
}
json.e = { rows: eRows, flagged: eFlagged.length };

// ── (f) cuota lines and plans by currency ───────────────────────────────────────────────────────
say();
const cuotaLines = countBy(
  lines.filter((l) => l.installment_flag === 1),
  (l) => `line ${l.currency} × statement ${statementById.get(l.statement_id)!.currency}`
);
table("(f) cuota lines by line currency × statement currency", cuotaLines);
const plans = (db.prepare(`SELECT id, account_id, currency FROM cc_installment_purchases`).all() as { id: number; account_id: number; currency: string }[]).filter(
  (p) => masterSet.has(p.account_id)
);
const plansF = countBy(plans, (p) => `plan ${p.currency} × frame ${frameOf.get(p.account_id)}`);
table("(f) plans by plan currency × card frame", plansF);
json.f = { cuota_lines: cuotaLines, plans: plansF };

// ── (g) where an open bucket's document string is stored ──────────────────────────────────────
say();
const NEEDLE = OPEN_WEB_PASTE_SOURCE_PREFIX;
const gRows: { table: string; column: string; rows: number }[] = [];
const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as { name: string }[];
for (const { name } of tables) {
  // Every column, whatever its declared type (a JSON column or a value stored against its affinity).
  const cols = db.prepare(`SELECT name FROM pragma_table_xinfo(?)`).all(name) as { name: string }[];
  for (const c of cols) {
    const n = (
      db.prepare(`SELECT COUNT(*) AS n FROM "${name}" WHERE instr(CAST("${c.name}" AS TEXT), ?) > 0`).get(NEEDLE) as { n: number }
    ).n;
    if (n > 0) gRows.push({ table: name, column: c.name, rows: n });
  }
}
const schemaHits = (db.prepare(`SELECT type, name FROM sqlite_master WHERE instr(sql, 'web-paste|open') > 0 ORDER BY type, name`).all() as {
  type: string;
  name: string;
}[]).map((r) => `${r.type} ${r.name}`);
say(`(g) columns holding «${NEEDLE}…» (rows):`);
if (gRows.length === 0) say("  (none)");
for (const r of gRows) say(`  ${r.table}.${r.column}: ${r.rows}`);
say(`(g) schema objects whose SQL names it: ${schemaHits.length === 0 ? "(none)" : schemaHits.join(", ")}`);
json.g = { columns: gRows, schema: schemaHits };

const text = `${out.join("\n")}\n`;
process.stdout.write(text);
if (outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "census.txt"), text);
  fs.writeFileSync(path.join(outDir, "census.json"), `${JSON.stringify(json, null, 2)}\n`);
}
db.close();
