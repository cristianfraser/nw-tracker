/**
 * The account's whole history, read once by hand and kept (`fetch:afp-uno -- --whole-history`): both certificates
 * from the first período the AFP system had, beside the account of the same read, for a document replay
 * (docs/document-replay.md). `fetchMain.ts` signs in and gives the two requests; nothing here reaches the site.
 *
 * The files are written before anything reads them, under a name of their own, and nothing deletes or replaces
 * them, whatever the server makes of them.
 */
import fs from "node:fs";
import path from "node:path";
import { log } from "../log.js";
import { createAnswerFile } from "../paths.js";
import { storedReadings } from "../rawReadings.js";
import {
  ACCOUNT_READING,
  certificateFile,
  freeCertificateNth,
  homeOf,
  keptReads,
  recentPeriods,
  yyyymmToPeriod,
  type Home,
  type AccountSend,
} from "./account.js";
import { parseContributionsCertificate, parseMovementsCertificate, pdfLayoutText } from "../pensionCertificates/certificates.js";
import { sendStoredRead } from "./send.js";

/** The month the AFP system began: a movements certificate from here holds everything. */
export const FIRST_PERIOD = "198105";
/** A contribution, by the site's movement code: each is on both certificates. */
const CONTRIBUTION_CODE = "110101";

/** Why these arguments cannot go together, or null. */
export function wholeHistoryRefusal(args: readonly string[], jobId: number | undefined): string | null {
  if (!args.includes("--whole-history")) return args.includes("--again") ? "--again goes with --whole-history" : null;
  if (jobId !== undefined) return "--whole-history is run by hand, never by a scheduled run";
  const other = ["--stored", "--certificates"].find((a) => args.includes(a));
  return other === undefined ? null : `--whole-history does not go with ${other}`;
}

/** The newest whole history on disk with the account of its read, or null when there is none. */
export function keptWholeHistory(dir: string): AccountSend | null {
  const { pairs, halves } = keptReads(dir, "whole");
  for (const name of halves) log(`AFP UNO: ${name} is left out: the other certificate of its read is not kept`);
  const readings = [...storedReadings(ACCOUNT_READING)];
  for (const { at, contributions, movements } of pairs.reverse()) {
    const reading = readings.find((r) => r.at.getTime() === at.getTime());
    const home = reading && homeOf(reading);
    if (home) return { at, home, certificates: { contributions, movements, whole: true } };
    log(`AFP UNO: the whole history read ${at.toISOString()} is left out: the account of its read is not kept`);
  }
  return null;
}

/** Asks for a certificate and gives its PDF, or throws the site's own words. */
export type AskCertificate = (endpoint: "cotizaciones" | "movimientos-pdf", body: Record<string, string>) => Promise<Buffer>;

/** Asks for both certificates in full and keeps each as it comes. One the site refuses does not stop the other; then it throws, naming each. */
export async function storeWholeHistory(dir: string, at: Date, home: Home, ask: AskCertificate): Promise<void> {
  const fund = home.funds[0]?.tipo;
  // The site prints every fund whatever it is asked for, but its request names one.
  if (fund === undefined) throw new Error("AFP UNO: the site states no fund in the account, and its movements certificate is asked for by fund");
  const { to } = recentPeriods(at);
  const wanted = [
    { name: "cotizaciones", endpoint: "cotizaciones", body: { numPeriodos: "T" }, span: "every período" },
    { name: "movimientos", endpoint: "movimientos-pdf", body: { TipoFondo: fund, strPerDesde: FIRST_PERIOD, strPerHasta: to }, span: `${yyyymmToPeriod(FIRST_PERIOD)} to ${yyyymmToPeriod(to)}` },
  ] as const;
  const nth = freeCertificateNth(dir, "whole", at);
  const refused: string[] = [];
  for (const { name, endpoint, body, span } of wanted) {
    let pdf: Buffer;
    try {
      pdf = await ask(endpoint, body);
    } catch (err) {
      refused.push(`${name}, ${span}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    const file = path.join(dir, certificateFile("whole", at, name, nth));
    createAnswerFile(file, pdf);
    console.log(`  kept ${path.basename(file)} (${Math.ceil(pdf.length / 1024)} KB)`);
  }
  if (refused.length > 0) throw new Error(`AFP UNO: the site did not serve ${refused.join("; ")}`);
}

/**
 * The períodos one of the site's own lists names and a certificate lacks. No answer read so far lists them all: what
 * it served is held to the other certificate and to the home page's recent movements.
 */
export function unservedPeriods(home: Home, contributionsText: string, movementsText: string): string[] {
  const contributions = parseContributionsCertificate(contributionsText).rows;
  const movements = parseMovementsCertificate(movementsText).rows;
  const missing = (certificate: string, has: readonly { period: string }[], listed: readonly { period: string }[], where: string) => {
    const there = new Set(has.map((r) => r.period));
    return [...new Set(listed.map((r) => r.period))].filter((p) => !there.has(p)).sort().map((p) => `${p}: on ${where}, not on the ${certificate} certificate`);
  };
  return [
    ...missing("movements", movements, contributions, "the contributions certificate"),
    ...missing("movements", movements, home.movements.map((m) => ({ period: yyyymmToPeriod(m.periodoCotizacion) })), "the home page"),
    ...missing("contributions", contributions, movements.filter((m) => m.code === CONTRIBUTION_CODE && m.cuotas > 0), "the movements certificate"),
  ];
}

/** Says what the kept certificates cover, sends them (a dry run without `apply`) and returns the exit status. */
export async function sendWholeHistory(kept: AccountSend, opts: Pick<Parameters<typeof sendStoredRead>[1], "apply" | "client" | "textOf">): Promise<number> {
  const { certificates, home } = kept;
  if (!certificates) throw new Error("AFP UNO: a whole history without its certificates");
  const text = (file: string) => (opts.textOf ?? pdfLayoutText)(fs.readFileSync(file));
  const [contributions, movements] = [text(certificates.contributions), text(certificates.movements)];
  const unserved = unservedPeriods(home, contributions, movements);
  for (const [name, c] of [["contributions", parseContributionsCertificate(contributions)], ["movements", parseMovementsCertificate(movements)]] as const) {
    const periods = [...new Set(c.rows.map((r) => r.period))].sort();
    console.log(`  the ${name} certificate says it covers ${c.from_period} to ${c.to_period}: ${c.rows.length} row(s) of ${periods.length} período(s)${periods.length > 0 ? `, ${periods[0]} to ${periods.at(-1)}` : ""}`);
  }
  const problems = await sendStoredRead(kept, opts);
  for (const p of unserved) console.log(`  PROBLEM: período ${p}`);
  if (unserved.length > 0) {
    console.log("  A período can rightly be on one list alone (one credited too lately for the certificate, or paid at an earlier manager): look at each. The files are kept as they came, and --apply sends them all the same; --again asks the site for both once more and keeps those too.");
  }
  if (!opts.apply) console.log("\nReport only — nothing written on the server. The files are kept: the same command with --apply sends them without signing in.");
  return problems.length > 0 || unserved.length > 0 ? 1 : 0;
}
