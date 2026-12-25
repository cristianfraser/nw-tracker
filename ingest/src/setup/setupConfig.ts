/**
 * What `npm run setup` decided (`cfraser/setup.json`): the RUT, asked once, one on/off switch per
 * source, and the mortgage. The atom catalog reads the switches through it.
 *
 *   { "version": 1, "rut": "12345678-5", "sources": { "mail": { "enabled": true }, "racional": { "enabled": false } },
 *     "mortgage": { "lender": "metlife", "paid_with": "card" } }
 *
 * `mortgage.lender` is `"none"`, `"other"` (a lender nothing reads: the loan is kept by hand in the
 * app) or an id of `mortgageLenders.ts`, which also says how its cuota is paid: a receipt is mailed
 * and read only for one charged to a card. A file written before the key existed is read as what
 * its answers meant ({@link mortgageOfOlderFile}) and gets the key at the wizard's next save.
 *
 * A switch covers the steps that need that source's own sign-in or config (`Atom.source`,
 * `runner/atoms.ts`); a document the source mails is the mail source's. No file means every source
 * is on: an installation set up by hand, before this file existed, runs every step as it always
 * did. Once the file exists a source is on only when it says so: one it does not name was never
 * answered (the wizard was closed half-way) and stays off until it is. The file is read at each
 * use, so a change needs no restart.
 * `backups` is the exception: a file that does not name it is from before the question, and an
 * installation whose passphrase is stored was making its copies, so it keeps making them ({@link backupsSkip}).
 * It holds no secret: passwords are Keychain items (`keychain.ts`).
 */
import { SOURCE_IDS, type SourceId } from "nw-tracker-contracts";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { rutVerifierHolds } from "nw-tracker-contracts/formats/identifiers";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { DB_BACKUP_KEYCHAIN_ACCOUNT, DB_BACKUP_KEYCHAIN_SERVICE } from "../backup/dbMailBackup.js";
import { bankConfigExists } from "../config.js";
import { keychainStore } from "../keychain.js";
import { log } from "../log.js";
import { AUTOMATIC_LENDER_IDS, AUTOMATIC_LENDERS, automaticLender, type AutomaticLenderId } from "../mortgageLenders.js";
import { ensureDir, resolveCfraserDir, writeFileAtomic } from "../paths.js";
import { readFetchFile } from "./fetchFiles.js";

export { SOURCE_IDS, type SourceId };

const mortgageSchema = z.union([
  z.object({ lender: z.enum(["none", "other"]) }).strict(),
  z.object({ lender: z.enum(AUTOMATIC_LENDER_IDS), paid_with: z.enum(["card", "account"]) }).strict(),
]);

export type MortgageSetup = z.infer<typeof mortgageSchema>;

const setupConfigSchema = z
  .object({
    version: z.literal(1),
    /** With its verifier digit, which must hold: a mistyped RUT opens no PDF and signs in nowhere. */
    rut: z.string().refine(rutVerifierHolds, "not a RUT whose verifier digit holds").optional(),
    sources: z.partialRecord(z.enum(SOURCE_IDS), z.object({ enabled: z.boolean() }).strict()),
    /** Fintual has no config file of its own: its sign-in e-mail is kept here. */
    fintual: z.object({ email: z.email() }).strict().optional(),
    /** The Banco Central account's e-mail, kept for the wizard; the server reads it off the Keychain item. */
    bcentral: z.object({ email: z.email() }).strict().optional(),
    /**
     * The e-mail the SEC is given as the contact of the automated reads of its site (`sec/edgar.ts`);
     * null: asked, and answered that it is not to be given. Absent: never answered.
     */
    sec: z.object({ contact_email: z.email().nullable() }).strict().optional(),
    /** Absent: the mortgage question was never answered. */
    mortgage: mortgageSchema.optional(),
    /** The copies that leave the machine (the database mail, the Drive copy of `cfraser/`). Absent: never answered ({@link backupsSkip}). */
    backups: z.object({ enabled: z.boolean() }).strict().optional(),
  })
  .strict();

export type SetupConfig = z.infer<typeof setupConfigSchema>;

export function setupConfigPath(): string {
  return path.join(resolveCfraserDir(), "setup.json");
}

/**
 * The mortgage a card on a lender's file states: the old question was answered yes, or the file was
 * written by hand. The wizard defaults to it where no answer is stored.
 */
export function mortgageByCardOnFile(lenders: readonly { id: AutomaticLenderId }[] = AUTOMATIC_LENDERS): MortgageSetup | undefined {
  for (const lender of lenders) {
    const card = readFetchFile(lender.id)?.paid_with_card_last4;
    if (card !== undefined && card !== null && String(card).trim() !== "") return { lender: lender.id, paid_with: "card" };
  }
  return undefined;
}

/**
 * The mortgage a file without the key states. The wizard then asked one question per lender, "do
 * you have a mortgage with it?", and a yes always wrote the card its cuota is charged to into the
 * lender's file, whatever the portal's switch then said. So: a card on file is that lender, paid by
 * card; a switch left on without one is that lender with nothing to read receipts for; any other
 * answer was a no. Undefined where no lender was asked about yet.
 */
function mortgageOfOlderFile(sources: SetupConfig["sources"]): MortgageSetup | undefined {
  const asked = AUTOMATIC_LENDERS.filter((lender) => sources[lender.id] !== undefined);
  const byCard = mortgageByCardOnFile(asked);
  if (byCard) return byCard;
  const on = asked.find((lender) => sources[lender.id]?.enabled === true);
  if (on) return { lender: on.id, paid_with: "account" };
  return asked.length > 0 ? { lender: "none" } : undefined;
}

/** The stored setup, or null when the wizard never ran here; a file the schema refuses throws. */
export function loadSetupConfig(): SetupConfig | null {
  const file = setupConfigPath();
  if (!fs.existsSync(file)) return null;
  const config = parseJsonWith(setupConfigSchema, fs.readFileSync(file, "utf8"), file);
  if (config.mortgage !== undefined) return config;
  const mortgage = mortgageOfOlderFile(config.sources);
  return mortgage === undefined ? config : { ...config, mortgage };
}

export function saveSetupConfig(config: SetupConfig): void {
  const file = setupConfigPath();
  ensureDir(path.dirname(file));
  writeFileAtomic(file, `${JSON.stringify(setupConfigSchema.parse(config), null, 2)}\n`);
}

/** Whether each source is on, or null when the wizard never ran here (everything runs). */
export function sourceSwitches(): Record<SourceId, boolean> | null {
  const config = loadSetupConfig();
  if (config === null) return null;
  return Object.fromEntries(SOURCE_IDS.map((source) => [source, config.sources[source]?.enabled === true])) as Record<SourceId, boolean>;
}

/** The switches as every report to the server carries them: left out where the wizard never ran. */
export function reportedSourceSwitches(): { source_switches?: Record<SourceId, boolean> } {
  const source_switches = sourceSwitches();
  return source_switches === null ? {} : { source_switches };
}

/** Why a source's steps are left out, or null when they run (see the header for what absent means). */
export function sourceSwitchedOff(source: SourceId): string | null {
  const config = loadSetupConfig();
  if (config === null) return null;
  const enabled = config.sources[source]?.enabled;
  if (enabled === true) return null;
  return enabled === false ? `${source} is switched off (npm run setup)` : `${source} is not set up yet (npm run setup)`;
}

/**
 * Why nothing a lender mails is read here, or null when it is. Decided by the mortgage answer, never by
 * a file being there. Only an installation set up by hand, which has no `setup.json` to ask, is judged
 * as before the wizard existed: by its `<lender>-fetch.json`.
 */
export function lenderSkip(lender: AutomaticLenderId): string | null {
  const { name } = automaticLender(lender);
  const config = loadSetupConfig();
  if (config === null) return bankConfigExists(lender) ? null : `no ${name} credit is set up on this install (${lender}-fetch.json)`;
  const mortgage = config.mortgage;
  if (mortgage === undefined) return "the mortgage question is not answered yet (npm run setup)";
  if (mortgage.lender === "none") return "no mortgage on this install (npm run setup)";
  if (mortgage.lender !== lender) return `the mortgage is not with ${name}: its payments are kept by hand in the app (npm run setup)`;
  return null;
}

/** Why the receipts a lender mails are not read here, or null when they are: it mails one only for a cuota charged to a card. */
export function lenderReceiptsSkip(lender: AutomaticLenderId): string | null {
  const skip = lenderSkip(lender);
  if (skip !== null) return skip;
  const mortgage = loadSetupConfig()?.mortgage;
  if (mortgage?.lender === lender && mortgage.paid_with === "account") {
    return `the cuota is paid from an account, and ${automaticLender(lender).name} mails a receipt only for one charged to a card (npm run setup)`;
  }
  return null;
}

/** Whether the passphrase's item is there, by its attributes: the secret is not read. */
function backupPassphraseStored(): boolean {
  try {
    return keychainStore().storedAccount(DB_BACKUP_KEYCHAIN_SERVICE, DB_BACKUP_KEYCHAIN_ACCOUNT) !== null;
  } catch (err) {
    log(`the Keychain could not say whether a backup passphrase is stored, so the copies are tried: ${err instanceof Error ? err.message : String(err)}`);
    return true;
  }
}

/**
 * Why the copies that leave the machine (the database mail, the Drive copy of `cfraser/`) are not
 * made here, or null when they are. They need a passphrase in the Keychain and Drive access, which a
 * new installation has not got: left on, both units would fail every night. So where the question was
 * never answered the stored passphrase answers it, or a file written by an older wizard would end the
 * copies of an installation that has them without a word. A Keychain that cannot be asked leaves them
 * on: their own steps then fail and say why.
 */
export function backupsSkip(passphraseStored: () => boolean = backupPassphraseStored): string | null {
  const config = loadSetupConfig();
  if (config === null || (config.backups?.enabled ?? passphraseStored())) return null;
  return "off-machine backups are not turned on (npm run setup, README «Backups»)";
}
