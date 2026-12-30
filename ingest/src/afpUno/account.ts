/**
 * AFP UNO's stated account as its home page's two answers give it, and the envelopes it is sent in: alone,
 * and with the certificates. The answers are kept as received (`rawReadings.ts`), and everything here is
 * read from that file, in a live read and in one from the file alone.
 */
import fs from "node:fs";
import path from "node:path";
import {
  parseChileanNumber,
  pensionAccountBalanceKind,
  pensionAccountCertificatesKind,
  type PensionAccountBalanceApplyDetails,
  type PensionAccountBalancePayload,
} from "nw-tracker-contracts";
import { chileDayOf } from "nw-tracker-contracts/formats/dates";
import { firstFreeNth, nthInName } from "../paths.js";
import type { RawReading, ReadingKind } from "../rawReadings.js";
import type { RecognisedPair } from "../pensionCertificates/certificatePairs.js";
import { movementsByFund, parseContributionsCertificate, parseMovementsCertificate } from "../pensionCertificates/certificates.js";

/** Kept whole: a night's file is a few kilobytes, and a certificate is read with the account of its day. */
export const ACCOUNT_READING: ReadingKind = { source: "afp-uno", kind: "account", keep: "all" };

export const MOVEMENTS_ANSWER = "movimientos-portal";
export const BALANCE_ANSWER = "consulta";
/** Months of a certificate for a fund that has a ledger. */
export const CERTIFICATE_PERIODS = 12;

type PortalMovement = {
  periodoCotizacion: string;
  codigoMovimiento: string;
  descripcionMovimiento: string;
  fechaAcreditacion: string;
  valorMilesMovimiento: string;
  valorCuotasMovimiento: string;
};

type ConsultaFund = { saldo: number; saldoCuota: number; tipo: string; valorCuota: number };

export type Home = {
  movements: PortalMovement[];
  /** The mandatory account's funds; empty once it holds none. */
  funds: ConsultaFund[];
  /** Codes of the other accounts the site states money in. */
  otherAccounts: string[];
};

/** The recent movements of the mandatory account. */
export function movementsOf(body: unknown): PortalMovement[] {
  const json = body as { codigo?: string; mensaje?: string; movimientoPortalList?: PortalMovement[] };
  if (json.codigo !== "0") throw new Error(`movimientos-portal: ${json.mensaje ?? "no codigo 0"}`);
  return json.movimientoPortalList ?? [];
}

/** The mandatory account's funds and the other accounts with money; `funds` null in an answer that states no mandatory account. */
export function balancesOf(body: unknown): { funds: ConsultaFund[] | null; otherAccounts: string[] } {
  const json = body as { respuestaTraerDetalleSaldos?: { cuentaDetalleSaldo?: { cuenta: string; fondo: ConsultaFund[] }[] } } | null;
  const accounts = json?.respuestaTraerDetalleSaldos?.cuentaDetalleSaldo ?? [];
  const otherAccounts = accounts.filter((a) => a.cuenta !== "CCO" && a.fondo.some((f) => f.saldoCuota > 0)).map((a) => a.cuenta);
  const [cco, another] = accounts.filter((a) => a.cuenta === "CCO");
  // One answer states every account; another may state none.
  if (!cco) return { funds: null, otherAccounts };
  if (another) throw new Error("consulta: more than one CCO account, expected one");
  return { funds: cco.fondo, otherAccounts };
}

/**
 * Whether an answer of the portal's «consulta…» calls is the stated balance's: the only one of them that is kept.
 * One under the exact address is kept whatever its shape, so a changed one can be looked at.
 */
export function isBalanceAnswer(url: string, body: unknown): boolean {
  if (new URL(url).pathname.endsWith("/productos-voluntarios/consulta")) return true;
  return body !== null && typeof body === "object" && "respuestaTraerDetalleSaldos" in body;
}

/** What `read` gives for each answer it can read, in order. One it cannot was reported when it arrived. */
function readable<T>(bodies: readonly unknown[], read: (body: unknown) => T): T[] {
  return bodies.flatMap((body) => {
    try {
      return [read(body)];
    } catch {
      return [];
    }
  });
}

/** The home page's answers so far; null for what no answer has stated yet. */
export function homeSoFar(reading: RawReading): { [K in "movements" | "funds"]: Home[K] | null } & Pick<Home, "otherAccounts"> {
  const balances = readable(reading.all(BALANCE_ANSWER), balancesOf);
  return {
    movements: readable(reading.all(MOVEMENTS_ANSWER), movementsOf).at(-1) ?? null,
    funds: balances.flatMap((b) => (b.funds ? [b.funds] : [])).at(-1) ?? null,
    otherAccounts: [...new Set(balances.flatMap((b) => b.otherAccounts))].sort(),
  };
}

/** The whole home page, or null when an answer is missing (the page did not load all of it). */
export function homeOf(reading: RawReading): Home | null {
  const { movements, funds, otherAccounts } = homeSoFar(reading);
  return movements && funds ? { movements, funds, otherAccounts } : null;
}

export function yyyymmToPeriod(raw: string): string {
  if (!/^\d{6}$/.test(raw)) throw new Error(`AFP UNO: período "${raw}" is not YYYYMM`);
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

function yyyymmddToIso(raw: string): string {
  if (!/^\d{8}$/.test(raw)) throw new Error(`AFP UNO: date "${raw}" is not YYYYMMDD`);
  return `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6)}`;
}

function monthsBack(ym: string, months: number): string {
  const [y, m] = [Number(ym.slice(0, 4)), Number(ym.slice(4))];
  const idx = y * 12 + (m - 1) - months;
  return `${Math.floor(idx / 12)}${String((idx % 12) + 1).padStart(2, "0")}`;
}

/** The períodos (`YYYYMM`) a certificate read at `at` covers for a fund that has a ledger. */
export function recentPeriods(at: Date): { from: string; to: string } {
  const to = chileDayOf(at).slice(0, 7).replace("-", "");
  return { from: monthsBack(to, CERTIFICATE_PERIODS), to };
}

const MANAGER = "uno";

/** What both kinds state of the account. */
function statedAccount(home: Home, at: Date): PensionAccountBalancePayload {
  return {
    manager: MANAGER,
    product: "mandatory",
    read_at: at.toISOString(),
    holdings: home.funds.map((f) => ({ fund: f.tipo, cuotas: f.saldoCuota, valor_cuota: f.valorCuota, pesos: f.saldo })),
    recent_movements: home.movements.map((m) => ({
      credited_on: yyyymmddToIso(m.fechaAcreditacion),
      period: yyyymmToPeriod(m.periodoCotizacion),
      code: m.codigoMovimiento,
      description: m.descripcionMovimiento,
      pesos: parseChileanNumber(m.valorMilesMovimiento),
      cuotas: parseChileanNumber(m.valorCuotasMovimiento),
    })),
  };
}

/** The instant as the files and refs of a read name it. */
export const stampOf = (at: Date): string => at.toISOString().replace(/[:.]/g, "-");
const source = (ref: string, at: Date) => ({ channel: "web_session" as const, ref, fetched_at: at.toISOString() });

export const balanceEnvelope = (home: Home, at: Date) => ({
  payload: pensionAccountBalanceKind.payload.parse(statedAccount(home, at)),
  source: source(`afp-uno-balance-${stampOf(at)}`, at),
});

export type CertificateTexts = { contributions: string; movements: string };

/**
 * `funds`: what the server answered of each fund to the balance of the same read. A whole history (`whole`) goes
 * uncut, also for a fund that has a ledger: what was asked for says so, not what the ledger holds that day.
 */
export function certificatesEnvelope(home: Home, at: Date, texts: CertificateTexts, funds: PensionAccountBalanceApplyDetails["funds"], whole = false) {
  const { manager, member: _member, ...contributions } = parseContributionsCertificate(texts.contributions);
  const certificate = parseMovementsCertificate(texts.movements);
  for (const issuer of [manager, certificate.manager]) if (issuer !== MANAGER) throw new Error(`AFP UNO: a certificate of AFP ${issuer.toUpperCase()}`);
  const named = whole ? funds.map((f) => ({ fund: f.fund, history: "full" as const })) : funds;
  const movements = movementsByFund(certificate, named, yyyymmToPeriod(recentPeriods(at).from));
  return {
    payload: pensionAccountCertificatesKind.payload.parse({ ...statedAccount(home, at), contributions, movements }),
    source: source(`afp-uno-${stampOf(at)}`, at),
  };
}

const DAY_NAME = /^(\d{4}-\d{2}-\d{2})-(?:cotizaciones|movimientos)\.pdf$/;

/** The PDFs of the folder whose name says nothing of their read: put there by a person, or handed in through the app. */
export function otherFiles(dir: string): string[] {
  const names = fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
  return names.filter((n) => /\.pdf$/i.test(n) && !DAY_NAME.test(n) && certificateRead(n) === null).map((n) => path.join(dir, n));
}

export type KeptCertificates = { issuedOn: string; contributions: string; movements: string };

/** The certificates kept by their day until 2026-12-29 (`<issued>-cotizaciones.pdf` / `-movimientos.pdf`), oldest first; one without the other throws. */
export function keptCertificates(dir: string): KeptCertificates[] {
  const names = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  const days = names.flatMap((n) => DAY_NAME.exec(n)?.[1] ?? []);
  return [...new Set(days)].sort().map((issuedOn) => {
    const file = (name: string) => {
      if (!names.includes(`${issuedOn}-${name}.pdf`)) throw new Error(`AFP UNO: the certificates of ${issuedOn} lack ${issuedOn}-${name}.pdf`);
      return path.join(dir, `${issuedOn}-${name}.pdf`);
    };
    return { issuedOn, contributions: file("cotizaciones"), movements: file("movimientos") };
  });
}

/** What a pair of certificates was asked for: the whole life of the account (`--whole-history`), or what a nightly needed. */
export type CertificateScope = "whole" | "read";
export type KeptRead = { at: Date; contributions: string; movements: string };

const READ_NAME = /^(whole|read)-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z(?:_(\d{3}))?-(?:cotizaciones|movimientos)\.pdf$/;

/**
 * A certificate is named by the instant of its read, as its account's file is: two reads of one day never share a
 * name or an account. `nth` tells apart two pairs of one millisecond ({@link freeCertificateNth}). (Those kept before 2026-12-29 are named by the day alone: `keptCertificates`.)
 */
export const certificateFile = (scope: CertificateScope, at: Date, name: "cotizaciones" | "movimientos", nth = 1): string =>
  `${scope}-${stampOf(at)}${nthInName(nth)}-${name}.pdf`;

/** The `nth` of a pair about to be kept in `dir`: one for both certificates, so they stay a pair. */
export const freeCertificateNth = (dir: string, scope: CertificateScope, at: Date): number =>
  firstFreeNth((n) => (["cotizaciones", "movimientos"] as const).some((name) => fs.existsSync(path.join(dir, certificateFile(scope, at, name, n)))));

/** What a certificate's name says of its read; null for any other file. */
export function certificateRead(name: string): { scope: CertificateScope; at: Date; nth: number } | null {
  const m = READ_NAME.exec(name);
  return m && { scope: m[1] as CertificateScope, at: new Date(`${m[2]}T${m[3]}:${m[4]}:${m[5]}.${m[6]}Z`), nth: Number(m[7] ?? "1") };
}

/** The pairs of one scope kept in `dir`, oldest first; `halves`: the files whose other certificate the site did not serve. */
export function keptReads(dir: string, scope: CertificateScope): { pairs: KeptRead[]; halves: string[] } {
  const names = (fs.existsSync(dir) ? fs.readdirSync(dir) : []).filter((n) => certificateRead(n)?.scope === scope).sort();
  const has = new Set(names);
  const pairs: KeptRead[] = [];
  const halves: string[] = [];
  for (const name of names) {
    const { at, nth } = certificateRead(name)!;
    const [contributions, movements] = [certificateFile(scope, at, "cotizaciones", nth), certificateFile(scope, at, "movimientos", nth)];
    if (!has.has(contributions) || !has.has(movements)) halves.push(name);
    else if (name === contributions) pairs.push({ at, contributions: path.join(dir, contributions), movements: path.join(dir, movements) });
  }
  return { pairs, halves };
}

/**
 * One thing to send: an account and, when its read had them, its certificates; or certificates whose read kept no
 * account (`home` null).
 */
export type StoredSend = { at: Date; home: Home | null; certificates: { contributions: string; movements: string; whole: boolean } | null };
export type AccountSend = StoredSend & { home: Home };

/** The kept certificates with no account of their read: named by their day alone, or by a read whose account is not there. */
export function pairsWithoutAccount(readings: readonly RawReading[], kept: { ofDays: readonly KeptCertificates[]; reads: readonly KeptRead[]; whole: readonly KeptRead[] }): { contributions: string; movements: string }[] {
  const accounts = readings.filter((r) => homeOf(r) !== null).map((r) => r.at);
  const withRead = new Set(accounts.map((at) => at.getTime()));
  const days = new Set(accounts.map(chileDayOf));
  return [...kept.ofDays.filter((c) => !days.has(c.issuedOn)), ...[...kept.whole, ...kept.reads].filter((c) => !withRead.has(c.at.getTime()))];
}

/**
 * What the files left to send, oldest first: the newest whole history, each later pair with the account of its
 * own read (a pair named by its day, with one read that day), and last the newest account. What was read before
 * the whole history is on it, and is not sent: a ledger opened by a year's certificates refuses the arrival from
 * an earlier manager that the whole history lists. A pair with no account (`unread`) goes alone once a whole life
 * came before it: its rows join the ones on file, and the next account checks the sum. With no whole life nothing
 * says what the account held before it, and it is left out.
 */
export function storedSends(
  readings: readonly RawReading[],
  kept: { ofDays?: readonly KeptCertificates[]; reads?: readonly KeptRead[]; whole?: readonly KeptRead[]; unread?: readonly RecognisedPair[] }
): { sends: StoredSend[]; unread: string[] } {
  const { ofDays = [], reads = [], whole = [], unread = [] } = kept;
  const accounts = readings
    .flatMap((r) => {
      const home = homeOf(r);
      return home ? [{ at: r.at, home }] : [];
    })
    .sort((a, b) => a.at.getTime() - b.at.getTime());
  const readAt = (at: Date) => accounts.find((r) => r.at.getTime() === at.getTime());
  const files = (c: { contributions: string; movements: string }, isWhole: boolean) => ({ contributions: c.contributions, movements: c.movements, whole: isWhole });
  const wholeRead = [...whole].reverse().flatMap((h) => {
    const account = readAt(h.at);
    return account ? [{ ...account, certificates: files(h, true) }] : [];
  })[0];
  // One the site stated the balance of is checked to the peso; one with no account only by its own proof.
  const byText = [...unread].sort((a, b) => b.at.getTime() - a.at.getTime());
  const ofText = wholeRead ? undefined : byText.find((p) => p.wholeLife);
  const first: StoredSend | undefined = wholeRead ?? (ofText && { at: ofText.at, home: null, certificates: files(ofText, true) });

  const later: StoredSend[] = [];
  const pairedReads = new Set(reads.map((r) => r.at.getTime()));
  for (const c of ofDays) {
    // Not one that another pair was read with: two pairs would be sent as one read.
    const account = accounts.filter((r) => chileDayOf(r.at) === c.issuedOn && !pairedReads.has(r.at.getTime())).at(-1);
    if (account) later.push({ ...account, certificates: files(c, false) });
  }
  for (const c of reads) {
    const account = readAt(c.at);
    if (account) later.push({ ...account, certificates: files(c, false) });
  }
  const leftOut: string[] = [];
  for (const c of unread) {
    if (first) later.push({ at: c.at, home: null, certificates: files(c, false) });
    else leftOut.push(chileDayOf(c.at));
  }
  // A document states its day alone: of the whole history's own day, it says nothing more.
  const isLater = (s: StoredSend) => first === undefined || (s.home ? s.at > first.at : chileDayOf(s.at) > chileDayOf(first.at));
  const sends = [...(first ? [first] : []), ...later.filter(isLater).sort((a, b) => a.at.getTime() - b.at.getTime())];
  const [newest, last] = [accounts.at(-1), sends.at(-1)];
  if (newest && last?.at !== newest.at && !(last && last.home === null && last.at > newest.at)) sends.push({ ...newest, certificates: null });
  return { sends, unread: leftOut };
}
