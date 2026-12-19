/**
 * ISO 6166 ISINs: two letters of the issuer's country (or a code such as XS), nine characters of
 * the national number, one check digit (Luhn over the digits, each letter read as 10–35). A leaf.
 */

import { isValidIsin } from "nw-tracker-contracts/formats/isin";

/** `isin` upper-cased and checked; throws naming `what` when it is not a valid ISIN. */
export function requireValidIsin(isin: string, what: string): string {
  const v = isin.trim().toUpperCase();
  if (!isValidIsin(v)) throw new Error(`${what}: «${isin}» is not a valid ISIN (shape or check digit)`);
  return v;
}

/** The two-letter prefix of a valid ISIN: the issuer's country under ISO 6166. */
export function isinCountry(isin: string): string {
  return isin.slice(0, 2);
}
