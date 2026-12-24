/**
 * The inboxes every mail reader reads (`cfraser/email-fetch.json`) and the Keychain item holding each
 * one's password. A leaf, so the session helper and the fetchers both read it.
 *
 *   { "inboxes": [{ "address": "you@gmail.com" }, { "address": "you@proton.me", "provider": "proton" }] }
 *
 * `{ "address": … }` alone is one Gmail inbox. The first inbox also keeps the database backup mail.
 * Proton has no IMAP of its own: its Bridge app serves it on this computer, under a password Bridge
 * shows (not the account's).
 */
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { canonicalAccount } from "nw-tracker-contracts/formats/identifiers";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { ensureDir, resolveCfraserDir, writeFileAtomic } from "../paths.js";

const PROVIDERS = {
  gmail: { host: "imap.gmail.com", port: 993, keychain_service: "nw-tracker-gmail" },
  proton: { host: "127.0.0.1", port: 1143, keychain_service: "nw-tracker-proton" },
} as const;

const inboxSchema = z
  .object({
    /** The mailbox's address; also the Keychain account of its password. */
    address: z.string().trim().min(1),
    provider: z.enum(["gmail", "proton"]).default("gmail"),
    keychain_service: z.string().trim().min(1).optional(),
    host: z.string().trim().min(1).optional(),
    port: z.number().int().positive().optional(),
  })
  .strict()
  .transform((i) => ({ ...i, ...PROVIDERS[i.provider], ...Object.fromEntries(Object.entries(i).filter(([, v]) => v !== undefined)) }));

const configSchema = z.union([z.object({ inboxes: z.array(inboxSchema).min(1) }).strict().transform((c) => c.inboxes), inboxSchema.transform((i) => [i])]);

export type MailProvider = keyof typeof PROVIDERS;
export type MailInbox = { address: string; provider: MailProvider; keychain_service: string; host: string; port: number };

/** Each provider's own domains; an address on any other may be at either (a custom domain). */
const PROVIDER_DOMAINS: Record<MailProvider, readonly string[]> = {
  gmail: ["gmail.com", "googlemail.com"],
  proton: ["proton.me", "protonmail.com", "pm.me"],
};

/** The provider an address says by itself, or null when only the person knows. */
export function mailProviderOf(address: string): MailProvider | null {
  const domain = canonicalAccount(address).split("@")[1] ?? "";
  return (Object.keys(PROVIDER_DOMAINS) as MailProvider[]).find((provider) => PROVIDER_DOMAINS[provider].includes(domain)) ?? null;
}

/** An inbox of a provider with that provider's server and Keychain service. */
export function mailInboxOf(address: string, provider: MailProvider): MailInbox {
  return { address, provider, ...PROVIDERS[provider] };
}

export function mailInboxesConfigPath(): string {
  return path.join(resolveCfraserDir(), "email-fetch.json");
}

/** The configured inboxes, in the file's order; no file, or an address listed twice, throws. */
export function loadMailInboxes(): MailInbox[] {
  const file = mailInboxesConfigPath();
  if (!fs.existsSync(file)) {
    throw new Error(
      `Missing ${file}. Create it with:\n` +
        `{ "inboxes": [{ "address": "you@gmail.com" }] }\n\n` +
        `Then store a Gmail APP PASSWORD (not the account password — needs 2FA enabled on the\n` +
        `Google account, https://myaccount.google.com/apppasswords):\n` +
        `  security add-generic-password -s ${PROVIDERS.gmail.keychain_service} -a "you@gmail.com" -w`
    );
  }
  const inboxes: MailInbox[] = parseJsonWith(configSchema, fs.readFileSync(file, "utf8"), file);
  const twice = inboxes.find((a, i) => inboxes.findIndex((b) => canonicalAccount(b.address) === canonicalAccount(a.address)) !== i);
  if (twice) throw new Error(`${file} lists ${twice.address} twice`);
  return inboxes;
}

/** Write the inboxes in the list form, each with only what differs from its provider's defaults; what was written must load. */
export function saveMailInboxes(inboxes: readonly MailInbox[]): void {
  const file = mailInboxesConfigPath();
  const entries = inboxes.map((inbox) => {
    const defaults = PROVIDERS[inbox.provider];
    return {
      address: inbox.address,
      provider: inbox.provider,
      ...(inbox.keychain_service !== defaults.keychain_service ? { keychain_service: inbox.keychain_service } : {}),
      ...(inbox.host !== defaults.host ? { host: inbox.host } : {}),
      ...(inbox.port !== defaults.port ? { port: inbox.port } : {}),
    };
  });
  ensureDir(path.dirname(file));
  writeFileAtomic(file, `${JSON.stringify({ inboxes: entries }, null, 2)}\n`);
  loadMailInboxes();
}
