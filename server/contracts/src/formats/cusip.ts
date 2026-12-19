import { isValidIsin } from "./isin.js";

/**
 * The CUSIP inside a US ISIN (characters 3–11 of «US» + CUSIP + check digit), the tax id the SII's
 * DJ 1929 prints for a US issuer. The input is trimmed and upper-cased; throws naming the ISIN when
 * it is not a valid ISIN or not a US one (another country's identifier is not a CUSIP).
 */
export function cusipOfIsin(isin: string): string {
  const v = isin.trim().toUpperCase();
  if (!isValidIsin(v)) throw new Error(`cusipOfIsin: «${isin}» is not a valid ISIN (shape or check digit)`);
  if (!v.startsWith("US")) throw new Error(`cusipOfIsin: ${v} is not a US ISIN, so it carries no CUSIP`);
  return v.slice(2, 11);
}
