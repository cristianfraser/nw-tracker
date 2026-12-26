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
import type { RawReading, ReadingKind } from "../rawReadings.js";
import { movementsByFund, parseContributionsCertificate, parseMovementsCertificate } from "./certificates.js";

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

/** What both kinds state of the account. */
function statedAccount(home: Home, at: Date): PensionAccountBalancePayload {
  return {
    manager: "uno",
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
  const contributions = parseContributionsCertificate(texts.contributions);
  const named = whole ? funds.map((f) => ({ fund: f.fund, history: "full" as const })) : funds;
  const movements = movementsByFund(parseMovementsCertificate(texts.movements), named, yyyymmToPeriod(recentPeriods(at).from));
  return {
    payload: pensionAccountCertificatesKind.payload.parse({ ...statedAccount(home, at), contributions, movements }),
    source: source(`afp-uno-${stampOf(at)}`, at),
  };
}

export type KeptCertificates = { issuedOn: string; contributions: string; movements: string };

/** The certificates kept in `dir` (`<issued>-cotizaciones.pdf` / `-movimientos.pdf`), oldest first; one without the other throws. */
export function keptCertificates(dir: string): KeptCertificates[] {
  const names = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  const days = names.flatMap((n) => /^(\d{4}-\d{2}-\d{2})-(?:cotizaciones|movimientos)\.pdf$/.exec(n)?.[1] ?? []);
  return [...new Set(days)].sort().map((issuedOn) => {
    const file = (name: string) => {
      if (!names.includes(`${issuedOn}-${name}.pdf`)) throw new Error(`AFP UNO: the certificates of ${issuedOn} lack ${issuedOn}-${name}.pdf`);
      return path.join(dir, `${issuedOn}-${name}.pdf`);
    };
    return { issuedOn, contributions: file("cotizaciones"), movements: file("movimientos") };
  });
}

export type KeptWholeHistory = { at: Date; contributions: string; movements: string };

const WHOLE_NAME = /^whole-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z-(cotizaciones|movimientos)\.pdf$/;

/**
 * A certificate of a whole history (`--whole-history`) is named by the instant of the read, as its account's file is:
 * two reads of one day never share a name or an account.
 */
export const wholeHistoryFile = (at: Date, name: "cotizaciones" | "movimientos"): string => `whole-${stampOf(at)}-${name}.pdf`;

/** When a whole history's certificate was read, as its name says; null for any other file. */
export function wholeHistoryInstant(name: string): Date | null {
  const m = WHOLE_NAME.exec(name);
  return m && new Date(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`);
}

/** The whole histories kept in `dir`, oldest first; `halves`: the files whose other certificate the site did not serve. */
export function keptWholeHistories(dir: string): { whole: KeptWholeHistory[]; halves: string[] } {
  const names = (fs.existsSync(dir) ? fs.readdirSync(dir) : []).filter((n) => wholeHistoryInstant(n) !== null).sort();
  const has = new Set(names);
  const whole: KeptWholeHistory[] = [];
  const halves: string[] = [];
  for (const name of names) {
    const at = wholeHistoryInstant(name)!;
    const [contributions, movements] = [wholeHistoryFile(at, "cotizaciones"), wholeHistoryFile(at, "movimientos")];
    if (!has.has(contributions) || !has.has(movements)) halves.push(name);
    else if (name === contributions) whole.push({ at, contributions: path.join(dir, contributions), movements: path.join(dir, movements) });
  }
  return { whole, halves };
}

/** One thing to send: an account and, when its read had them, its certificates. */
export type StoredSend = { at: Date; home: Home; certificates: { contributions: string; movements: string; whole: boolean } | null };

/**
 * What the files left to send, oldest first: the newest whole history with the account of its own read, each
 * later day's certificates with the account read that day, and last the newest account. What was read before
 * the whole history is on it, and is not sent: a ledger opened by a year's certificates refuses the arrival from
 * an earlier manager that the whole history lists. Certificates with no reading are `unread`: what the account held
 * then is not known, and it is part of what they are sent with.
 */
export function storedSends(readings: readonly RawReading[], certificates: readonly KeptCertificates[], histories: readonly KeptWholeHistory[] = []) {
  const accounts = readings
    .flatMap((r) => {
      const home = homeOf(r);
      return home ? [{ at: r.at, home }] : [];
    })
    .sort((a, b) => a.at.getTime() - b.at.getTime());
  const sends: StoredSend[] = [];
  const unread: string[] = [];
  let since: Date | null = null;
  for (const h of [...histories].reverse()) {
    const account = accounts.find((r) => r.at.getTime() === h.at.getTime());
    if (since !== null) break;
    if (!account) {
      unread.push(h.at.toISOString());
      continue;
    }
    sends.push({ ...account, certificates: { contributions: h.contributions, movements: h.movements, whole: true } });
    since = h.at;
  }
  for (const c of certificates) {
    const account = accounts.filter((r) => chileDayOf(r.at) === c.issuedOn).at(-1);
    if (since !== null && (account ? account.at <= since : c.issuedOn <= chileDayOf(since))) continue;
    if (account) sends.push({ ...account, certificates: { contributions: c.contributions, movements: c.movements, whole: false } });
    else unread.push(c.issuedOn);
  }
  const newest = accounts.at(-1);
  if (newest && sends.at(-1)?.at !== newest.at) sends.push({ ...newest, certificates: null });
  return { sends, unread };
}
