/**
 * An AFP's two certificates known by what they print, whatever their files are called, and the read they make when
 * the site stated no balance beside them: handed in by a person (`upload.ts`) or kept with no reading of their day
 * (`fetch:afp-uno -- --stored`).
 */
import path from "node:path";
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
  const pair = { contributions: parseContributionsCertificate(c), movements: parseMovementsCertificate(m) };
  if (pair.contributions.manager !== pair.movements.manager) throw new Error("the two certificates are of different AFPs");
  if (pair.contributions.member === null || pair.contributions.member !== pair.movements.member) throw new Error("the two certificates do not name the same member");
  if (pair.movements.rows.length === 0) throw new Error("the movements certificate lists no movement");
  const known = knownMovementCodes(codes);
  const other = pair.movements.rows.find((r) => !known.has(r.code));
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
        return cuotas > 0 ? [{ fund, cuotas, valor_cuota: last.valor_cuota, pesos: Math.round(cuotas * last.valor_cuota) }] : [];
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

/**
 * The pairs among files of any name, by AFP, member and day of issue. `leftOut`: each file that makes none, with why.
 */
export function recognisePairs(files: readonly string[], textOf: (file: string) => string): { pairs: RecognisedPair[]; leftOut: string[] } {
  const groups = new Map<string, { file: string; text: string }[]>();
  const leftOut: string[] = [];
  const name = (file: string) => path.basename(file);
  for (const file of files) {
    try {
      const text = textOf(file);
      const kind = certificateKind(text);
      if (kind === null) throw new Error("not one of an AFP's two certificates");
      const { manager, member, issued_on } = kind === "contributions" ? parseContributionsCertificate(text) : parseMovementsCertificate(text);
      const key = `${manager} ${member} ${issued_on}`;
      groups.set(key, [...(groups.get(key) ?? []), { file, text }]);
    } catch (err) {
      leftOut.push(`${name(file)}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const pairs: RecognisedPair[] = [];
  for (const group of groups.values()) {
    const of = (kind: string) => group.filter((g) => certificateKind(g.text) === kind);
    const [contributions, movements] = [of("contributions"), of("movements")];
    try {
      if (contributions.length !== 1 || movements.length !== 1) throw new Error(`${contributions.length} contributions and ${movements.length} movements certificates of that day, expected one of each`);
      const pair = certificatePair([contributions[0]!.text, movements[0]!.text]);
      pairs.push({ at: issuedAt(pair.movements.issued_on), contributions: contributions[0]!.file, movements: movements[0]!.file, wholeLife: coversWholeLife(pair) });
    } catch (err) {
      leftOut.push(`${group.map((g) => name(g.file)).join(", ")}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { pairs, leftOut };
}
