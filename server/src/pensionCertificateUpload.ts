/**
 * An AFP's two certificates uploaded in the app: on the account's page, or where accounts are added when there is
 * none. The ingest service reads, sends and files them (`ingest/src/pensionCertificates/upload.ts`), so their rows
 * arrive through `POST /api/ingest/pension_account.certificates` while this request waits.
 */
import {
  PENSION_CERTIFICATES_FEEDER_PATH,
  pensionCertificateRefusalSchema,
  pensionCertificateUploadAnswerSchema,
  pensionIssuerOf,
  type PensionCertificateUploadAnswer,
  type PensionCertificateUploadRequest,
} from "nw-tracker-contracts";
import { listAfpFundAccounts } from "./afpAccounts.js";
import { feederAnswerJson, feederFetch } from "./ingestFeeder.js";
import { InputError } from "./inputError.js";

/** A new account waits for its fund's prices of every year, asked of the Superintendencia one at a time. */
const TIMEOUT_MS = 300_000;

/** The AFP whose certificates an account takes by hand, or null: not an AFP account, or one whose movements cannot be read yet. */
export function pensionCertificatesManager(accountId: number): string | null {
  const afp = listAfpFundAccounts().find((a) => a.accountId === accountId)?.afp;
  return afp !== undefined && pensionIssuerOf(afp)?.movement_codes ? afp : null;
}

/** `accountId`: null where accounts are added; the certificates say whose AFP they are. */
export async function uploadPensionCertificates(accountId: number | null, files: readonly (Buffer | undefined)[]): Promise<PensionCertificateUploadAnswer> {
  const given = files.filter((f) => f !== undefined);
  if (given.length !== 2) throw new InputError("Both certificates are required: the contributions one and the movements one");
  const manager = accountId === null ? null : pensionCertificatesManager(accountId);
  if (accountId !== null && manager === null) throw new InputError(`Account ${accountId} takes no AFP certificates`);
  const body: PensionCertificateUploadRequest = { files_base64: given.map((f) => f.toString("base64")), ...(manager === null ? {} : { manager }) };
  const res = await feederFetch(PENSION_CERTIFICATES_FEEDER_PATH, { method: "POST", body, timeoutMs: TIMEOUT_MS });
  return pensionCertificateUploadAnswerSchema.parse(await feederAnswerJson(res, PENSION_CERTIFICATES_FEEDER_PATH, pensionCertificateRefusalSchema));
}
