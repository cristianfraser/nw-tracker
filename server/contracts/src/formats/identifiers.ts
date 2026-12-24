/**
 * Identifiers as documents print them, reduced to what compares: a RUT, a bank account number,
 * a service number with a check letter. Each rule is applied to both sides of a comparison, so
 * printing differences (dots, dashes, spaces, leading zeros, a lower-case «k») never decide a match.
 */

/**
 * A number that ends in a check digit that may be «K»: its digits and the check letter, upper
 * case, no leading zeros — «000123456-k» → «123456K».
 */
export function normalizeCheckDigitId(raw: string | null | undefined): string {
  return String(raw ?? "").replace(/[^0-9kK]/g, "").toUpperCase().replace(/^0+/, "");
}

/** A RUT for comparison: «01.234.567-k» → «1234567K» (verifier kept). */
export function normalizeRut(rut: string | null | undefined): string {
  return normalizeCheckDigitId(rut);
}

/** A RUT's digits without its verifier: «11.111.111-1» → «11111111». Throws on text that is no RUT. */
export function rutDigitsWithoutVerifier(rut: string): string {
  const n = normalizeRut(rut);
  if (!/^\d+[\dK]$/.test(n)) throw new Error(`Not a RUT: ${JSON.stringify(rut)}`);
  return n.slice(0, -1);
}

/**
 * Whether text is a RUT whose verifier matches its digits (module 11): «12.345.678-5» → true,
 * «12.345.678-9» → false. Tells a RUT a document prints from any other number (an account, a
 * document number), which carries no verifier of its own.
 */
export function rutVerifierHolds(raw: string | null | undefined): boolean {
  const n = normalizeRut(raw);
  if (!/^\d{6,9}[\dK]$/.test(n)) return false;
  let sum = 0;
  let weight = 2;
  for (let i = n.length - 2; i >= 0; i--) {
    sum += Number(n[i]) * weight;
    weight = weight === 7 ? 2 : weight + 1;
  }
  const rest = 11 - (sum % 11);
  const verifier = rest === 11 ? "0" : rest === 10 ? "K" : String(rest);
  return n.endsWith(verifier);
}

/**
 * A bank account number for comparison: digits only, no leading zeros — the bank prints
 * «001234567890» or «0-070-08-12345-6», an MT103 «1234567890».
 */
export function normalizeAccountNumber(raw: string | null | undefined): string {
  return String(raw ?? "").replace(/\D/g, "").replace(/^0+/, "");
}

/** The canonical spelling of a RUT: «12.345.678-5» or «123456785» → «12345678-5» (no dots, upper-case verifier). */
export function formatRut(rut: string): string {
  const n = normalizeRut(rut);
  return `${n.slice(0, -1)}-${n.slice(-1)}`;
}

/** A sign-in name that is a RUT as people write one, its verifier holding. */
const isRutAccount = (account: string): boolean => /^[\d.]+-?[\dkK]$/.test(account) && rutVerifierHolds(account);

/**
 * The one spelling of a sign-in name (also a Keychain account): an e-mail in lower case, a RUT
 * as `formatRut` writes it, anything else as it is. Two names with one canonical
 * spelling are the same account.
 */
export function canonicalAccount(account: string): string {
  const value = account.trim();
  if (value.includes("@")) return value.toLowerCase();
  return isRutAccount(value) ? formatRut(value) : value;
}

/**
 * The spellings an account may be on file under, the given one first: for a lookup that matches
 * letter for letter. A RUT's are all of them; an e-mail's capitals cannot be listed, only the
 * canonical spelling.
 */
export function accountSpellings(account: string): string[] {
  const canonical = canonicalAccount(account);
  const written = [account, canonical];
  if (isRutAccount(canonical)) {
    const dotted = canonical.replace(/\B(?=(\d{3})+-)/g, ".");
    for (const form of [canonical, dotted, canonical.replace("-", "")]) written.push(form, form.toLowerCase());
  }
  return [...new Set(written)];
}
