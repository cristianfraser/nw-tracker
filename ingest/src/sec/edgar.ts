/**
 * The SEC's EDGAR, read for who issues each US-listed security (docs/broker-catalogs-plan.md C1):
 * the two ticker files (`company_tickers_exchange.json`: ticker → registrant (CIK) and exchange;
 * `company_tickers_mf.json`: mutual fund and ETF share classes) and each registrant's
 * submissions record (`data.sec.gov/submissions/CIK##########.json`), of which only the facts
 * `security.issuers` sends are kept.
 *
 * The SEC asks automated clients to name a contact in the User-Agent and to stay under 10
 * requests a second: the contact is `SEC_USER_AGENT` in the root `.env` (never committed), else the
 * e-mail `npm run setup` asked for ({@link secContact}), and the caller paces its requests.
 */
import { z } from "zod";
import { secSymbolKey } from "nw-tracker-contracts";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { loadRootDotenv } from "../rootDotenv.js";
import { loadSetupConfig } from "../setup/setupConfig.js";

export const SEC_TICKERS_EXCHANGE_URL = "https://www.sec.gov/files/company_tickers_exchange.json";
export const SEC_TICKERS_MF_URL = "https://www.sec.gov/files/company_tickers_mf.json";
export const secSubmissionsUrl = (cik: number): string => `https://data.sec.gov/submissions/CIK${String(cik).padStart(10, "0")}.json`;

/** Forms only a foreign private issuer files (annual reports and current reports). */
const FOREIGN_FORMS: ReadonlySet<string> = new Set(["20-F", "20-F/A", "40-F", "40-F/A", "6-K", "6-K/A"]);

/**
 * The User-Agent the SEC is read with, or why it is not read: `declined` where setup was told not to
 * give it an e-mail, `unset` where nothing states one.
 */
export type SecContact = { userAgent: string } | { userAgent: null; why: "declined" | "unset" };

export function secContact(): SecContact {
  loadRootDotenv();
  const stated = process.env.SEC_USER_AGENT?.trim().replace(/^["']|["']$/g, "");
  if (stated) return { userAgent: stated };
  const sec = loadSetupConfig()?.sec;
  if (sec === undefined) return { userAgent: null, why: "unset" };
  return sec.contact_email === null ? { userAgent: null, why: "declined" } : { userAgent: `nw-tracker ${sec.contact_email}` };
}

/** The standing `sec-contact-missing` notices: one while nobody was asked for the e-mail; a declined one is an answer. */
export function secContactNotices(contact: SecContact): { subject: string; text: string }[] {
  if (contact.userAgent !== null || contact.why === "declined") return [];
  return [
    {
      subject: "email",
      text:
        "The SEC's records of who issues each US-listed security are not read: the SEC asks whoever reads its site automatically " +
        "for a contact e-mail, and none is set. Run npm run setup, «SEC contact e-mail», to give one or to leave this read off.",
    },
  ];
}

/** One GET to the SEC, as text. An HTTP error throws, naming the status and the URL. */
export async function secGet(url: string, userAgent: string): Promise<string> {
  const res = await fetch(url, { headers: { "User-Agent": userAgent, Accept: "application/json" }, signal: AbortSignal.timeout(30_000) });
  const text = await res.text();
  if (!res.ok) throw new Error(`SEC ${res.status} for ${url}: ${text.slice(0, 200)}`);
  return text;
}

const exchangeFileSchema = z.object({
  fields: z.tuple([z.literal("cik"), z.literal("name"), z.literal("ticker"), z.literal("exchange")]),
  data: z.array(z.tuple([z.number().int().positive(), z.string(), z.string(), z.string().nullable()])),
});
const mfFileSchema = z.object({
  fields: z.tuple([z.literal("cik"), z.literal("seriesId"), z.literal("classId"), z.literal("symbol")]),
  data: z.array(z.tuple([z.number().int().positive(), z.string().nullable(), z.string().nullable(), z.string().nullable()])),
});

/**
 * The key of a fund-file symbol, or "" for none. That file is typed by the filers: some rows hold
 * the symbol in parentheses («(ABCDX)»), and some state «n/a» for a class without one.
 */
function fundSymbolKey(symbol: string): string {
  const bare = symbol.trim().replace(/^\((.*)\)$/, "$1");
  return bare.toLowerCase() === "n/a" ? "" : secSymbolKey(bare);
}

export type SecTicker = { symbol: string; cik: number; exchange: string | null; fund: boolean };

/**
 * The tickers of both files, one per symbol key: the exchange file's registrant and exchange, the
 * fund flag from the fund file. A symbol in the fund file only takes that file's registrant (the
 * fund's trust). A symbol listed twice in one file keeps its first row (EDGAR lists the primary
 * listing first); a row whose symbol is empty is dropped.
 */
export function mergeSecTickerFiles(exchangeText: string, mfText: string): SecTicker[] {
  const exchange = parseJsonWith(exchangeFileSchema, exchangeText, "company_tickers_exchange.json");
  const mf = parseJsonWith(mfFileSchema, mfText, "company_tickers_mf.json");
  const out = new Map<string, SecTicker>();
  for (const [cik, , ticker, exch] of exchange.data) {
    const key = secSymbolKey(ticker);
    if (key === "" || out.has(key)) continue;
    out.set(key, { symbol: key, cik, exchange: exch?.trim() || null, fund: false });
  }
  for (const [cik, , , symbol] of mf.data) {
    if (symbol == null) continue;
    const key = fundSymbolKey(symbol);
    if (key === "") continue;
    const seen = out.get(key);
    if (seen) seen.fund = true;
    else out.set(key, { symbol: key, cik, exchange: null, fund: true });
  }
  return [...out.values()];
}

/**
 * The registrants the exchange file names (fund-only tickers need no record: the fund flag
 * decides), in the file's order: EDGAR lists them largest first, so a run cut short by the
 * per-run cap has read the large caps a portfolio is likeliest to hold.
 */
export function exchangeTickerCiks(tickers: readonly SecTicker[]): number[] {
  return [...new Set(tickers.filter((t) => !t.fund).map((t) => t.cik))];
}

const submissionsSchema = z.object({
  cik: z.union([z.string(), z.number()]),
  name: z.string(),
  entityType: z.string().nullable().optional(),
  sicDescription: z.string().nullable().optional(),
  stateOfIncorporation: z.string().nullable().optional(),
  stateOfIncorporationDescription: z.string().nullable().optional(),
  addresses: z
    .object({ business: z.object({ stateOrCountryDescription: z.string().nullable().optional() }).partial().nullable().optional() })
    .partial()
    .nullable()
    .optional(),
  filings: z.object({ recent: z.object({ form: z.array(z.string()) }) }),
});

/** What `security.issuers` keeps of one registrant. */
export type SecIssuerFacts = {
  cik: number;
  name: string;
  entity_type: string | null;
  sic_description: string | null;
  incorporation_code: string | null;
  incorporation_description: string | null;
  business_location: string | null;
  foreign_forms: boolean;
  fetched_at: string;
};

const blankToNull = (v: string | null | undefined, max: number): string | null => {
  const t = v?.trim() ?? "";
  return t === "" ? null : t.slice(0, max);
};

/** The facts of a submissions record. Its `cik` must be the one asked for. */
export function issuerFactsFromSubmissions(text: string, cik: number, fetchedAt: string): SecIssuerFacts {
  const r = parseJsonWith(submissionsSchema, text, `SEC submissions CIK ${cik}`);
  if (Number(r.cik) !== cik) throw new Error(`SEC submissions CIK ${cik}: the record is CIK ${Number(r.cik)}`);
  return {
    cik,
    name: r.name.trim().slice(0, 300) || `CIK ${cik}`,
    entity_type: blankToNull(r.entityType, 40),
    sic_description: blankToNull(r.sicDescription, 200),
    incorporation_code: blankToNull(r.stateOfIncorporation, 10),
    incorporation_description: blankToNull(r.stateOfIncorporationDescription, 100),
    business_location: blankToNull(r.addresses?.business?.stateOrCountryDescription, 100),
    foreign_forms: r.filings.recent.form.some((f) => FOREIGN_FORMS.has(f.trim())),
    fetched_at: fetchedAt,
  };
}
