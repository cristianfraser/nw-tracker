/**
 * ISO 6166 ISINs: two letters of the issuer's country (or a code such as XS), nine characters of
 * the national number, one check digit (Luhn over the digits, each letter read as 10–35). A leaf.
 */

const ISIN_SHAPE = /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/;

/** Whether `isin` has an ISIN's shape and its check digit matches. */
export function isValidIsin(isin: string): boolean {
  if (!ISIN_SHAPE.test(isin)) return false;
  const digits = [...isin.slice(0, 11)].map((c) => (c >= "A" ? String(c.charCodeAt(0) - 55) : c)).join("");
  let sum = 0;
  // Luhn: double every second digit from the right of the payload (the check digit sits after it).
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 0) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return (10 - (sum % 10)) % 10 === Number(isin[11]);
}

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
