/**
 * The per-source files the fetchers read (`cfraser/<name>-fetch.json`: `config.ts`'s for the sites,
 * `lider-fetch.json` for the Python Lider fetcher), as the setup wizard writes them: a key it does
 * not set is kept as it was (an account number, the card a mortgage is paid with).
 */
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import type { BankName } from "../bankName.js";
import { ensureDir, resolveCfraserDir, writeFileAtomic } from "../paths.js";

export type FetchFileName = BankName | "lider";

const fetchFileSchema = z.record(z.string(), z.unknown());

function fetchFilePath(name: FetchFileName): string {
  return path.join(resolveCfraserDir(), `${name}-fetch.json`);
}

/** The file's keys, or null when there is no file. */
export function readFetchFile(name: FetchFileName): Record<string, unknown> | null {
  const file = fetchFilePath(name);
  if (!fs.existsSync(file)) return null;
  return parseJsonWith(fetchFileSchema, fs.readFileSync(file, "utf8"), file);
}

/** A text key of the file; null when the file or the key is absent or empty. */
export function fetchFileText(name: FetchFileName, key: string): string | null {
  const value = readFetchFile(name)?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** The Keychain service of a source's password: the file's, else `nw-tracker-<name>`. */
export function fetchKeychainService(name: FetchFileName): string {
  return fetchFileText(name, "keychain_service") ?? `nw-tracker-${name}`;
}

/** Delete the file when it holds nothing the wizard cannot write again: the RUT and the Keychain service. */
export function removeFetchFileWithoutOwnKeys(name: FetchFileName): void {
  const held = readFetchFile(name);
  if (held !== null && Object.keys(held).every((key) => key === "rut" || key === "keychain_service")) fs.rmSync(fetchFilePath(name));
}

/** Take one key out of the file, where it is there. */
export function removeFetchFileKey(name: FetchFileName, key: string): void {
  const held = readFetchFile(name);
  if (held === null || !(key in held)) return;
  const { [key]: _removed, ...rest } = held;
  writeFileAtomic(fetchFilePath(name), `${JSON.stringify(rest, null, 2)}\n`);
}

/** Set `patch`'s keys, keep the others, and state the Keychain service (the Lider fetcher requires the key). */
export function writeFetchFile(name: FetchFileName, patch: Record<string, string>): void {
  const file = fetchFilePath(name);
  const next = { ...readFetchFile(name), ...patch };
  next.keychain_service = fetchKeychainService(name);
  ensureDir(path.dirname(file));
  writeFileAtomic(file, `${JSON.stringify(next, null, 2)}\n`);
}
