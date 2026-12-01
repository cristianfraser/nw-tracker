/**
 * Report-only gate of the card statement reconcile (docs/card-statement-streams-plan.md, S0):
 * replays the import reconcile (`reconcileBillingMonthMovements`, `ccStatementImportReconcile.ts`)
 * over every stored statement of a database COPY and writes one JSON verdict per statement, so two
 * replays taken before and after a change to the reconcile compare with `--diff`.
 *
 *   npx tsx scripts/replay-cc-statement-reconcile.ts --db=<absolute path to a COPY> --csv=<parsed statements CSV> --out=<dir outside the repo> [--allow-missing-csv]
 *   npx tsx scripts/replay-cc-statement-reconcile.ts --diff <dirA> <dirB> [--renames=<json file>]
 *
 * Replay: every statement that is not a bank listing and has lines (the gate reconciles nothing
 * else). Its rows are its stored lines (`dbLineToReconcileRow`) with each line's parser layout
 * joined from the parsed CSV by `parser_row_id` (a line with no CSV row keeps the statement's own
 * layout: the statement JSON, the rebuilt and estimated statements); the header is the stored
 * statement's figures plus `monto_pagado_anterior`, with `pdf_total_operaciones` and
 * `monto_facturado_anterior` (not stored) from the statement's first CSV row (by document and
 * currency) — the figures the document stated when it was imported. A header with no totals is
 * skipped as the gate skips it. A corpus
 * PDF statement with no CSV row at all (a PDF the parse excluded or never read) fails the run
 * (listed) before anything is written, unless `--allow-missing-csv`: then it is replayed on its own
 * layout and listed in the summary (`corpus_pdfs_without_csv_rows`).
 * `--csv` is only read.
 *
 * `enforced`: the gate refuses the statement's import when it does not reconcile — a corpus PDF or
 * a statement JSON (`isCorpusPdfSourceKind` / `isJsonStatementSourceKind`; the rebuilt, estimated
 * and CMR statements are written by scripts outside it) that is no OCR scan (a line check on an OCR
 * scan is reported, never enforced: every row's layout `ocr_*`). Per check, `enforced` is that and
 * the check's own flag. Not replayed: the gate's «held to the feed's SALDO INICIAL» rule, which only
 * clears `unverified_reason`.
 *
 * Writes `<out>/<statement id>.json` (`statement_id, account_id, issuer, currency, layout, family,
 * source_kind, year, ocr, enforced, ok, unverified_reason, checks[{code, ok, enforced, expected,
 * actual, delta}], lines, layout_fallback_lines`, in that order) and `<out>/summary.json` (counts by
 * issuer × currency × layout × source kind, per statement and per check code × ok). `--out` inside
 * the repository is refused (the verdicts hold real figures).
 *
 * `--diff`: statements whose `ok` changed, split into enforced (on either side) and not enforced,
 * then every per-check change (a check added, gone, or its `ok` changed). `--renames=<file>` is a
 * flat JSON object `{ "<old code>": "<new code>" }` applied to dirA's check codes. Exit code 1 when
 * an enforced verdict changed (or an enforced statement is on one side only).
 */
import fs from "node:fs";
import path from "node:path";
import { cliArg, prepareCopyDbEnvironment, requireOutDirOutsideRepo } from "./lib/copyDbScript.js";
import { readCommaCsvRecords } from "./lib/ccParsedCommaCsv.js";

const argv = process.argv.slice(2);
const arg = (name: string) => cliArg(argv, name);

type CheckVerdict = { code: string; ok: boolean; enforced: boolean; expected: number | null; actual: number | null; delta: number | null };
type StatementVerdict = {
  statement_id: number;
  account_id: number;
  issuer: string;
  currency: string;
  layout: string;
  /** The document family the reconcile ran (`statementLayoutFamily`); absent in replays taken before it. */
  family?: string;
  source_kind: string;
  year: string;
  ocr: boolean;
  enforced: boolean;
  ok: boolean;
  unverified_reason: string | null;
  checks: CheckVerdict[];
  lines: number;
  layout_fallback_lines: number;
};

/** Stable key order (the field order above), 2-space indent. */
function verdictJson(v: StatementVerdict): string {
  const ordered: StatementVerdict = {
    statement_id: v.statement_id,
    account_id: v.account_id,
    issuer: v.issuer,
    currency: v.currency,
    layout: v.layout,
    family: v.family,
    source_kind: v.source_kind,
    year: v.year,
    ocr: v.ocr,
    enforced: v.enforced,
    ok: v.ok,
    unverified_reason: v.unverified_reason,
    checks: v.checks.map((c) => ({ code: c.code, ok: c.ok, enforced: c.enforced, expected: c.expected, actual: c.actual, delta: c.delta })),
    lines: v.lines,
    layout_fallback_lines: v.layout_fallback_lines,
  };
  return `${JSON.stringify(ordered, null, 2)}\n`;
}

function sortedObject<T>(o: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]!]));
}

// ── Diff mode ─────────────────────────────────────────────────────────────────────────────────

function readVerdicts(dir: string): Map<number, StatementVerdict> {
  const out = new Map<number, StatementVerdict>();
  for (const f of fs.readdirSync(dir)) {
    if (!/^\d+\.json$/.test(f)) continue;
    const v = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as StatementVerdict;
    out.set(v.statement_id, v);
  }
  return out;
}

function runDiff(): never {
  const i = argv.indexOf("--diff");
  const dirA = argv[i + 1];
  const dirB = argv[i + 2];
  if (!dirA || !dirB || dirA.startsWith("--") || dirB.startsWith("--")) throw new Error("--diff <dirA> <dirB> [--renames=<json file>]");
  const renamesFile = arg("renames");
  const renames = renamesFile ? (JSON.parse(fs.readFileSync(renamesFile, "utf8")) as Record<string, string>) : {};
  const a = readVerdicts(dirA);
  const b = readVerdicts(dirB);
  const label = (v: StatementVerdict) => `#${v.statement_id} ${v.issuer} ${v.currency} ${v.layout} ${v.source_kind} ${v.year}${v.ocr ? " ocr" : ""}`;
  const enforcedChanges: string[] = [];
  const otherChanges: string[] = [];
  const checkChanges: string[] = [];
  for (const id of [...new Set([...a.keys(), ...b.keys()])].sort((x, y) => x - y)) {
    const va = a.get(id);
    const vb = b.get(id);
    if (!va || !vb) {
      const v = (va ?? vb)!;
      const line = `${label(v)}: only in ${va ? "A" : "B"} (ok ${v.ok})`;
      (v.enforced ? enforcedChanges : otherChanges).push(line);
      continue;
    }
    if (va.ok !== vb.ok) {
      const line = `${label(vb)}: ok ${va.ok} → ${vb.ok}`;
      (va.enforced || vb.enforced ? enforcedChanges : otherChanges).push(line);
    }
    const checksA = new Map<string, CheckVerdict>();
    for (const c of va.checks) {
      const code = renames[c.code] ?? c.code;
      if (checksA.has(code)) throw new Error(`${dirA}/${id}.json: two checks named «${code}» after --renames`);
      checksA.set(code, { ...c, code });
    }
    const checksB = new Map(vb.checks.map((c) => [c.code, c] as const));
    for (const code of [...new Set([...checksA.keys(), ...checksB.keys()])].sort()) {
      const ca = checksA.get(code);
      const cb = checksB.get(code);
      if (!ca) checkChanges.push(`${label(vb)} ${code}: only in B (ok ${cb!.ok}, delta ${cb!.delta})`);
      else if (!cb) checkChanges.push(`${label(vb)} ${code}: only in A (ok ${ca.ok}, delta ${ca.delta})`);
      else if (ca.ok !== cb.ok || ca.enforced !== cb.enforced) {
        checkChanges.push(`${label(vb)} ${code}: ok ${ca.ok} → ${cb.ok}, enforced ${ca.enforced} → ${cb.enforced}, delta ${ca.delta} → ${cb.delta}`);
      }
    }
  }
  console.log(`${a.size} statement(s) in A, ${b.size} in B${Object.keys(renames).length > 0 ? ` (${Object.keys(renames).length} check rename(s) applied to A)` : ""}`);
  console.log(`enforced verdict changes: ${enforcedChanges.length}`);
  for (const l of enforcedChanges) console.log(`  ${l}`);
  console.log(`verdict changes not enforced: ${otherChanges.length}`);
  for (const l of otherChanges) console.log(`  ${l}`);
  console.log(`per-check changes: ${checkChanges.length}`);
  for (const l of checkChanges) console.log(`  ${l}`);
  process.exit(enforcedChanges.length === 0 ? 0 : 1);
}

if (argv.includes("--diff")) runDiff();

// ── Replay mode: guards and environment before anything loads db.ts ───────────────────────────

const outDir = requireOutDirOutsideRepo(arg("out"), { requireEmpty: true });
const csvArg = arg("csv");
if (!csvArg) throw new Error("--csv=<parsed statements CSV (cc-statements-parsed-all.csv)> is required");
if (!fs.existsSync(csvArg)) throw new Error(`no CSV at ${path.resolve(csvArg)}`);
const allowMissingCsv = argv.includes("--allow-missing-csv");
prepareCopyDbEnvironment({ dbArg: arg("db"), label: "replay-cc-statement-reconcile" });

const { db } = await import("../src/db.js");
const { dbLineToReconcileRow, reconcileBillingMonthMovements, statementPrintsNoTotals } = await import("../src/ccStatementImportReconcile.js");
const { listCcStatementLinesForStatement, listCcStatementsForAccount } = await import("../src/ccStatementsDb.js");
const { ccIssuerSlugForMasterAccount } = await import("../src/ccIssuerForAccount.js");
const { isCorpusPdfSourceKind, isJsonStatementSourceKind, isListingSourceKind } = await import("../src/ccStatementSourceKind.js");
const { statementLayoutFamily } = await import("nw-tracker-contracts");

// The parsed CSV: each row's parser layout by row id, and the per-statement figures not stored.
const rowLayout = new Map<string, string>();
const csvStatement = new Map<string, { pdf_total_operaciones: number | null; monto_facturado_anterior: number | null }>();
{
  const num = (s: string | undefined) => (s == null || s.trim() === "" ? null : Number(s));
  for (const r of readCommaCsvRecords(csvArg)) {
    if (r.row_id) rowLayout.set(r.row_id, r.parser_layout ?? "");
    const key = `${r.source_pdf}|${String(r.currency ?? "").toLowerCase()}`;
    if (csvStatement.has(key)) continue;
    csvStatement.set(key, { pdf_total_operaciones: num(r.pdf_total_operaciones), monto_facturado_anterior: num(r.statement_monto_facturado_anterior) });
  }
  if (rowLayout.size === 0) throw new Error(`${csvArg}: no rows`);
}

const masters = db
  .prepare(`SELECT id FROM accounts WHERE import_key LIKE 'credit_card_master|%' ORDER BY id`)
  .all() as { id: number }[];
const pagadoAnterior = db.prepare(`SELECT monto_pagado_anterior FROM cc_statements WHERE id = ?`);

const verdicts: StatementVerdict[] = [];
const noCsvPdf: string[] = [];
const fallbackByKind: Record<string, { statements: number; lines: number }> = {};
const errors: { statement_id: number; error: string }[] = [];
let listings = 0;
let noLines = 0;

for (const { id: accountId } of masters) {
  const issuer = ccIssuerSlugForMasterAccount(accountId);
  for (const st of listCcStatementsForAccount(accountId)) {
    if (isListingSourceKind(st.source_kind)) {
      listings += 1;
      continue;
    }
    const lines = listCcStatementLinesForStatement(st.id);
    if (lines.length === 0) {
      noLines += 1;
      continue;
    }
    let fallback = 0;
    const rows = [];
    try {
      for (const l of lines) {
        const row = dbLineToReconcileRow(l, st);
        const layout = l.parser_row_id ? rowLayout.get(l.parser_row_id) : undefined;
        if (layout) rows.push({ ...row, parser_layout: layout });
        else {
          fallback += 1;
          rows.push(row);
        }
      }
    } catch (e) {
      errors.push({ statement_id: st.id, error: e instanceof Error ? e.message : String(e) });
      continue;
    }
    if (fallback > 0) {
      const f = (fallbackByKind[st.source_kind] ??= { statements: 0, lines: 0 });
      f.statements += 1;
      f.lines += fallback;
    }
    if (fallback === lines.length && isCorpusPdfSourceKind(st.source_kind)) {
      noCsvPdf.push(`#${st.id} (account ${accountId}, ${st.currency}, ${st.statement_date_iso.slice(0, 4)}, ${lines.length} line(s))`);
      if (!allowMissingCsv) continue;
    }
    const extra = csvStatement.get(`${st.source_pdf}|${st.currency}`) ?? null;
    const header = {
      monto_facturado: st.monto_facturado,
      compras_cargos: st.compras_cargos,
      source_pdf: st.source_pdf,
      saldo_anterior: st.saldo_anterior,
      abono: st.abono,
      deuda_total: st.deuda_total,
      monto_pagado_anterior: (pagadoAnterior.get(st.id) as { monto_pagado_anterior: number | null }).monto_pagado_anterior,
      monto_facturado_anterior: extra?.monto_facturado_anterior ?? null,
      pdf_total_operaciones: extra?.pdf_total_operaciones ?? null,
    };
    const ocr = rows.every((r) => r.parser_layout.startsWith("ocr_"));
    const enforcedKind = isCorpusPdfSourceKind(st.source_kind) || isJsonStatementSourceKind(st.source_kind);
    const enforced = enforcedKind && !ocr;
    // The gate's «no totals» skips (`assertCcImportReconcilesOrThrow`), by the document's family.
    const family = statementLayoutFamily(st.layout);
    const noTotals = statementPrintsNoTotals(header, family);
    const base = {
      statement_id: st.id,
      account_id: accountId,
      issuer,
      currency: st.currency,
      layout: st.layout,
      family,
      source_kind: st.source_kind,
      year: st.statement_date_iso.slice(0, 4),
      ocr,
      enforced,
      lines: lines.length,
      layout_fallback_lines: fallback,
    };
    if (noTotals) {
      verdicts.push({ ...base, ok: true, unverified_reason: "the statement prints no total", checks: [] });
      continue;
    }
    try {
      const res = reconcileBillingMonthMovements(st.billing_month ?? "?", rows, header, { currency: st.currency, family });
      verdicts.push({
        ...base,
        ok: res.ok,
        unverified_reason: res.unverified_reason,
        checks: res.checks.map((c) => ({ code: c.code, ok: c.ok, enforced: enforced && c.enforced, expected: c.expected, actual: c.actual, delta: c.delta })),
      });
    } catch (e) {
      errors.push({ statement_id: st.id, error: e instanceof Error ? e.message : String(e) });
    }
  }
}

if (noCsvPdf.length > 0 && !allowMissingCsv) {
  console.error(
    `${noCsvPdf.length} corpus PDF statement(s) have no row in ${csvArg} (every line would fall back to the statement's own layout); ` +
      "nothing written (--allow-missing-csv replays them on that layout and lists them in the summary):"
  );
  for (const s of noCsvPdf) console.error(`  ${s}`);
  process.exit(2);
}

fs.mkdirSync(outDir, { recursive: true });
for (const v of verdicts) fs.writeFileSync(path.join(outDir, `${v.statement_id}.json`), verdictJson(v));

const byStatement: Record<string, number> = {};
const byCheck: Record<string, number> = {};
for (const v of verdicts) {
  const k = `${v.issuer}|${v.currency}|${v.layout}|${v.source_kind}`;
  byStatement[`${k}|enforced=${v.enforced}|ok=${v.ok}`] = (byStatement[`${k}|enforced=${v.enforced}|ok=${v.ok}`] ?? 0) + 1;
  for (const c of v.checks) byCheck[`${k}|${c.code}|ok=${c.ok}`] = (byCheck[`${k}|${c.code}|ok=${c.ok}`] ?? 0) + 1;
}
const notOk = verdicts.filter((v) => !v.ok);
const summary = {
  statements: verdicts.length,
  enforced: { ok: verdicts.filter((v) => v.enforced && v.ok).length, not_ok: verdicts.filter((v) => v.enforced && !v.ok).length },
  not_enforced: { ok: verdicts.filter((v) => !v.enforced && v.ok).length, not_ok: verdicts.filter((v) => !v.enforced && !v.ok).length },
  skipped_no_totals: verdicts.filter((v) => v.checks.length === 0).length,
  skipped_listings: listings,
  skipped_no_lines: noLines,
  errors,
  layout_fallback_by_source_kind: sortedObject(fallbackByKind),
  corpus_pdfs_without_csv_rows: noCsvPdf,
  by_statement: sortedObject(byStatement),
  by_check: sortedObject(byCheck),
  not_ok: notOk.map((v) => ({
    statement_id: v.statement_id,
    issuer: v.issuer,
    currency: v.currency,
    layout: v.layout,
    source_kind: v.source_kind,
    year: v.year,
    ocr: v.ocr,
    enforced: v.enforced,
    failing: v.checks.filter((c) => !c.ok).map((c) => ({ code: c.code, enforced: c.enforced, delta: c.delta })),
  })),
};
fs.writeFileSync(path.join(outDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
console.log(
  `${verdicts.length} statement(s) replayed → ${outDir}; enforced ok ${summary.enforced.ok} / not ok ${summary.enforced.not_ok}; ` +
    `not enforced ok ${summary.not_enforced.ok} / not ok ${summary.not_enforced.not_ok}; ${summary.skipped_no_totals} with no totals; ` +
    `${listings} listing(s) and ${noLines} statement(s) without lines skipped; ${errors.length} error(s)`
);
for (const [kind, f] of Object.entries(summary.layout_fallback_by_source_kind)) {
  console.log(`  layout fallback (statement's own layout): ${kind} ${f.statements} statement(s), ${f.lines} line(s)`);
}
for (const x of noCsvPdf) console.log(`  corpus PDF with no CSV row, replayed on its own layout: ${x}`);
for (const e of errors) console.log(`  error #${e.statement_id}: ${e.error}`);
db.close();
