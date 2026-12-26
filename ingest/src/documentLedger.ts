import path from "node:path";
import { ensureDir, resolveCfraserDir, writeFileAtomic } from "./paths.js";
import type { BankName } from "./config.js";
import { withFileLockSync } from "./fileLock.js";
import { readJsonStateFile } from "./stateFile.js";

/**
 * Which periodic documents have already been fetched.
 *
 * Monthly documents are worth exactly one download each. Without this the fetcher would re-request
 * the same cartola every night — pointless traffic against a bank that is already sensitive to it,
 * and it can't be answered by looking at the inbox, because `import:cfraser-inbox` moves files out
 * to their archive directories as soon as they are imported.
 *
 * The intended rhythm: a period becomes due the day after it closes, is retried once a day until
 * the bank actually publishes it, and is never asked for again afterwards.
 */
/**
 * Ledger namespaces: the web-session banks plus e-mail-only sources. Lider has no web
 * session any more (its statement and boletas arrive by mail), but its documents keep
 * their own namespace so the keys never collide with a bank's.
 */
export type DocumentSource = BankName | "lider" | "fintual" | "apple";

type Ledger = Partial<Record<DocumentSource, Record<string, string[]>>>;

function ledgerFile(): string {
  return path.join(ensureDir(resolveCfraserDir()), ".scraper-documents.json");
}

/** No file is an empty ledger; a corrupt one throws — read as empty, every document in the window is fetched again. */
function readLedger(): Ledger {
  return (readJsonStateFile(ledgerFile()) ?? {}) as Ledger;
}

/**
 * When set, `hasDocument` reports nothing as fetched.
 *
 * Set once per run from `--force`, so re-fetching a document you already have is a deliberate act
 * rather than something the ledger silently prevents while you are testing.
 */
let forceRefetch = false;

export function setForceRefetch(force: boolean): void {
  forceRefetch = force;
}

export function hasDocument(bank: DocumentSource, kind: string, key: string): boolean {
  if (forceRefetch) return false;
  return (readLedger()[bank]?.[kind] ?? []).includes(key);
}

/** Every key on file under a kind, in the order recorded. A list of what is wanted, so `--force` does not empty it. */
export function recordedKeys(bank: DocumentSource, kind: string): string[] {
  return readLedger()[bank]?.[kind] ?? [];
}

/**
 * Read, add and write under the ledger's lock. The mail fetcher (`email/mailFetcher.ts`) and the
 * Santander session (`santander/siteCartolas.ts`) record documents, in lanes of one poll: the lock
 * keeps one from dropping the other's record.
 * `last` moves a key already on file to the end, for a kind whose order says what was asked last.
 */
export function recordDocument(bank: DocumentSource, kind: string, key: string, opts: { last?: boolean } = {}): void {
  const file = ledgerFile();
  withFileLockSync(file, () => {
    const ledger = readLedger();
    const forBank = (ledger[bank] ??= {});
    const keys = forBank[kind] ?? [];
    if (keys.includes(key) && !opts.last) return;
    forBank[kind] = [...keys.filter((k) => k !== key), key];
    writeFileAtomic(file, JSON.stringify(ledger, null, 2));
  });
}

