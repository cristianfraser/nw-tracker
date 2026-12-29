/**
 * The Fintual «certificado de transacciones» CSV (installed by `certificadoFile.ts` as
 * `cfraser/fintual-certificado-de-transacciones.csv`) → `fund_account.transactions`: every row
 * that moves pesos or cuotas, as printed. The certificate's daily balance rows are not sent.
 */
import fs from "node:fs";
import path from "node:path";
import { ingestNoticeSubject, type BrokerNotification, type FundAccountTransactionsPayload, type FundTransaction } from "nw-tracker-contracts";
import { readCommaCsvRecords } from "../formats/commaCsv.js";
import { parseDdMmYyToIso } from "nw-tracker-contracts";
import { resolveCfraserDir } from "../paths.js";
import { certificadoInvestments, parseFintualCertMoneyCell, readCertificadoFile } from "./certificadoFile.js";
import { FINTUAL_CERTIFICADO_CANONICAL_NAME } from "./certificadoInbox.js";

const MISSING =
  "Fintual's mails name goals, but not every movement or what each goal holds: that is only in the «certificado de transacciones», which Fintual mails when you ask for it. " +
  "Ask for it in Fintual's app; the tracker reads it from your mail and imports it by itself.";

/** What stands while Fintual's mails name goals and no certificado is on file. One fact: closed by hand it stays closed. */
export function missingCertificadoNotices(onFile: boolean, mails: readonly Pick<BrokerNotification, "kind" | "goal_name">[]): { subject: string; text: string; facts: string[] }[] {
  const named = mails.some((n) => n.kind === "goal_investment" || ((n.kind === "withdrawal_paid" || n.kind === "goal_transfer") && n.goal_name != null));
  return named && !onFile ? [{ subject: ingestNoticeSubject("fintual"), text: MISSING, facts: ["certificado"] }] : [];
}

/** The installed certificado, or `FINTUAL_CERTIFICADO_CSV` when set; null when neither exists. */
export function resolveFintualCertificadoCsvPath(cfraserDir = resolveCfraserDir()): string | null {
  const env = process.env.FINTUAL_CERTIFICADO_CSV?.trim();
  if (env) {
    const abs = path.resolve(env);
    if (fs.existsSync(abs)) return abs;
  }
  const p = path.join(cfraserDir, FINTUAL_CERTIFICADO_CANONICAL_NAME);
  return fs.existsSync(p) ? p : null;
}

/** The rows of the CSV that move pesos or cuotas. A row without a date or an investment id is not a transaction. */
export function readFintualCertificadoTransactions(csvPath: string): FundTransaction[] {
  const out: FundTransaction[] = [];
  for (const r of readCommaCsvRecords(csvPath)) {
    const date = parseDdMmYyToIso(String(r.fecha ?? "").trim());
    if (!date) continue;
    const id = String(r.id_inversión ?? r.id_inversion ?? "").trim();
    if (!id) continue;
    const clpIn = parseFintualCertMoneyCell(r.aporte_pesos_chilenos) ?? 0;
    const clpOut = parseFintualCertMoneyCell(r.rescate_pesos_chilenos) ?? 0;
    const unitsIn = parseFintualCertMoneyCell(r.aporte_cuotas) ?? 0;
    const unitsOut = parseFintualCertMoneyCell(r.rescate_cuotas) ?? 0;
    if (clpIn === 0 && clpOut === 0 && unitsIn === 0 && unitsOut === 0) continue;
    const vq = parseFintualCertMoneyCell(r.valor_cuota);
    const medio = String(r.medio ?? "").trim();
    out.push({
      date,
      investment: { id, name: String(r.nombre_inversión ?? r.nombre_inversion ?? "").trim() },
      medio: medio || null,
      clp_in: clpIn,
      clp_out: clpOut,
      units_in: unitsIn,
      units_out: unitsOut,
      unit_value: vq != null && vq > 0 ? vq : null,
    });
  }
  return out;
}

export function fundAccountTransactionsPayload(
  csvPath: string,
  opts: { maxMonth: string | null; automatic?: boolean }
): FundAccountTransactionsPayload {
  return {
    provider: "fintual",
    document: path.basename(csvPath),
    max_month: opts.maxMonth,
    transactions: readFintualCertificadoTransactions(csvPath),
    ...(opts.automatic ? { automatic: true, investments: certificadoInvestments(readCertificadoFile(fs.readFileSync(csvPath, "utf8"))) } : {}),
  };
}
