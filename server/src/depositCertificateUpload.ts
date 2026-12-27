/**
 * The bank's yearly deposit certificate uploaded on the deposit account's page. The ingest service
 * reads, files and sends it (`ingest/src/termDeposits/certificateUpload.ts`), so its rows arrive
 * through `POST /api/ingest/term_deposit.certificate` while this request waits.
 */
import {
  DEPOSIT_CERTIFICATES_FEEDER_PATH,
  depositCertificateRefusalSchema,
  depositCertificateUploadAnswerSchema,
  ingestNoticeConditionKey,
  type DepositCertificateUploadAnswer,
} from "nw-tracker-contracts";
import { resolveAppMessages } from "./appMessages.js";
import { feederAnswerJson, feederFetch } from "./ingestFeeder.js";
import { InputError } from "./inputError.js";
import { isTermDepositAccount } from "./termDeposits.js";

/** The service reads the PDF (60 s at most) and the server applies it. */
const TIMEOUT_MS = 150_000;

export async function uploadDepositCertificate(accountId: number, content: Buffer): Promise<DepositCertificateUploadAnswer> {
  if (!isTermDepositAccount(accountId)) throw new InputError(`Account ${accountId} holds no term deposits`);
  const res = await feederFetch(DEPOSIT_CERTIFICATES_FEEDER_PATH, { method: "POST", body: { content_base64: content.toString("base64") }, timeoutMs: TIMEOUT_MS });
  const answer = depositCertificateUploadAnswerSchema.parse(await feederAnswerJson(res, DEPOSIT_CERTIFICATES_FEEDER_PATH, depositCertificateRefusalSchema));
  // Imported, so the session no longer asks for the year: its notice ends here and not at the next night.
  if (answer.status !== "held") resolveAppMessages(ingestNoticeConditionKey("deposit-certificate-missing", String(answer.year)));
  return answer;
}
