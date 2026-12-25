import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import type { BankName } from "./bankName.js";
import { resolveCfraserDir } from "./paths.js";

/**
 * Personal identifiers live in gitignored `cfraser/`, never in the repo. The RUT is both the
 * login username and the Keychain account.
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

export function loadBankConfig(bank: BankName): BankConfig {
  const file = resolveBankConfigPath(bank);
  const kind = LOGIN_IDENTIFIER[bank];
  const sample =
    kind === "email"
      ? `{\n  "email": "you@example.com",\n  "keychain_service": "nw-tracker-${bank}"\n}`
      : `{\n  "rut": "12345678-5",\n  "keychain_service": "nw-tracker-${bank}"\n}`;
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
  return { rut, email, keychain_service, loginAccount };
}

/**
 * One key of a source's file, for a mail reader: read without what only the site's sign-in needs
 * (a login name, a Keychain item), so mail is read on an installation that never signs in there.
 * Null when the file or the key is absent.
 */
function mailReaderValue(bank: BankName, key: "rut"): string | null {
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
    throw new Error(`${resolveBankConfigPath(bank)} holds no "rut": the PDF this mail brought is locked with it. Run npm run setup (the RUT step), or write { "rut": "12345678-5" } there.`);
  }
  return rut;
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
