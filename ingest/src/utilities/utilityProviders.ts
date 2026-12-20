import type { MailStreamSpec } from "../email/mailCursor.js";
import type { ArchivedMail } from "../email/mailFetcher.js";
import { decodeHoaStatement, HOA_NOTES_PDF, HOA_STATEMENT_SUBJECT, HOA_UNIT_PDF, loadHoaSenders } from "./hoaStatementMails.js";
import { UTILITY_PROVIDERS, type UtilityProvider } from "./utilityBillMails.js";

/** Every utility provider the command reads: the built-in ones and the building administrations in `cfraser/hoa-mail.json`. */
export function utilityProviders(): readonly UtilityProvider[] {
  return [
    ...UTILITY_PROVIDERS,
    ...loadHoaSenders().map((s) => ({
      slug: s.provider,
      from: s.from,
      // One stream per sender: two senders may state one provider's statements (`hoa-mail.json`).
      stream: `${s.provider}/${s.from}`,
      wantSubject: (subject: string) => HOA_STATEMENT_SUBJECT.test(subject),
      pdfAttachment: (filename: string) => HOA_UNIT_PDF.test(filename) || HOA_NOTES_PDF.test(filename),
      decode: (mail: ArchivedMail) => decodeHoaStatement(mail, s.provider),
    })),
  ];
}

export const utilityArchiveSpec = (p: UtilityProvider) => ({
  from: p.from,
  label: `${p.slug} bills`,
  wantSubject: p.wantSubject,
  ...(p.pdfAttachment ? { pdfAttachment: p.pdfAttachment } : {}),
  dir: "utility-bill-mails",
});

/** The stream name of a provider (`utility-bills/<stream ?? slug>`). */
export const utilityStreamName = (p: UtilityProvider): string => `utility-bills/${p.stream ?? p.slug}`;

/** The mail stream a provider is read as. */
export function utilityStreamSpec(p: UtilityProvider, bootstrapDays: number): MailStreamSpec {
  return { ...utilityArchiveSpec(p), stream: utilityStreamName(p), bootstrapDays };
}
