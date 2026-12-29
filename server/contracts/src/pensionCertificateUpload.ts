import { z } from "zod";

/**
 * An AFP's two certificates handed in from the app: on the account's page, or where accounts are added when
 * there is none yet. The ingest service reads both and sends them as one `pension_account.certificates`.
 *
 *   browser → server  POST  /api/imports/pension-certificates-pdf                multipart `contributions`, `movements`
 *                     POST  /api/accounts/<id>/imports/pension-certificates-pdf  the same, of that account's AFP
 *   server → feeder   POST  <feeder>/pension-certificates                        request → answer
 */
export const PENSION_CERTIFICATES_FEEDER_PATH = "/pension-certificates";

export const pensionCertificateUploadRequestSchema = z
  .object({
    /** The two files in any order: each is told by its title. */
    files_base64: z.array(z.string().min(1)).length(2),
    /** The account's fund manager, when they are uploaded on its page. */
    manager: z.string().min(1).optional(),
  })
  .strict();
export type PensionCertificateUploadRequest = z.infer<typeof pensionCertificateUploadRequestSchema>;

/** Both read. `applied` and `duplicate`: taken, and filed; `refused`: the server did not take them, and nothing was written or filed. */
export const pensionCertificateUploadAnswerSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("applied"),
      /** The AFP's name for a person. */
      afp: z.string(),
      from_period: z.string(),
      to_period: z.string(),
      rows_added: z.number().int().nonnegative(),
      /** Rows whose price is not published yet. */
      rows_waiting: z.number().int().nonnegative(),
      account_ids: z.array(z.number().int()),
    })
    .strict(),
  z.object({ status: z.literal("duplicate"), afp: z.string(), from_period: z.string(), to_period: z.string() }).strict(),
  z.object({ status: z.literal("refused"), afp: z.string(), reasons: z.array(z.string()).min(1) }).strict(),
]);
export type PensionCertificateUploadAnswer = z.infer<typeof pensionCertificateUploadAnswerSchema>;

/** Answered as a 400, nothing written or filed: a file that is not one of the two, or does not read. */
export const pensionCertificateRefusalSchema = z.object({ error: z.literal("certificate_not_read"), message: z.string() }).strict();
