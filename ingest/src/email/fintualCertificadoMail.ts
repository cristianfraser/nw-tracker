/**
 * Fetch Fintual's «certificado de transacciones» of the funds (every movement of every goal, with its
 * cuotas) out of Gmail. Fintual mails it when the person asks for it in the app: «Certificado de
 * Transacciones» from hola@fintual.com, with the CSV attached. The one of the shares has a subject of its
 * own and is `fintualDocs.ts`'s.
 *
 * The CSV is known by its columns, never by its name. Each is kept as `cfraser/fintual-certificado/<mail
 * date and id> certificado.csv`, and joined into the installed certificado (`fintual/certificadoFile.ts`),
 * where the newest wins and no day an older one states is lost. One that does not read, or does not add up, is an
 * error and is not kept: the fetch fails until a good one replaces it or its mail leaves the window.
 */
import path from "node:path";
import { installFintualCertificado, isFintualCertificado } from "../fintual/certificadoFile.js";
import { FINTUAL_CERTIFICADO_CANONICAL_NAME, fintualCertificadoArchiveDir } from "../fintual/certificadoInbox.js";
import { ensureDir, resolveCfraserDir, writeFileAtomic } from "../paths.js";
import { FINTUAL_MAIL_SENDER } from "./fintualDocs.js";
import type { MailDocument, MailSource, WantedMail } from "./mailFetcher.js";
import { normalizeMailSubject } from "./mime.js";

function certificadoDocuments(mail: WantedMail): MailDocument[] {
  if (mail.csvs.length === 0) return [{ key: mail.mailKey, skip: "no csv attachment" }];
  const day = mail.date.toISOString().slice(0, 10);
  const name = `${mail.mailKey} certificado.csv`;
  return [
    {
      key: mail.mailKey,
      file: name,
      async write(read) {
        const texts: string[] = [];
        for (const a of mail.csvs) {
          const text = (await read.part(a.part)).bytes.toString("utf8");
          if (isFintualCertificado(text)) texts.push(text);
        }
        const [text, ...more] = texts;
        if (text === undefined || more.length > 0) {
          return { error: `the mail of ${day} carries ${texts.length} CSV file(s) with the certificado's columns, of ${mail.csvs.length}: one was expected` };
        }
        const cfraser = resolveCfraserDir();
        try {
          installFintualCertificado(path.join(cfraser, FINTUAL_CERTIFICADO_CANONICAL_NAME), text);
        } catch (err) {
          return { error: `the certificado mailed on ${day} was not installed: ${err instanceof Error ? err.message : String(err)}` };
        }
        writeFileAtomic(path.join(ensureDir(fintualCertificadoArchiveDir(cfraser)), name), text);
        return { written: true };
      },
    },
  ];
}

export const FINTUAL_CERTIFICADO_SOURCE: MailSource = {
  label: "Fintual certificado de transacciones",
  ledger: "fintual",
  query: { from: FINTUAL_MAIL_SENDER, subject: "Certificado" },
  senderAddress: FINTUAL_MAIL_SENDER,
  kindOf(subject) {
    const s = normalizeMailSubject(subject);
    return s.includes("certificado de transacciones") && !s.includes("eventos de capital") && !s.includes("en acciones") ? "email-fondos-certificado" : null;
  },
  documents: certificadoDocuments,
};
