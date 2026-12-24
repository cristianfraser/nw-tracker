/**
 * Fetch the AFC's cartolas (estado cuatrimestral and the annual one) out of Gmail.
 *
 * AFC Chile mails each cartola as a PDF attachment from cartolasafc@afc.cl («Cartola cuatrimestral
 * Seguro de Cesantía.» in June and October, «Cartola Anual Seguro de Cesantía» in February). The
 * attachment is named after a document number plus the send date, so — as for the Lider statement
 * — the ledger key is the mail date + message id, and the saved name is date-prefixed. The files
 * land in `cfraser/afc-certs/cartolas/`, where the nightly AFC read picks every one of them up and
 * sends them with the certificate of paid contributions (`unemployment_fund.documents`): the
 * cartola's printed balances are what book the fund's commission.
 *
 * The PDF is locked with the affiliate's RUT, read from `cfraser/afc-fetch.json` and never written
 * here. The one form seen to open a cartola is the RUT's digits without the verifier; older
 * cartolas did not open with it, and neither the code nor a saved mail says which form they take,
 * so every way a RUT is written is tried in a fixed order (`afcCartolaPasswordForms`). The mail's
 * own sentence about the password, when it has one, is quoted in the failure.
 *
 * A PDF no form opens stays staged as `<name>.pdf.locked`, which no importer reads, and is tried
 * again on every later fetch (`retryLockedAfcCartolas`) without its mail: nothing is downloaded
 * twice and nothing is lost. It is an ERROR of the fetch until it opens. Any attachment shape other
 * than exactly one PDF is an ERROR too.
 */
import fs from "node:fs";
import path from "node:path";
import { pdfTextLayout } from "../afc/documents.js";
import { mailDocumentRut } from "../config.js";
import { log } from "../log.js";
import { ensureDir, resolveCfraserDir } from "../paths.js";
import { decryptPdfWithAny, type PdfPasswordForm } from "../pdfDecrypt.js";
import type { MailDocument, MailSource, WantedMail } from "./mailFetcher.js";
import { normalizeMailSubject, safeAttachmentName } from "./mime.js";

export const AFC_CARTOLA_SENDER = "cartolasafc@afc.cl";

export function isAfcCartolaSubject(subject: string): boolean {
  const s = normalizeMailSubject(subject);
  return s.includes("cartola") && s.includes("cesant");
}

/**
 * The ways the RUT may be the cartola's password, in the order tried. Only `digits` is observed
 * (2026-10-17); the rest are the other ways a RUT is written, and the first or the last four
 * digits before the verifier, which senders ask for too (`bukPayslips.ts`). A «K» verifier is
 * tried in both cases.
 */
export function afcCartolaPasswordForms(rut: string): PdfPasswordForm[] {
  const [bodyRaw, verifierRaw = ""] = rut.replace(/\./g, "").split("-");
  const digits = (bodyRaw ?? "").replace(/\D/g, "");
  if (digits.length < 7) throw new Error(`AFC: RUT «${rut}» has no digits to make the cartola password from`);
  const verifier = verifierRaw.trim();
  const dotted = digits.replace(/\B(?=(\d{3})+$)/g, ".");
  const forms: PdfPasswordForm[] = [{ form: "digits", password: digits }];
  const verifiers = /^[0-9]$/.test(verifier) ? [verifier] : /^k$/i.test(verifier) ? ["K", "k"] : [];
  for (const v of verifiers) {
    const tag = verifiers.length > 1 ? ` (${v})` : "";
    forms.push(
      { form: `digits and verifier${tag}`, password: `${digits}${v}` },
      { form: `digits-verifier${tag}`, password: `${digits}-${v}` },
      { form: `dotted digits-verifier${tag}`, password: `${dotted}-${v}` }
    );
  }
  forms.push(
    { form: "dotted digits", password: dotted },
    { form: "first four digits", password: digits.slice(0, 4) },
    // The four before the verifier, which is never part of them (a «K» included).
    { form: "last four digits before the verifier", password: digits.slice(-4) }
  );
  return forms;
}

const LOCKED_SUFFIX = ".locked";

/** Where the cartolas are staged and whose RUT locks them: the installation's, or a test's. */
export type AfcCartolaPlace = { dir: () => string; rut: () => string };
const PLACE: AfcCartolaPlace = { dir: () => resolveAfcCartolasDir(), rut: () => mailDocumentRut("afc") };

/** Open the staged locked copy into `target`; the locked copy is removed only once the plain one is in place. */
function unlockAfcCartola(locked: string, target: string, forms: readonly PdfPasswordForm[]): void {
  const tmp = `${target}.decrypted.tmp`;
  const opened = decryptPdfWithAny(locked, tmp, forms);
  // qpdf wrote it over damage it repaired: only a document that still prints text replaces the
  // locked copy, since one unreadable cartola in the folder stops the read of them all.
  if (opened.warnings.length > 0) {
    try {
      if (pdfTextLayout(tmp).trim() === "") throw new Error("it prints no text");
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw new Error(`qpdf opened ${path.basename(target)} with warnings and the result does not read: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
    }
  }
  fs.renameSync(tmp, target);
  fs.rmSync(locked, { force: true });
  log(`e-mail: AFC cartola ${path.basename(target)} opened with the RUT's ${opened.form}`);
  for (const w of opened.warnings) log(`e-mail: AFC cartola ${path.basename(target)} — qpdf: ${w}`);
}

/** The mail's own sentence about the PDF's password, when its body has one. */
export function afcPasswordSentence(body: string): string | null {
  const sentence = body
    .split(/(?<=[.!?])\s+|\n+/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .find((l) => /contrase[ñn]a|\bclave\b/i.test(l));
  return sentence ? sentence.slice(0, 240) : null;
}

/** Every cartola an earlier fetch left locked, tried again (the mail fetcher's `retryStaged`). */
export function retryLockedAfcCartolas(from: AfcCartolaPlace = PLACE): { file: string; error?: string }[] {
  const dir = from.dir();
  const locked = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(LOCKED_SUFFIX)).sort() : [];
  if (locked.length === 0) return [];
  const forms = afcCartolaPasswordForms(from.rut());
  return locked.map((name) => {
    const file = name.slice(0, -LOCKED_SUFFIX.length);
    try {
      unlockAfcCartola(path.join(dir, name), path.join(dir, file), forms);
      return { file };
    } catch (err) {
      return { file, error: `${err instanceof Error ? err.message : String(err)} — kept staged as ${name}` };
    }
  });
}

/**
 * The cartola a mail carries: exactly one PDF, staged locked, then opened in place. A failure to
 * open keeps the locked copy and is not recorded, so the next fetch tries again.
 */
export function afcCartolaDocument(mail: WantedMail, at: AfcCartolaPlace = PLACE): MailDocument {
  if (mail.pdfs.length !== 1) {
    return { key: mail.mailKey, error: `expected exactly one pdf attachment, got [${mail.pdfs.map((a) => a.filename).join(", ") || "no pdf attachments"}]` };
  }
  const name = `${mail.date.toISOString().slice(0, 10)} ${safeAttachmentName(mail.pdfs[0]!.filename, "afc-cartola.pdf")}`;
  return {
    key: mail.mailKey,
    file: name,
    async write(read) {
      const target = path.join(ensureDir(at.dir()), name);
      if (fs.existsSync(target)) return { already: `${name} already on disk` };
      const locked = `${target}${LOCKED_SUFFIX}`;
      if (!fs.existsSync(locked)) fs.writeFileSync(locked, (await read.part(mail.pdfs[0]!.part)).bytes);
      try {
        unlockAfcCartola(locked, target, afcCartolaPasswordForms(at.rut()));
        return { written: true };
      } catch (err) {
        const said = afcPasswordSentence(await read.bodyText(6000));
        return {
          error: `${err instanceof Error ? err.message : String(err)} — kept staged as ${path.basename(locked)}${said ? `; the mail says: «${said}»` : "; the mail does not say what the password is"}`,
        };
      }
    },
  };
}

export function resolveAfcCartolasDir(): string {
  return path.join(resolveCfraserDir(), "afc-certs", "cartolas");
}

/** The AFC cartola mails; the RUT is read when the first document is written. */
export const AFC_CARTOLAS_SOURCE: MailSource = {
  label: "AFC cartolas",
  ledger: "afc",
  query: { from: AFC_CARTOLA_SENDER },
  kindOf: (subject) => (isAfcCartolaSubject(subject) ? "email-cartola" : null),
  documents: (mail) => [afcCartolaDocument(mail)],
  retryStaged: () => retryLockedAfcCartolas(),
};
