/**
 * Fetch the employer's payslips (liquidaciones de sueldo) out of Gmail.
 *
 * Buk mails each month's liquidación on payday from noreply@buk.cl («Liquidación de noviembre 2026
 * disponible», first seen 2026-11-30), with the PDF attached under the employee's name and the
 * company's logos inline. The ledger key is the mail date + message id. The PDF is encrypted with
 * the last four digits of the employee's RUT, without the verifier digit (the mail says so) — the
 * RUT is read from `cfraser/buk-fetch.json`, never written here — and decrypted with qpdf on
 * download. It must print the month its subject names («Mes: Noviembre 2026»).
 *
 * The decrypted copy is kept as the mail's copy of the month and becomes the month's payslip when
 * none is on file (`payslipCopies.ts`); the portal's copy, read from the 1st, is the second
 * reading the parser holds it to. Anything else — no PDF or several, a password that does not
 * open it, another month printed — is an ERROR and nothing is kept.
 */
import fs from "node:fs";
import path from "node:path";
import { monthFromSpanishName } from "nw-tracker-contracts";
import { pdfTextLayout } from "../afc/documents.js";
import { keepPayslipCopy, payslipCopyFile } from "../buk/payslipCopies.js";
import { loadBankConfig } from "../config.js";
import { decryptPdf } from "../pdfDecrypt.js";
import { ensureDir, resolveCfraserDir } from "../paths.js";
import type { MailDocument, MailSource, WantedMail } from "./mailFetcher.js";
import { normalizeMailSubject } from "./mime.js";

export const BUK_PAYSLIP_SENDER = "noreply@buk.cl";

/** «Liquidación de noviembre 2026 disponible» → "2026-11"; null for any other subject. */
export function bukPayslipPeriodFromSubject(subject: string): string | null {
  const m = /^liquidacion de ([a-z]+) (\d{4}) disponible$/.exec(normalizeMailSubject(subject));
  if (!m) return null;
  const month = monthFromSpanishName(m[1]!);
  return month == null ? null : `${m[2]}-${String(month).padStart(2, "0")}`;
}

/** The month a Buk liquidación prints on its «Mes:» line, as YYYY-MM; throws when none or several. */
export function bukPayslipPrintedPeriod(text: string): string {
  const found = [...text.matchAll(/\bMes:\s*([A-Za-zÁÉÍÓÚáéíóú]+)\s+(\d{4})\b/g)].map((m) => {
    const month = monthFromSpanishName(m[1]!);
    if (month == null) throw new Error(`Buk payslip: «Mes: ${m[1]} ${m[2]}» names no month`);
    return `${m[2]}-${String(month).padStart(2, "0")}`;
  });
  const periods = [...new Set(found)];
  if (periods.length !== 1) throw new Error(`Buk payslip: expected one «Mes:» month, found [${periods.join(", ")}]`);
  return periods[0]!;
}

/** The PDF's password: the last four digits of the RUT, without the verifier digit. */
export function bukPayslipPassword(rut: string): string {
  const digits = String(rut ?? "").replace(/\./g, "").split("-")[0]!.replace(/\D/g, "");
  if (digits.length < 7) throw new Error(`Buk: cfraser/buk-fetch.json needs the employee's "rut" for the payslip password (got «${rut}»)`);
  return digits.slice(-4);
}

function payslipDocument(mail: WantedMail): MailDocument {
  const period = bukPayslipPeriodFromSubject(mail.subject);
  if (!period) return { key: mail.mailKey, error: `subject «${mail.subject}» names no month` };
  if (mail.pdfs.length !== 1) {
    return { key: mail.mailKey, error: `expected exactly one pdf attachment, got [${mail.pdfs.map((a) => a.filename).join(", ") || "no pdf attachments"}]` };
  }
  const copy = payslipCopyFile(period, "mail");
  return {
    key: mail.mailKey,
    file: path.relative(resolveCfraserDir(), copy),
    async write(read) {
      if (fs.existsSync(copy)) return { already: `${path.basename(copy)} already on disk` };
      const password = bukPayslipPassword(loadBankConfig("buk").rut);
      const encrypted = path.join(ensureDir(path.dirname(copy)), `.${period}.mail.encrypted.tmp`);
      const plain = path.join(path.dirname(copy), `.${period}.mail.tmp`);
      fs.writeFileSync(encrypted, (await read.part(mail.pdfs[0]!.part)).bytes);
      try {
        decryptPdf(encrypted, plain, password);
        const printed = bukPayslipPrintedPeriod(pdfTextLayout(plain));
        if (printed !== period) throw new Error(`the subject names ${period} but the payslip prints ${printed}`);
        keepPayslipCopy(period, "mail", plain);
        return { written: true };
      } catch (err) {
        fs.rmSync(plain, { force: true });
        return { error: err instanceof Error ? err.message : String(err) };
      } finally {
        fs.rmSync(encrypted, { force: true });
      }
    },
  };
}

/** Buk's payslip mails; other mails from the sender (job applications, notices) are not taken. */
export const BUK_PAYSLIPS_SOURCE: MailSource = {
  label: "Buk payslips",
  ledger: "buk",
  query: { from: BUK_PAYSLIP_SENDER },
  kindOf: (subject) => (bukPayslipPeriodFromSubject(subject) ? "email-payslip" : null),
  documents: (mail) => [payslipDocument(mail)],
};
