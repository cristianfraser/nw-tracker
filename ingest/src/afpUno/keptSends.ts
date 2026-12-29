/**
 * What the kept files of AFP UNO would be sent as (`fetch:afp-uno -- --stored`). The retention asks it too: a pair
 * counts for another only when it is among these.
 */
import fs from "node:fs";
import type { RawReading } from "../rawReadings.js";
import { recognisePairs } from "../pensionCertificates/certificatePairs.js";
import { pdfLayoutText } from "../pensionCertificates/certificates.js";
import { loadSetupConfig } from "../setup/setupConfig.js";
import { keptCertificates, keptReads, otherFiles, pairsWithoutAccount, storedSends, type StoredSend } from "./account.js";

export type KeptSends = {
  sends: StoredSend[];
  /** Each file or pair that is not among them, with why. */
  leftOut: string[];
};

export function keptSends(dir: string, readings: readonly RawReading[], textOf: (pdf: Buffer) => string = pdfLayoutText): KeptSends {
  const [whole, reads] = [keptReads(dir, "whole"), keptReads(dir, "read")];
  const kept = { ofDays: keptCertificates(dir), reads: reads.pairs, whole: whole.pairs };
  const alone = pairsWithoutAccount(readings, kept).flatMap((p) => [p.contributions, p.movements]);
  const { pairs, leftOut } = recognisePairs([...alone, ...otherFiles(dir)], (file) => textOf(fs.readFileSync(file)), loadSetupConfig()?.rut);
  const { sends, unread } = storedSends(readings, { ...kept, unread: pairs });
  return {
    sends,
    leftOut: [
      ...[...whole.halves, ...reads.halves].map((name) => `${name}: the other certificate of its read is not kept`),
      ...leftOut,
      ...unread.map((day) => `the certificates of ${day}: no reading of the account is kept from then, nor certificates of the whole life from before`),
    ],
  };
}
