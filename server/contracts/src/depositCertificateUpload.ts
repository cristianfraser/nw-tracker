import { z } from "zod";

/**
 * The bank's yearly deposit certificate handed in from the app (the deposit account's «Import»), for
 * a year the bank's site did not give the nightly session. The ingest service does with it what the
 * night does: reads it, files it and sends it as `term_deposit.certificate`.
 *
 *   browser → server  POST  /api/accounts/<id>/imports/deposit-certificate-pdf   multipart `file`
 *   server → feeder   POST  <feeder>/deposit-certificates                        request → answer
 */
export const DEPOSIT_CERTIFICATES_FEEDER_PATH = "/deposit-certificates";

export const depositCertificateUploadRequestSchema = z.object({ content_base64: z.string().min(1) }).strict();

const filedCertificate = {
  /** The year it certifies. */
  year: z.number().int(),
  /** The term-deposit periods it lists. */
  periods: z.number().int().nonnegative(),
};

/**
 * What became of a certificate that reads: its file is kept whatever the status. `applied`: imported now;
 * `duplicate`: the server had it; `held`: the server did not take it (`reason`), the nightly import sends
 * it again, and its year does not count as obtained until one is taken.
 */
export const depositCertificateUploadAnswerSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("applied"),
      ...filedCertificate,
      /** The deposit account's rows the import wrote. */
      rows_changed: z.number().int().nonnegative(),
      /** What a person should look at, as the nightly import says it. */
      notices: z.array(z.string()),
    })
    .strict(),
  z.object({ status: z.literal("duplicate"), ...filedCertificate }).strict(),
  z.object({ status: z.literal("held"), ...filedCertificate, reason: z.string() }).strict(),
]);
export type DepositCertificateUploadAnswer = z.infer<typeof depositCertificateUploadAnswerSchema>;

/** A file refused with a 400, nothing written: not the bank's deposit certificate, or one that does not read. */
export const depositCertificateRefusalSchema = z.object({ error: z.literal("certificate_not_read"), message: z.string() }).strict();
