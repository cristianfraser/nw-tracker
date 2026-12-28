/**
 * Send the dividends Fintual's «Acciones» documents itemize to the server, one
 * `broker.dividend_statement` per document; the server writes each dividend's gross and
 * withholding beside its ledger row.
 *
 *   npm run import:fintual-acciones              # report only
 *   npm run import:fintual-acciones -- --apply   # write
 *   npm run import:fintual-acciones -- --apply --force   # write, sending documents already recorded too
 *
 * Reads every PDF under `cfraser/fintual-acciones/{cartolas,certificados}/` (staged by
 * `npm run fetch:fintual-docs`). Idempotent: a breakdown already recorded from the same document
 * is reported as such. Never creates or edits a movement. With `--apply`, a document the server
 * already recorded whole (same file, same reading, no conflict or gap: `accionesRecorded.ts`) is not sent
 * again; `--force` sends it anyway.
 *
 * Exit status: non-zero when the server answers a conflict (a row that disagrees, or several), when a recent
 * dividend with no ledger row has waited for its mail past the limit (`waitingSince.ts`): the broker paid something the
 * ledger does not describe, which must reach the nightly notification; or when the server refuses a document or is
 * not reachable. One still inside the limit waits: the document is sent again on every run. An old
 * dividend with no ledger row is a history gap: listed, in one standing notice (`dividendGaps.ts`),
 * and the step passes.
 */
import fs from "node:fs";
import path from "node:path";
import { brokerDividendStatementKind, type BrokerDividendStatementApplyDetails, type StatementDividend } from "nw-tracker-contracts";
import { describeIngestFailure, ingestClient } from "../serverApi.js";
import { reportKeyedNotices } from "../stepResult.js";
import { dividendStatementPayloadForFile, listFintualAccionesFiles, resolveFintualAccionesDir } from "./acciones.js";
import { settleWaiting } from "../waitingSince.js";
import { DIVIDEND_GAP_SUBJECT, dividendGapNotices } from "./dividendGaps.js";
import { answerIsClean, isRecorded, payloadSha256, readRecordedAcciones, recordAcciones, recordedAccionesFile, sha256Hex } from "./accionesRecorded.js";

const apply = process.argv.includes("--apply");
const force = process.argv.includes("--force");

async function main(): Promise<number> {
  const files = listFintualAccionesFiles();
  if (files.cartolas.length === 0 && files.certificados.length === 0) {
    console.log(`No Fintual Acciones documents under ${resolveFintualAccionesDir()}.`);
    console.log("Run: npm run fetch:fintual-docs -w nw-tracker-ingest");
    return 0;
  }
  let written = 0;
  const conflicts: string[] = [];
  const gaps: StatementDividend[] = [];
  const waiting = new Map<string, string>();
  const recordedFile = recordedAccionesFile(resolveFintualAccionesDir());
  const recorded = readRecordedAcciones(recordedFile);
  const skipped: string[] = [];
  for (const [kind, list] of [
    ["cartola", files.cartolas],
    ["certificado", files.certificados],
  ] as const) {
    for (const file of list) {
      const payload = dividendStatementPayloadForFile(file, kind);
      const fileSha256 = sha256Hex(fs.readFileSync(file));
      const payloadDigest = payloadSha256(payload);
      if (apply && !force && isRecorded(recorded, fileSha256, payloadDigest)) {
        skipped.push(path.basename(file));
        continue;
      }
      let d: BrokerDividendStatementApplyDetails;
      let final: boolean;
      try {
        const result = await ingestClient().send(brokerDividendStatementKind, payload, { channel: "file", ref: path.basename(file) }, { dryRun: !apply });
        d = result.details as BrokerDividendStatementApplyDetails;
        final = result.status !== "conflict" && !result.retry;
      } catch (err) {
        console.error(`FAILED ${path.basename(file)} — ${describeIngestFailure(err)}`);
        return 1;
      }
      console.log(`\n${payload.document.name} (${kind} ${payload.document.label}): ${d.dividends.length} dividend(s)`);
      for (const row of d.dividends) {
        const p = row.dividend;
        const amounts = `gross ${p.gross.toFixed(2)} − tax ${p.withholding.toFixed(2)} = net ${p.net.toFixed(2)} usd`;
        const extras = [
          p.per_share != null ? `@ ${p.per_share}` : null,
          p.position_qty != null ? `× ${p.position_qty}` : null,
          p.withholding_rate_pct != null ? `${p.withholding_rate_pct}%` : null,
          p.record_date ? `rec ${p.record_date}` : null,
        ]
          .filter(Boolean)
          .join(" ");
        const state = row.conflict
          ? `  [CONFLICT: ${row.conflict}]`
          : row.waiting
            ? `  [WAITING: ${row.waiting}]`
          : row.history_gap
            ? "  [history gap: no ledger row, not booked]"
            : row.already_recorded
              ? `  [recorded on movement ${row.movement_id}]`
              : `  [→ movement ${row.movement_id}]`;
        if (row.conflict) conflicts.push(`${payload.document.name}: ${p.date} ${p.symbol} ${amounts} — ${row.conflict}`);
        // The same dividend in two documents waits once.
        if (row.waiting) waiting.set(`${p.date} ${p.symbol} net ${p.net.toFixed(2)} usd`, row.waiting);
        if (row.history_gap) gaps.push(p);
        console.log(`  ${p.date}  ${p.symbol.padEnd(8)} ${amounts}${extras ? `  (${extras})` : ""}${state}`);
      }
      for (const i of payload.interest) console.log(`  ${i.date}  interest ${i.amount.toFixed(2)} usd  (${i.description}) — reported only`);
      if (apply) {
        const changed = d.dividends.filter((r) => r.outcome != null && r.outcome !== "unchanged");
        written += changed.length;
        for (const r of changed) console.log(`  → dividend breakdown ${r.outcome} on movement ${r.movement_id}`);
        if (changed.length === 0 && d.dividends.length > 0) console.log("  → nothing new");
        if (final && answerIsClean(d)) {
          recordAcciones(recordedFile, recorded, fileSha256, { name: path.basename(file), payload_sha256: payloadDigest, recorded_at: new Date().toISOString() });
        }
      }
    }
  }
  if (skipped.length > 0) console.log(`\n${skipped.length} document(s) already recorded and unchanged, not sent (--force sends them): ${skipped.join(", ")}`);
  if (apply) reportKeyedNotices("broker-dividend-gap", dividendGapNotices(gaps), process.env, { subjectPrefixes: [DIVIDEND_GAP_SUBJECT] });
  console.log(apply ? `\n${written} dividend breakdown(s) written.` : "\nReport only — nothing written. Re-run with --apply.");
  const overdue = apply ? settleWaiting(path.join(resolveFintualAccionesDir(), ".waiting.json"), waiting) : [];
  if (waiting.size > 0) console.log(`\n${waiting.size} dividend(s) waiting for the mail that books them; the documents are sent again on the next run.`);
  if (overdue.length > 0) {
    console.log(`\n${overdue.length} DIVIDEND(S) WITH NO LEDGER ROW:`);
    for (const o of overdue) console.log(`  ${o}`);
  }
  if (conflicts.length > 0) {
    console.log(`\n${conflicts.length} CONFLICT(S) — the documents and the ledger disagree; reconcile by hand:`);
    for (const c of conflicts) console.log(`  ${c}`);
  }
  return conflicts.length > 0 || overdue.length > 0 ? 1 : 0;
}

process.exitCode = await main();
