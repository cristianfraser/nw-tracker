import { z } from "zod";

/**
 * Raw documents the user uploads in the app (docs/ingest-split-plan.md, Phase 3): the server never
 * reads a bank's own format, so it forwards the file to the feeder, which answers with the
 * payload of an ingest kind; the server then applies it like any other.
 *
 *   server → feeder  POST <feeder>/parse/<format>   FeederParseRequest → FeederParseResult | 422
 */
export const FEEDER_PARSE_PATH = "/parse";

/**
 * The upload formats the feeder reads. `santander.checking_xlsx`: the «últimos movimientos»
 * workbook; `card_statement.pdf`: a credit-card statement PDF (any issuer the parser reads), read
 * as `card.statement` canonical statements; `santander.checking_cartola_xlsx`: a monthly cuenta corriente cartola,
 * read as `bank_account.statements`; `card.web_paste`: text pasted from a card issuer's web table
 * (UTF-8), read as a `card.pasted_listing` (`pastedListing.ts`, a parse-only result).
 */
export const FEEDER_PARSE_FORMATS = [
  "santander.checking_xlsx",
  "card_statement.pdf",
  "santander.checking_cartola_xlsx",
  "card.web_paste",
] as const;
export type FeederParseFormat = (typeof FEEDER_PARSE_FORMATS)[number];

/**
 * The issuers whose card statement PDFs the parser reads (the server's issuer slugs). A
 * `card_statement.pdf` request names the issuer of the account it was uploaded to: the parser takes
 * the issuer from the document's source, never from its text.
 */
export const CARD_STATEMENT_PDF_ISSUERS = ["santander", "bci"] as const;
export type CardStatementPdfIssuer = (typeof CARD_STATEMENT_PDF_ISSUERS)[number];

export const feederParseRequestSchema = z
  .object({
    filename: z.string().min(1).max(512),
    content_base64: z.string().min(1),
    /** The uploading account's card issuer: `card_statement.pdf` requires it, no other format reads it. */
    issuer: z.enum(CARD_STATEMENT_PDF_ISSUERS).optional(),
  })
  .strict();

export type FeederParseRequest = z.infer<typeof feederParseRequestSchema>;

/** The payload of `kind` (checked by the server against that kind's schema before applying). */
export const feederParseResultSchema = z
  .object({ kind: z.string().min(1), schema_version: z.number().int().positive(), payload: z.unknown() })
  .strict();

export type FeederParseResult = z.infer<typeof feederParseResultSchema>;

/**
 * 422 body. `not_this_format`: the file is not what the format reads (the server may try
 * another path it owns); `unreadable`: it is, but it does not decode.
 */
export const feederParseErrorSchema = z
  .object({ error: z.enum(["not_this_format", "unreadable"]), message: z.string() })
  .strict();

export type FeederParseError = z.infer<typeof feederParseErrorSchema>;
