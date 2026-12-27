/**
 * Old staged documents of a card or account that is not on file. A recent one is sent on every run; an
 * old one is a gap in the history, and sending it again only repeats the refusal. It stays in its folder,
 * named in {@link HELD_FILE} beside the digest of the accounts the server had when it refused it, and is
 * sent again once that digest changes: when an account it may fit is created. What a run spends on the
 * held ones is one question to the server, however many there are.
 */
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import type { AccountsOnFileResult } from "nw-tracker-contracts";

export const HELD_FILE = ".held-without-account.json";

const heldSchema = z.object({ accounts: z.string(), files: z.array(z.string()) }).strict();

export type HeldDocuments<D> = {
  /** What to send this run. */
  send: D[];
  /** Refused before by the accounts still on file: not sent. */
  held: D[];
  /** After the send: the documents refused for want of an account. The old ones are held from now on. */
  record(refused: readonly D[]): void;
};

export async function heldDocuments<D>(
  dir: string,
  docs: readonly D[],
  o: { name(doc: D): string; isOld(doc: D): boolean; accountsOnFile(): Promise<AccountsOnFileResult> }
): Promise<HeldDocuments<D>> {
  const file = path.join(dir, HELD_FILE);
  if (!docs.some(o.isOld)) {
    fs.rmSync(file, { force: true });
    return { send: [...docs], held: [], record: () => {} };
  }
  // Asked before the send: an account created meanwhile is a change the next run sees.
  const { digest } = await o.accountsOnFile();
  const known = fs.existsSync(file) ? parseJsonWith(heldSchema, fs.readFileSync(file, "utf8"), file) : null;
  const names = new Set(known?.accounts === digest ? known.files : []);
  const isHeld = (d: D): boolean => o.isOld(d) && names.has(o.name(d));
  const held = docs.filter(isHeld);
  return {
    send: docs.filter((d) => !isHeld(d)),
    held,
    record(refused) {
      const files = [...held, ...refused.filter(o.isOld)].map(o.name).sort();
      fs.writeFileSync(file, JSON.stringify({ accounts: digest, files }, null, 2));
    },
  };
}
