/**
 * Which of the nightly's certificates stay. A night asks for the last twelve months, so its pair mostly repeats the one
 * before it, and there is one for each night the site's cuotas are not the ledger's. A pair goes only when every row it
 * states, and every month it covers, is on another pair that stays and can be sent again (its account is kept). What a
 * newer one states otherwise is therefore kept in both. Whole histories (`--whole-history`) are never deleted, nor what
 * was named by its day alone, nor a pair that does not parse.
 */
import fs from "node:fs";
import path from "node:path";
import type { RawReading } from "../rawReadings.js";
import { certificateRead, homeOf, type CertificateScope } from "./account.js";
import { parseContributionsCertificate, parseMovementsCertificate, pdfLayoutText, type CertificateHeader } from "../pensionCertificates/certificates.js";

/** The certificates of one read, one of them alone when the site did not serve the other. `states`: null for what cannot be read. */
type Kept = { scope: CertificateScope; at: Date; files: string[]; states: ReadonlySet<string> | null };

/** Each month a certificate covers and each row it states, two equal rows as two. */
function statementsOf(list: "contributions" | "movements", { from_period, to_period, rows }: CertificateHeader & { rows: readonly object[] }): string[] {
  const out: string[] = [];
  const month = new Date(`${from_period}-01T00:00:00Z`);
  for (let m = from_period; m <= to_period; m = month.toISOString().slice(0, 7)) {
    out.push(`${list} ${m}`);
    month.setUTCMonth(month.getUTCMonth() + 1);
  }
  const times = new Map<string, number>();
  for (const row of rows) {
    const text = JSON.stringify(row);
    const n = (times.get(text) ?? 0) + 1;
    times.set(text, n);
    out.push(`${list} ${text} ${n}`);
  }
  return out;
}

function statesOf(files: readonly string[], textOf: (pdf: Buffer) => string): ReadonlySet<string> | null {
  try {
    return new Set(
      files.flatMap((file) => {
        const text = textOf(fs.readFileSync(file));
        return file.endsWith("-cotizaciones.pdf") ? statementsOf("contributions", parseContributionsCertificate(text)) : statementsOf("movements", parseMovementsCertificate(text));
      })
    );
  } catch {
    // The run that read it said so.
    return null;
  }
}

const within = (states: ReadonlySet<string>, others: ReadonlySet<string>): boolean => [...states].every((s) => others.has(s));

/**
 * Called once the server answered the newest read. `taken`: it accepted it. While it does not, each night's pair may
 * be refused like the last, and only the ones between the first and the last that state the same go: the first may be
 * the one it accepted. Returns the names deleted.
 */
export function pruneCertificates(dir: string, readings: readonly RawReading[], taken: boolean, textOf: (pdf: Buffer) => string = pdfLayoutText): string[] {
  const byRead = new Map<string, { scope: CertificateScope; at: Date; files: string[] }>();
  for (const name of fs.readdirSync(dir).sort()) {
    const read = certificateRead(name);
    if (read === null) continue;
    const key = `${read.scope} ${read.at.toISOString()}`;
    const known = byRead.get(key) ?? { ...read, files: [] };
    known.files.push(path.join(dir, name));
    byRead.set(key, known);
  }
  const kept: Kept[] = [...byRead.values()].sort((a, b) => a.at.getTime() - b.at.getTime()).map((k) => ({ ...k, states: statesOf(k.files, textOf) }));
  const withAccount = new Set(readings.filter((r) => homeOf(r) !== null).map((r) => r.at.getTime()));
  const complete = (k: Kept) => k.files.length === 2 && withAccount.has(k.at.getTime());
  // Of the whole histories `storedSends` sends the newest, and no read before it.
  const history = kept.findLast((k) => k.scope === "whole" && complete(k));
  const canBeSent = (k: Kept) => complete(k) && (history === undefined || k === history || (k.scope === "read" && k.at > history.at));
  const nightly = kept.filter((k) => k.scope === "read");
  const newest = nightly.at(-1);
  const older = nightly.slice(0, -1);
  const same = (k: Kept) => k.states !== null && newest?.states != null && k.states.size === newest.states.size && within(k.states, newest.states);
  const candidates = taken ? older : older.filter(same).slice(1);

  const gone = new Set<Kept>();
  // Oldest first: of a window that moves a month at a time, the pairs in between go, and about one a year stays.
  for (const k of candidates) {
    if (k.states === null) continue;
    const others = new Set(kept.filter((o) => o !== k && !gone.has(o) && canBeSent(o)).flatMap((o) => [...(o.states ?? [])]));
    if (within(k.states, others)) gone.add(k);
  }
  const files = [...gone].flatMap((k) => k.files);
  for (const file of files) fs.rmSync(file);
  return files.map((f) => path.basename(f));
}
