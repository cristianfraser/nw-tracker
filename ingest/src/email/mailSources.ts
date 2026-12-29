import { AFC_CARTOLAS_SOURCE } from "./afcCartolas.js";
import { APPLE_MAIL_SOURCE } from "./appleMail.js";
import { BUK_PAYSLIPS_SOURCE } from "./bukPayslips.js";
import { FINTUAL_CERTIFICADO_SOURCE } from "./fintualCertificadoMail.js";
import { FINTUAL_DJ1929_SOURCE } from "./fintualDj1929.js";
import { FINTUAL_ACCIONES_SOURCE } from "./fintualDocs.js";
import { LIDER_BOLETAS_SOURCE } from "./liderBoletas.js";
import { LIDER_STATEMENT_SOURCE } from "./liderStatements.js";
import type { MailSource } from "./mailFetcher.js";
import { SANTANDER_DOCS_SOURCE } from "./santanderDocs.js";

/** The mail document sources `fetchMailMain.ts <source>` fetches, by its argument (importable: no command runs here). */
export const MAIL_DOCUMENT_SOURCES: Record<string, MailSource> = {
  "santander-docs": SANTANDER_DOCS_SOURCE,
  "lider-boletas": LIDER_BOLETAS_SOURCE,
  "lider-statements": LIDER_STATEMENT_SOURCE,
  "fintual-docs": FINTUAL_ACCIONES_SOURCE,
  "fintual-certificado": FINTUAL_CERTIFICADO_SOURCE,
  "fintual-dj1929": FINTUAL_DJ1929_SOURCE,
  "apple-mail": APPLE_MAIL_SOURCE,
  "afc-cartolas": AFC_CARTOLAS_SOURCE,
  "buk-payslip-mails": BUK_PAYSLIPS_SOURCE,
};
