import { z } from "zod";
import { defineIngestKind } from "../defineKind.js";

/**
 * What the SEC's EDGAR states about the issuers of US-listed securities (docs/broker-catalogs-plan.md
 * C1): which registrant (CIK) each ticker belongs to, whether the ticker is on the SEC's mutual fund
 * and ETF list, and each registrant's state or country of incorporation and whether it files as a
 * foreign private issuer. Facts only: the server derives an issuer's situs (`issuerSitus.ts`).
 *
 * A read restates every ticker the two SEC ticker files list and every registrant record the feeder
 * holds (fetched at most every 180 days per registrant), so a send is the whole picture as of
 * `read_at`; the server keeps rows a later read no longer lists (a delisted ticker held still needs
 * its issuer).
 */
/** The key a ticker is stored and compared by: upper case, share-class separators as a dash («BRK.B» → «BRK-B»). */
export function secSymbolKey(symbol: string): string {
  return symbol.trim().toUpperCase().replace(/[./]/g, "-");
}

const secSymbol = z.string().regex(/^[A-Z0-9][A-Z0-9.\-/]{0,19}$/);

/** A field the SEC record may leave blank: trimmed, an empty string sent as null. */
const secText = (max: number) => z.string().trim().min(1).max(max).nullable();

export const securityIssuersKind = defineIngestKind({
  kind: "security.issuers",
  schema_version: 1,
  description: "SEC EDGAR facts: each US-listed ticker's registrant, fund-list flag, and each registrant's incorporation.",
  ref: "read",
  payload: z
    .object({
      read_at: z.iso.datetime({ offset: true }),
      tickers: z
        .array(
          z
            .object({
              /** The symbol as the SEC prints it (share classes with a dash: «BRK-B»). */
              symbol: secSymbol,
              cik: z.number().int().positive(),
              /** The exchange `company_tickers_exchange.json` names; null for a fund-list-only ticker. */
              exchange: secText(40),
              /** Listed in `company_tickers_mf.json` (mutual funds and ETFs, by share class). */
              fund: z.boolean(),
            })
            .strict()
        )
        .min(1)
        .max(200_000)
        .refine((ts) => new Set(ts.map((t) => t.symbol)).size === ts.length, { message: "a symbol is listed twice" }),
      issuers: z
        .array(
          z
            .object({
              cik: z.number().int().positive(),
              name: z.string().trim().min(1).max(300),
              /** EDGAR's `entityType` («operating», «other», …). */
              entity_type: secText(40),
              sic_description: secText(200),
              /** `stateOfIncorporation`: a US state code or EDGAR's country code («L2», «E9», …). */
              incorporation_code: secText(10),
              incorporation_description: secText(100),
              /** The business address's `stateOrCountryDescription` (a US state code or a country name). */
              business_location: secText(100),
              /** The registrant files 20-F, 40-F or 6-K reports (a foreign private issuer), among its recent filings. */
              foreign_forms: z.boolean(),
              /** When the feeder fetched this registrant's record. */
              fetched_at: z.iso.datetime({ offset: true }),
            })
            .strict()
        )
        .max(100_000)
        .refine((is) => new Set(is.map((i) => i.cik)).size === is.length, { message: "a registrant is listed twice" }),
    })
    .strict(),
});

export type SecurityIssuersPayload = z.infer<typeof securityIssuersKind.payload>;

/** `details` of an applied `security.issuers`. */
export type SecurityIssuersApplyDetails = {
  tickers: number;
  issuers: number;
  /** Tickers on file that this read no longer lists (kept). */
  tickers_not_listed: number;
  /** Registrants whose derived situs changed with this read. */
  situs_changed: number;
};
