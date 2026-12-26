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

function yyyymmToPeriod(raw: string): string {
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

/** `funds`: what the server answered of each fund to the balance of the same read. */
export function certificatesEnvelope(home: Home, at: Date, texts: CertificateTexts, funds: PensionAccountBalanceApplyDetails["funds"]) {
  const contributions = parseContributionsCertificate(texts.contributions);
  const movements = movementsByFund(parseMovementsCertificate(texts.movements), funds, yyyymmToPeriod(recentPeriods(at).from));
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

/**
 * What the files left to send, oldest first: each day's certificates with the account read that day, and
 * last the newest account. Certificates of a day with no reading are `unread`: what the account held then is
 * not known, and it is part of what they are sent with.
 */
export function storedSends(readings: readonly RawReading[], certificates: readonly KeptCertificates[]) {
  const whole = readings
    .flatMap((r) => {
      const home = homeOf(r);
      return home ? [{ at: r.at, home }] : [];
    })
    .sort((a, b) => a.at.getTime() - b.at.getTime());
  const sends: { at: Date; home: Home; certificates: KeptCertificates | null }[] = [];
  const unread: string[] = [];
  for (const c of certificates) {
    const account = whole.filter((r) => chileDayOf(r.at) === c.issuedOn).at(-1);
    if (account) sends.push({ ...account, certificates: c });
    else unread.push(c.issuedOn);
  }
  const newest = whole.at(-1);
  if (newest && sends.at(-1)?.at !== newest.at) sends.push({ ...newest, certificates: null });
  return { sends, unread };
}
