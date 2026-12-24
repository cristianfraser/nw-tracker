import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import type { BankName } from "./bankName.js";
import { resolveCfraserDir } from "./paths.js";

/**
 * Personal identifiers live in gitignored `cfraser/`, never in the repo — same convention as
 * `cfraser/organize-identifiers.json`. The RUT is both the login username and the Keychain account.
 */
export type BankConfig = {
  /** Login RUT, e.g. "12.345.678-5" — empty for banks that sign in with an email. */
  rut: string;
  /** Login e-mail — empty for banks that sign in with a RUT. */
  email: string;
  /** Keychain service holding the password (default `nw-tracker-<bank>`). */
  keychain_service: string;
  /** Login username AND Keychain account: the RUT or the e-mail, per bank. */
  loginAccount: string;
  /**
   * Santander only, optional: the dollar cuenta corriente's account number (digits only, as the
   * bank prints it in a contract id — leading zeros allowed) — `"usd_checking_account_number"` in
   * `cfraser/santander-fetch.json`. The `checking-usd-movements` step identifies that account's
   * transactions call by this number in the REQUEST BODY, never by what is on screen. Null when
   * the file does not declare one: the step then reports itself as not reached.
   */
  usd_checking_account_number: string | null;
  /**
   * MetLife only, optional: the card the mortgage cuota is paid with (4 digits) —
   * `"paid_with_card_last4"` in `cfraser/metlife-fetch.json`. The receipt mail does not name the
   * card, so `import:metlife-receipts` declares it (`metlifeReceiptCardLast4`); the login ignores it.
   */
  paid_with_card_last4: string | null;
};

export type { BankName } from "./bankName.js";

/**
 * Which identifier each bank signs in with. Santander uses the RUT; Racional is a
 * brokerage app and uses an e-mail, so the field cannot be assumed.
 */
export const LOGIN_IDENTIFIER: Record<BankName, "rut" | "email"> = {
  santander: "rut",
  racional: "email",
  "afp-uno": "rut",
  buk: "email",
  // The AFC signs in through ClaveÚnica: the RUT is the RUN there, the clave is ClaveÚnica's.
  afc: "rut",
  // MetLife Hipotecario's «Portal de Clientes»: RUT + clave, then a mailed Clave Dinámica.
  metlife: "rut",
} as const;

export function resolveBankConfigPath(bank: BankName): string {
  return path.join(resolveCfraserDir(), `${bank}-fetch.json`);
}

/**
 * Whether this install set the site up (its `<bank>-fetch.json` exists). A poll leaves out the
 * steps of a site nobody configured; a file that exists but reads wrong still fails its step.
 */
export function bankConfigExists(bank: BankName): boolean {
  return fs.existsSync(resolveBankConfigPath(bank));
}

export function loadBankConfig(bank: BankName): BankConfig {
  const file = resolveBankConfigPath(bank);
  const kind = LOGIN_IDENTIFIER[bank];
  const sample =
    kind === "email"
      ? `{\n  "email": "you@example.com",\n  "keychain_service": "nw-tracker-${bank}"\n}`
      : `{\n  "rut": "12.345.678-9",\n  "keychain_service": "nw-tracker-${bank}"\n}`;
  if (!fs.existsSync(file)) {
    throw new Error(`Missing ${file}. Create it with:\n${sample}`);
  }
  const raw: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
  if (typeof raw !== "object" || raw === null) throw new Error(`${file} must contain a JSON object.`);
  const cfg = raw as Partial<BankConfig>;
  const rut = String(cfg.rut ?? "").trim();
  const email = String(cfg.email ?? "").trim();
  const loginAccount = kind === "email" ? email : rut;
  if (!loginAccount) {
    throw new Error(`${file} is missing "${kind}". Expected shape:\n${sample}`);
  }
  const keychain_service = String(cfg.keychain_service ?? `nw-tracker-${bank}`).trim();
  assertKeychainServiceBelongsToBank(bank, keychain_service, file);
  const usd_checking_account_number = readOptionalAccountNumber(cfg, "usd_checking_account_number", file);
  const paid_with_card_last4 = readOptionalCardLast4(cfg, file);
  return { rut, email, keychain_service, loginAccount, usd_checking_account_number, paid_with_card_last4 };
}

/** An optional card ending: absent → null; present → exactly four digits, else the file is wrong. */
function readOptionalCardLast4(cfg: Partial<BankConfig>, file: string): string | null {
  const raw = cfg.paid_with_card_last4;
  if (raw === undefined || raw === null || raw === "") return null;
  const value = String(raw).trim();
  if (!/^\d{4}$/.test(value)) throw new Error(`${file} "paid_with_card_last4" must be the card's last four digits, got ${JSON.stringify(value)}.`);
  return value;
}

/**
 * One key of a source's file, for a mail reader: read without what only the site's sign-in needs
 * (a login name, a Keychain item), so mail is read on an installation that never signs in there.
 * Null when the file or the key is absent.
 */
function mailReaderValue(bank: BankName, key: "rut" | "paid_with_card_last4"): string | null {
  const file = resolveBankConfigPath(bank);
  if (!fs.existsSync(file)) return null;
  const value = parseJsonWith(z.record(z.string(), z.unknown()), fs.readFileSync(file, "utf8"), file)[key];
  // A hand-written file may hold the card as a number, as `loadBankConfig` takes it.
  return (typeof value === "string" || typeof value === "number") && String(value).trim() ? String(value).trim() : null;
}

/** How the AFC's site is signed in to: its own clave, or ClaveÚnica (RUN, clave and a mailed code). */
export type AfcLoginMethod = "afc" | "clave_unica";

/**
 * `"login"` in `cfraser/afc-fetch.json`, which `npm run setup` writes; absent means the AFC's own
 * clave, as before the key existed. The clave is then the Keychain item of that method:
 * `nw-tracker-afc`, or `nw-tracker-clave-unica` (account: the RUT in both).
 */
export function afcLoginMethod(): AfcLoginMethod {
  const file = resolveBankConfigPath("afc");
  if (!fs.existsSync(file)) return "afc";
  const value = parseJsonWith(z.record(z.string(), z.unknown()), fs.readFileSync(file, "utf8"), file).login;
  if (value === undefined) return "afc";
  if (value !== "afc" && value !== "clave_unica") throw new Error(`${file} "login" must be "afc" or "clave_unica", got ${JSON.stringify(value)}.`);
  return value;
}

/**
 * The RUT a mailed PDF of this source is locked with (the AFC's cartolas, the employer's payslips).
 * Asked for only when such a PDF arrives; `npm run setup` writes it into every source's file.
 */
export function mailDocumentRut(bank: "afc" | "buk"): string {
  const rut = mailReaderValue(bank, "rut");
  if (rut === null) {
    throw new Error(`${resolveBankConfigPath(bank)} holds no "rut": the PDF this mail brought is locked with it. Run npm run setup (the RUT step), or write { "rut": "12.345.678-9" } there.`);
  }
  return rut;
}

/**
 * The card MetLife's cuotas are charged to. The receipt mail does not print it and the server
 * plants the charge on that card, so a receipt cannot be sent without it; asked for only when a
 * receipt arrives, so an installation with no MetLife mortgage needs no file.
 */
export function metlifeReceiptCardLast4(): string {
  const value = mailReaderValue("metlife", "paid_with_card_last4");
  if (value === null) {
    throw new Error(
      `${resolveBankConfigPath("metlife")} holds no "paid_with_card_last4" (the card the mortgage cuota is charged to; the receipt mail does not say). ` +
        `Run npm run setup (the MetLife step), or write { "paid_with_card_last4": "1234" } there.`
    );
  }
  if (!/^\d{4}$/.test(value)) throw new Error(`${resolveBankConfigPath("metlife")} "paid_with_card_last4" must be the card's last four digits, got ${JSON.stringify(value)}.`);
  return value;
}

/** An optional account-number field: absent → null; present → digits only, else the file is wrong. */
function readOptionalAccountNumber(cfg: Partial<BankConfig>, key: "usd_checking_account_number", file: string): string | null {
  const raw = cfg[key];
  if (raw === undefined || raw === null || raw === "") return null;
  const value = String(raw).trim();
  if (!/^\d{4,}$/.test(value)) {
    throw new Error(`${file} "${key}" must be the account number's digits only (leading zeros allowed), got ${JSON.stringify(value)}.`);
  }
  return value;
}

/**
 * Reject a config pointing at ANOTHER bank's Keychain item.
 *
 * These files get created by copying a sibling, and the service name is the easiest field to
 * forget (it happened on the first Racional run, which went looking for `nw-tracker-lider`).
 * A missing item merely fails, but a *valid* wrong one is worse: the run would try to log in
 * with another bank's password, and repeated failures are how accounts get locked. A custom
 * name that does not look like another bank's is left alone.
 */
function assertKeychainServiceBelongsToBank(
  bank: BankName,
  keychainService: string,
  file: string,
): void {
  const otherBanks = (Object.keys(LOGIN_IDENTIFIER) as BankName[]).filter((b) => b !== bank);
  const claimedBy = otherBanks.find((b) => keychainService === `nw-tracker-${b}`);
  if (!claimedBy) return;
  throw new Error(
    `${file} sets "keychain_service": "${keychainService}", which is ${claimedBy}'s item — ` +
      `signing in to ${bank} with ${claimedBy}'s password would just fail, and repeated ` +
      `failures can lock the account. Use "nw-tracker-${bank}" (or remove the field to default to it).`,
  );
}
