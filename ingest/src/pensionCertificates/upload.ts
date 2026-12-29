/**
 * An AFP's two certificates a person hands in through the app (contracts `pensionCertificateUpload.ts`): for an AFP
 * no session signs in to, or the years a session never read. Both are read before anything is sent, and are filed
 * only once the server took them, in the folder a document replay reads (`fetch:afp-uno -- --stored`).
 */
import fs from "node:fs";
import path from "node:path";
import {
  IngestRequestError,
  pensionAccountCertificatesKind,
  pensionIssuerOf,
  type IngestClient,
  type PensionAccountCertificatesApplyDetails,
  type PensionCertificateUploadAnswer,
  type PensionCertificateUploadRequest,
} from "nw-tracker-contracts";
import { createAnswerFile, resolveCfraserDir } from "../paths.js";
import { ingestClient } from "../serverApi.js";
import { loadSetupConfig } from "../setup/setupConfig.js";
import { anotherPersons, certificateOnlyRead, certificatePair } from "./certificatePairs.js";
import { certificateKind, pdfLayoutText } from "./certificates.js";

/** Answered as a 400: the files are not a pair that reads, and nothing was sent or filed. */
class PensionCertificatesRefused extends Error {
  readonly status = 400;
  readonly code = "certificate_not_read";
}

function orRefused<T>(read: () => T): T {
  try {
    return read();
  } catch (err) {
    throw new PensionCertificatesRefused(`The certificates were not imported: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function uploadPensionCertificates(
  { files_base64, manager }: PensionCertificateUploadRequest,
  // The server asked for this and is waiting: no connection retries.
  { client = ingestClient({ connectionRetryDelaysMs: [] }), textOf = pdfLayoutText }: { client?: Pick<IngestClient, "send">; textOf?: (pdf: Buffer) => string } = {}
): Promise<PensionCertificateUploadAnswer> {
  const files = files_base64.map((f) => Buffer.from(f, "base64"));
  const { pair, texts, read } = orRefused(() => {
    const texts = files.map((f) => textOf(f));
    const pair = certificatePair(texts);
    if (manager !== undefined && pair.movements.manager !== manager) throw new Error(`they are AFP ${pair.movements.manager.toUpperCase()}'s, and this account is AFP ${manager.toUpperCase()}'s`);
    const another = anotherPersons(pair, loadSetupConfig()?.rut);
    if (another !== null) throw new Error(another);
    return { texts, pair, read: certificateOnlyRead(pair) };
  });
  const { from_period, to_period, issued_on } = pair.movements;
  const afp = pensionIssuerOf(pair.movements.manager)!.name;

  let answer: PensionCertificateUploadAnswer;
  try {
    const result = await client.send(pensionAccountCertificatesKind, read.payload, { ...read.source, channel: "manual" });
    if (result.status === "conflict") return { status: "refused", afp, reasons: [result.message ?? "the server holds these certificates with other figures"] };
    const details = result.details as PensionAccountCertificatesApplyDetails;
    if (!details.applied) return { status: "refused", afp, reasons: details.problems };
    answer =
      result.status === "duplicate"
        ? { status: "duplicate", afp, from_period, to_period }
        : { status: "applied", afp, from_period, to_period, rows_added: details.inserted, rows_waiting: details.pending, account_ids: details.funds.map((f) => f.account_id) };
  } catch (err) {
    if (!(err instanceof IngestRequestError) || err.httpStatus >= 500) throw err;
    return { status: "refused", afp, reasons: [err.body?.message ?? err.message] };
  }
  const dir = path.join(resolveCfraserDir(), `afp-${pair.movements.manager}-certs`);
  files.forEach((bytes, i) => {
    const kind = certificateKind(texts[i]!) === "contributions" ? "cotizaciones" : "movimientos";
    const file = path.join(dir, `upload-${issued_on}-${pair[kind === "cotizaciones" ? "contributions" : "movements"].folio}-${kind}.pdf`);
    if (!fs.existsSync(file)) createAnswerFile(file, bytes);
  });
  return answer;
}
