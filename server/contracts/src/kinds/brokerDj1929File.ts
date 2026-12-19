import { z } from "zod";
import { defineIngestKind } from "../defineKind.js";

/**
 * A broker's DJ 1929 importer file (docs/dj1929-plan.md phase 4): the rows the broker computed for
 * its own share of the owner's Sección B, read with `parseDj1929Csv`. The server stores them as the
 * broker's reading for that año tributario (a second file with other bytes replaces the first),
 * fills an issuer address the registry lacks from a dividend row and an interest payer the app lacks
 * from an interest row, and later holds the app's own
 * 1929 to them (phase 5). It never writes a movement.
 */

const pesos = z.number().int().nonnegative();
const text = z.string().min(1).max(300).regex(/^[\x20-\x7e]+$/);
const country = z.string().regex(/^[A-Z]{2}$/);

export const dj1929FileRowSchema = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal(13), name: text, taxId: text, country, valueDec31Clp: pesos, gainsClp: pesos, lossesClp: pesos }).strict(),
  z
    .object({ operation: z.literal(10), name: text, taxId: text, country, domicile: text, city: text, dividendsClp: pesos, taxPaidClp: pesos })
    .strict(),
  z
    .object({
      operation: z.literal(11),
      name: text,
      taxId: text.nullable(),
      country,
      domicile: text.nullable(),
      city: text.nullable(),
      interestClp: pesos,
      taxPaidClp: pesos.nullable(),
    })
    .strict(),
]);

/** The brokers whose DJ 1929 files the app reads. */
export const BROKER_DJ1929_BROKERS = ["fintual", "racional"] as const;

export const brokerDj1929FileKind = defineIngestKind({
  kind: "broker.dj1929_file",
  schema_version: 1,
  description: "A broker's DJ 1929 importer file for one año tributario: its asset (13), dividend (10) and interest (11) rows.",
  ref: "document",
  payload: z
    .object({
      broker: z.enum(BROKER_DJ1929_BROKERS),
      /** The año tributario the file declares (income year + 1), from the mail or the upload. */
      tax_year: z.number().int().min(2017).max(2100),
      file: z
        .object({
          /** The file name: provenance. */
          name: z.string().min(1).max(256),
          /** The file's bytes' sha256, hex: the envelope ref too. */
          sha256: z.string().regex(/^[0-9a-f]{64}$/),
        })
        .strict(),
      rows: z.array(dj1929FileRowSchema).min(1),
    })
    .strict(),
});

export type BrokerDj1929FilePayload = z.infer<typeof brokerDj1929FileKind.payload>;

/** `details` of an applied `broker.dj1929_file`. */
export type BrokerDj1929FileApplyDetails = {
  /** `inserted`: first file of this broker and year; `replaced`: other bytes than the stored one; `unchanged`: the same file. */
  outcome: "inserted" | "replaced" | "unchanged";
  rows: number;
  /** One entry per dividend row: what its issuer address did to the registry. */
  issuers: {
    tax_id: string;
    name: string;
    /** The registry ticker whose US ISIN carries this CUSIP; null when none does. */
    ticker: string | null;
    /** `missing`: none on file, left for the owner to approve (the triage offers it as a fix); `same`: on file and equal; `differs`: on file and different, left as it is; `unmatched`: no registry ticker. */
    outcome: "missing" | "same" | "differs" | "unmatched";
    domicile: string;
    city: string;
    /** The address on file when it `differs`. */
    on_file: { domicile: string; city: string } | null;
  }[];
  /**
   * One entry per interest row: what it did to this broker's interest payer (`dj1929_interest_payers`).
   * Optional: an older server leaves it out.
   */
  interest_payers?: {
    name: string;
    tax_id: string | null;
    country: string;
    /** `missing`: none on file, left for the owner to approve (the triage offers it as a fix); `same`: on file and equal; `differs`: on file and different, left as it is. */
    outcome: "missing" | "same" | "differs";
    on_file: { name: string; tax_id: string | null; country: string } | null;
  }[];
  /**
   * The file held to the app's own DJ 1929 rows at this broker after the write (docs/dj1929-plan.md
   * phase 5): `not_compared` when the app does not build the year. Optional: an older server leaves it out.
   */
  comparison?: "agrees" | "differs" | "not_compared";
};
