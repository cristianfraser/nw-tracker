/**
 * Fetch Fintual's yearly DJ 1929 importer file («dj1929_formato_sii.csv», docs/dj1929-plan.md
 * phase 4) out of Gmail into `cfraser/dj1929-broker-files/fintual/<año tributario>/`.
 *
 * The mail is «Operación Renta <año tributario> por tus inversiones…» from hola@fintual.com, sent
 * once a year around the end of March; the CSV rides beside a `detalle_operaciones*.xlsx`. The año
 * tributario is the number in the subject: the attachment's own year (`dj1929_formato_sii_2024.csv`)
 * is the income year. A mail under that subject with no `dj1929*.csv` (the dollars-and-shares
 * guide) is skipped quietly; one with several is an error.
 *
 * The ledger key is the mail date + message id (`mailDocumentLedgerKey`), not the attachment name
 * (`dj1929_formato_sii.csv` every year); the saved copy is date-prefixed. A broker's correction
 * arrives as another mail and lands beside the first: the importer takes the newest per year.
 * The file is written as the bytes the mail carried; `parseDj1929Csv` judges them at import.
 */
import fs from "node:fs";
import path from "node:path";
import { ensureDir, resolveCfraserDir } from "../paths.js";
import { FINTUAL_MAIL_SENDER } from "./fintualDocs.js";
import type { MailDocument, MailSource, WantedMail } from "./mailFetcher.js";
import { normalizeMailSubject } from "./mime.js";

export const FINTUAL_DJ1929_KIND = "email-dj1929-fintual";

const SUBJECT_YEAR = /\boperacion renta (\d{4})\b/;

export function resolveDj1929BrokerFilesDir(): string {
  return path.join(resolveCfraserDir(), "dj1929-broker-files");
}

/** The año tributario a mail subject announces, or null when it is no «Operación Renta <year>» mail. */
export function fintualDj1929TaxYear(subject: string): number | null {
  const match = SUBJECT_YEAR.exec(normalizeMailSubject(subject));
  return match ? Number(match[1]) : null;
}

/** An attachment name reduced to what a path may hold (the name comes from an e-mail). */
function safeCsvName(filename: string): string {
  const base = path.basename(filename.replace(/\\/g, "/")).trim().replace(/[^A-Za-z0-9 ._-]/g, "_");
  if (!base || base.startsWith(".")) throw new Error(`unusable attachment name «${filename}»`);
  return base;
}

export function fintualDj1929Documents(mail: WantedMail): MailDocument[] {
  const year = fintualDj1929TaxYear(mail.subject);
  if (year == null) return [{ key: mail.mailKey, error: `subject «${mail.subject}» names no año tributario` }];
  const csvs = mail.csvs.filter((a) => a.filename.toLowerCase().startsWith("dj1929"));
  if (csvs.length === 0) return [{ key: mail.mailKey, skip: "no dj1929 csv attachment" }];
  if (csvs.length > 1) return [{ key: mail.mailKey, error: `expected one dj1929 csv, got [${csvs.map((a) => a.filename).join(", ")}]` }];
  const attachment = csvs[0]!;
  const name = `${mail.date.toISOString().slice(0, 10)} ${safeCsvName(attachment.filename)}`;
  return [
    {
      key: mail.mailKey,
      file: path.join(String(year), name),
      async write(read) {
        const target = path.join(ensureDir(path.join(resolveDj1929BrokerFilesDir(), "fintual", String(year))), name);
        if (fs.existsSync(target)) return { already: `${name} already on disk` };
        fs.writeFileSync(target, (await read.part(attachment.part)).bytes);
        return { written: true };
      },
    },
  ];
}

export const FINTUAL_DJ1929_SOURCE: MailSource = {
  label: "Fintual DJ 1929 file",
  ledger: "fintual",
  query: { from: FINTUAL_MAIL_SENDER, subject: "Renta" },
  kindOf: (subject) => (fintualDj1929TaxYear(subject) == null ? null : FINTUAL_DJ1929_KIND),
  documents: fintualDj1929Documents,
};
