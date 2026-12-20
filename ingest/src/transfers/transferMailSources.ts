import type { TransferNotice } from "nw-tracker-contracts";
import { decodeBancoChileTransferMail } from "../bancochile/transferMails.js";
import type { ArchiveSpec } from "../email/mailFetcher.js";
import type { MailStreamSpec } from "../email/mailCursor.js";
import { SANTANDER_TRANSACTIONAL_ARCHIVE } from "../email/santanderMailArchive.js";
import { decodeTransferMail } from "../santander/transferMails.js";

export type ArchivedMail = { message_id: string; sent_at_chile: string; subject: string; text: string };

export type TransferMailSource = {
  issuer: "santander" | "bancochile";
  archive: ArchiveSpec;
  decode: (mail: ArchivedMail) => TransferNotice | null;
};

/** The banks' transfer mailers `transferMailsMain.ts` reads. */
export const TRANSFER_MAIL_SOURCES: TransferMailSource[] = [
  { issuer: "santander", archive: SANTANDER_TRANSACTIONAL_ARCHIVE, decode: decodeTransferMail },
  {
    issuer: "bancochile",
    archive: {
      from: "serviciodetransferencias@bancochile.cl",
      label: "Banco de Chile transfer mails",
      wantSubject: (s) => /^(Transferencias de Fondos de |Aviso de transferencia de fondos)/i.test(s),
      dir: "bancochile-mail-archive",
    },
    decode: decodeBancoChileTransferMail,
  },
];

/** The mail stream a mailer is read as (`transfer-mails/<issuer>`). */
export function transferMailStreamSpec(source: TransferMailSource, bootstrapDays: number): MailStreamSpec {
  return { ...source.archive, stream: `transfer-mails/${source.issuer}`, bootstrapDays };
}
