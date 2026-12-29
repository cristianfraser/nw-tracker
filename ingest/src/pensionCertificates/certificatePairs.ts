/**
 * An AFP's two certificates known by what they print, whatever their files are called, and the read they make when
 * the site stated no balance beside them: handed in by a person (`upload.ts`) or kept with no reading of their day
 * (`fetch:afp-uno -- --stored`).
 */
import path from "node:path";
import { normalizeRut } from "nw-tracker-contracts/formats/identifiers";
import { knownMovementCodes, pensionAccountCertificatesKind, type PensionAccountCertificatesPayload } from "nw-tracker-contracts";
import {
  certificateIssuer,
  certificateKind,
  movementsByFund,
  parseContributionsCertificate,
  parseMovementsCertificate,
  type ContributionsCertificate,
  type MovementsCertificate,
} from "./certificates.js";

export type CertificatePair = { contributions: ContributionsCertificate; movements: MovementsCertificate };

/** Noon of the day it was issued, in Chile: a certificate prints no hour. */
export const issuedAt = (issuedOn: string): Date => new Date(`${issuedOn}T16:00:00.000Z`);

/** Throws when a page of «Página n de N» is not there: the rows of a lost page would be missing from a total nothing else states. */
function requireEveryPage(text: string, name: string): void {
  const pages = [...text.matchAll(/P[áa]gina\s+(\d+)\s+de\s+(\d+)/g)].map((m) => ({ n: Number(m[1]), of: Number(m[2]) }));
  const last = Math.max(0, ...pages.map((p) => p.of));
  for (let n = 1; n <= last; n++) if (!pages.some((p) => p.n === n)) throw new Error(`the ${name} certificate is not whole: page ${n} of ${last} is missing`);
}

/** Why a pair is not of the person this install is of (`setup.json`), or null; nothing to say when either names none. */
export function anotherPersons({ movements }: CertificatePair, owner: string | undefined): string | null {
  return owner === undefined || movements.member === null || normalizeRut(movements.member) === normalizeRut(owner)
    ? null
    : "they are of another person: the RUT they print is not the one of this install (npm run setup)";
}

/** Two texts as one pair, in either order. Throws in words when they are not one of each, of one AFP and one member. */
export function certificatePair(texts: readonly string[]): CertificatePair {
  const kinds = texts.map(certificateKind);
  // First of all what no other file would mend: an AFP that cannot be booked yet.
  const codes = texts.filter((_, i) => kinds[i] !== null).map((t) => {
    const issuer = certificateIssuer(t);
    if (issuer.movement_codes === null) {
      throw new Error(`${issuer.name}: only its contributions certificate can be read so far. Its movements certificate, which the account is built from, is not supported yet: no sample of it has been seen, so its movement codes are not known`);
    }
    return issuer.movement_codes;
  })[0];
  if (kinds.includes(null) || codes === undefined) throw new Error("a file is neither the contributions certificate («CERTIFICADO COTIZACIONES») nor the movements certificate («CERTIFICADO DE MOVIMIENTOS CUENTA OBLIGATORIA»)");
  const [c, m] = [texts[kinds.indexOf("contributions")], texts[kinds.indexOf("movements")]];
  if (c === undefined || m === undefined) throw new Error(`both files are the ${kinds[0]} certificate: the other one is needed too`);
  requireEveryPage(c, "contributions");
  requireEveryPage(m, "movements");
  const pair = { contributions: parseContributionsCertificate(c), movements: parseMovementsCertificate(m) };
  if (pair.contributions.manager !== pair.movements.manager) throw new Error("the two certificates are of different AFPs");
  if (pair.contributions.member === null || pair.contributions.member !== pair.movements.member) throw new Error("the two certificates do not name the same member");
  if (pair.movements.rows.length === 0) throw new Error("the movements certificate lists no movement");
  const known = knownMovementCodes(codes);
  const other = pair.movements.rows.find((r) => !known.has(r.code));
  if (coversWholeLife(pair) && pair.movements.to_period < pair.movements.issued_on.slice(0, 7)) {
    throw new Error(`the movements end in ${pair.movements.to_period} and the certificate was issued in ${pair.movements.issued_on.slice(0, 7)}: what came between would be missing. Ask for it through the present month`);
  }
  if (other) throw new Error(`the movements certificate has a movement whose code is not known: «${other.code} ${other.description}» of ${other.period}`);
  return pair;
}

/** Whether it starts before the member's first month in the system. */
export const coversWholeLife = ({ movements: m }: CertificatePair): boolean => m.joined_system_on !== undefined && m.from_period <= m.joined_system_on.slice(0, 7);

/**
 * The read a pair makes with no stated balance. One of the whole life states the sum of its own rows; for any
 * other only the server's ledger can say what was held (`balance_source` in the contract).
 */
export function certificateOnlyRead(pair: CertificatePair) {
  const { manager, member: _member, ...contributions } = pair.contributions;
  const { rows, issued_on, folio } = pair.movements;
  const at = issuedAt(issued_on).toISOString();
  const holdings = !coversWholeLife(pair)
    ? []
    : [...new Set(rows.map((r) => r.fund))].flatMap((fund) => {
        const own = rows.filter((r) => r.fund === fund);
        const cuotas = own.reduce((t, r) => t + Math.round(r.cuotas * 100) * (r.direction === "credit" ? 1 : -1), 0) / 100;
        const last = own.reduce((a, b) => (b.period > a.period ? b : a));
        // None is said too: a fund left out would read as one the certificates say nothing of.
        return cuotas >= 0 ? [{ fund, cuotas, valor_cuota: last.valor_cuota, pesos: Math.round(cuotas * last.valor_cuota) }] : [];
      });
  const payload: PensionAccountCertificatesPayload = pensionAccountCertificatesKind.payload.parse({
    manager,
    product: "mandatory",
    read_at: at,
    holdings,
    recent_movements: [],
    balance_source: "certificate",
    contributions,
    movements: movementsByFund(pair.movements, [], pair.movements.from_period),
  });
  return { payload, source: { channel: "file" as const, ref: `afp-certificates-${manager}-${contributions.folio}-${folio}`, fetched_at: at } };
}

export type RecognisedPair = { at: Date; contributions: string; movements: string; wholeLife: boolean };

type ReadFile = { file: string; text: string; certificate: ContributionsCertificate | MovementsCertificate };

/** The one of a day's certificates of one kind that states all the others do; downloaded twice, the first. */
function widestOf(files: readonly ReadFile[], kind: string): ReadFile {
  if (files.length === 0) throw new Error(`the ${kind} certificate of that day is missing`);
  const statesAll = ({ certificate: a }: ReadFile, { certificate: b }: ReadFile) => {
    const rows = new Set(a.rows.map((r) => JSON.stringify(r)));
    return a.from_period <= b.from_period && a.to_period >= b.to_period && a.rows.length >= b.rows.length && b.rows.every((r) => rows.has(JSON.stringify(r)));
  };
  const widest = files.find((f) => files.every((other) => statesAll(f, other)));
  if (!widest) throw new Error(`${files.length} ${kind} certificates of that day, none of which states all the others do`);
  return widest;
}

/**
 * The pairs among files of any name, by AFP, member and day of issue. `leftOut`: each file that makes none, with why.
 * `owner`: the RUT of the person the install is of, when it is known; another's make none.
 */
export function recognisePairs(files: readonly string[], textOf: (file: string) => string, owner?: string): { pairs: RecognisedPair[]; leftOut: string[] } {
  const groups = new Map<string, ReadFile[]>();
  const leftOut: string[] = [];
  const name = (file: string) => path.basename(file);
  for (const file of files) {
    try {
      const text = textOf(file);
      const kind = certificateKind(text);
      if (kind === null) throw new Error("not one of an AFP's two certificates");
      const certificate = kind === "contributions" ? parseContributionsCertificate(text) : parseMovementsCertificate(text);
      const key = `${certificate.manager} ${certificate.member} ${certificate.issued_on}`;
      groups.set(key, [...(groups.get(key) ?? []), { file, text, certificate }]);
    } catch (err) {
      leftOut.push(`${name(file)}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const pairs: RecognisedPair[] = [];
  for (const group of groups.values()) {
    const of = (kind: string) => group.filter((g) => certificateKind(g.text) === kind);
    try {
      const [contributions, movements] = [widestOf(of("contributions"), "contributions"), widestOf(of("movements"), "movements")];
      const pair = certificatePair([contributions.text, movements.text]);
      const another = anotherPersons(pair, owner);
      if (another !== null) throw new Error(another);
      pairs.push({ at: issuedAt(pair.movements.issued_on), contributions: contributions.file, movements: movements.file, wholeLife: coversWholeLife(pair) });
      for (const [kind, used] of [["contributions", contributions], ["movements", movements]] as const) {
        for (const g of of(kind)) if (g !== used) leftOut.push(`${name(g.file)}: ${name(used.file)} states all it does`);
      }
    } catch (err) {
      leftOut.push(`${group.map((g) => name(g.file)).join(", ")}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { pairs, leftOut };
}
