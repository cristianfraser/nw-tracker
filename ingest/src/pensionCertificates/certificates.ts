import { spawnSync } from "node:child_process";
import type { PensionAccountCertificatesPayload, PensionContribution, PensionMovement } from "nw-tracker-contracts";
import { parseChileanNumber, parsePensionFundCode, PENSION_ISSUERS, type PensionIssuer } from "nw-tracker-contracts";

/**
 * An AFP's two certificates, read from `pdftotext -layout` text. Which AFP is what the document prints
 * (`PENSION_ISSUERS`); the layout is AFP UNO's, and AFP Modelo's contributions certificate prints the same one.
 *
 * - «Certificado cotizaciones»: one line per contribution — período, type, fecha caja, pesos,
 *   cuotas, valor cuota, payer RUT, fund.
 * - «Certificado de movimientos cuenta obligatoria»: every credit and debit by período, in cuotas.
 *   A row whose description is long wraps: its pesos print on the first line and the movement
 *   code, description and cuotas on the next, so a row is everything from its «MM-YYYY Abono|Cargo»
 *   line to the next one.
 *
 * The fund is the last column of both, whatever its code (`parsePensionFundCode`).
 *
 * Both fail on anything they cannot account for — an issuer or a column they do not know, a row with two RUTs, a line that looks like a
 * row and does not parse, a row count that does not match the lines that start one.
 */

const SPANISH_MONTHS: Readonly<Record<string, number>> = {
  enero: 1,
  febrero: 2,
  marzo: 3,
  abril: 4,
  mayo: 5,
  junio: 6,
  julio: 7,
  agosto: 8,
  septiembre: 9,
  setiembre: 9,
  octubre: 10,
  noviembre: 11,
  diciembre: 12,
};

/** Never the tail of a longer token: «Comision11.111.111-1» would give a RUT nobody printed. */
const RUT = /(?<![\w.,])\d{1,3}(?:\.\d{3})*-[\dkK]\b/g;
/** A printed amount: «1.023.383», «18,10», «56.401,25». */
const AMOUNT = String.raw`\d{1,3}(?:\.\d{3})*(?:,\d{2})?`;
const NUMBER_TOKEN = new RegExp(`^${AMOUNT}$`);
/** A word the layout glued to the next column's amount: «La0,17», «Comision7.053». */
const GLUED_AMOUNT = new RegExp(String.raw`^([^\d]*[A-Za-zÁÉÍÓÚáéíóúñÑ.])(${AMOUNT})$`);

/**
 * Whether a row's pesos are its cuotas at its valor cuota, within the rounding of the cuotas (two
 * decimals) and a quarter: a digit too many or too few at the front of a figure is at least a factor
 * of two away.
 */
function pesosFitCuotas(pesos: number, cuotas: number, valor: number): boolean {
  return Math.abs(pesos - cuotas * valor) <= 0.005 * valor + 0.25 * cuotas * valor;
}

/** The figure without its first digits, where what is left is a figure too: «157.053» → «57.053», «7.053». */
function shorterAmounts(raw: string): string[] {
  const out: string[] = [];
  for (let i = 1; i < raw.length; i++) {
    const rest = raw.slice(i);
    if (NUMBER_TOKEN.test(rest) && !/^0\d/.test(rest) && !/^0\./.test(rest)) out.push(rest);
  }
  return out;
}

export function pdfLayoutText(pdf: Buffer): string {
  const out = spawnSync("pdftotext", ["-layout", "-", "-"], { input: pdf, maxBuffer: 32 * 1024 * 1024 });
  if (out.error) throw new Error(`pdftotext could not run: ${out.error.message} (brew install poppler)`);
  if (out.status !== 0) throw new Error(`pdftotext failed: ${out.stderr.toString("utf8").trim()}`);
  return out.stdout.toString("utf8");
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function period(mm: string, yyyy: string): string {
  const m = Number(mm);
  if (!(m >= 1 && m <= 12)) throw new Error(`Bad período month "${mm}-${yyyy}"`);
  return `${yyyy}-${pad2(m)}`;
}

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function normalizeRut(raw: string): string {
  return raw.toUpperCase();
}

function clp(raw: string): number {
  const n = parseChileanNumber(raw);
  if (!Number.isInteger(n)) throw new Error(`Expected whole pesos, got "${raw}"`);
  return n;
}

function fundCode(raw: string, where: string): string {
  const fund = parsePensionFundCode(raw);
  if (fund === null) throw new Error(`${where}: «${raw}» is not a fund`);
  return fund;
}

/** «30 de septiembre de 2026» anywhere in the header. */
function issuedOn(text: string): string {
  const m = /(\d{1,2}) de ([A-Za-zñÑ]+) de (\d{4})/.exec(text);
  const month = m ? SPANISH_MONTHS[m[2]!.toLowerCase()] : undefined;
  if (!m || !month) throw new Error("Certificate issue date not found");
  return `${m[3]}-${pad2(month)}-${pad2(Number(m[1]))}`;
}

const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function folio(text: string, issuer: PensionIssuer): string {
  const m = new RegExp(String.raw`${literal(issuer.folio_label)}\s*:\s*([0-9A-F]+)`, "i").exec(text);
  if (!m) throw new Error(`Certificate folio («${issuer.folio_label}») not found`);
  return m[1]!;
}

/** Who issues it: «AFP UNO, certifica que …». */
export function certificateIssuer(text: string): PensionIssuer {
  const printed = /^\s*(\S.*?)\s*,\s*certifica que\b/im.exec(text)?.[1];
  if (printed === undefined) throw new Error("the certificate does not say which AFP issues it («…, certifica que»)");
  const issuer = PENSION_ISSUERS.find((i) => i.printed === collapse(printed));
  if (!issuer) throw new Error(`«${collapse(printed)}» issues the certificate, an AFP whose certificates are not read yet (${PENSION_ISSUERS.map((i) => i.name).join(", ")})`);
  return issuer;
}

/** The words of the table's heading, from the line it starts on to the first row: one not known is a column nobody reads. */
function refuseOtherColumns(text: string, heading: RegExp, row: RegExp, known: readonly string[]): void {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => heading.test(l));
  const end = lines.findIndex((l) => row.test(l));
  if (start < 0 || end < start) return;
  const words = lines.slice(start, end).join(" ").split(/\s+/).filter(Boolean);
  const other = words.find((w) => !known.includes(w));
  if (other !== undefined) throw new Error(`the certificate's table has a column that is not known: «${other}»`);
}

const TABLE_WORDS = ["Período", "Periodo", "Tipo", "de", "Movimiento", "Fecha", "Caja", "Monto", "Pesos", "Cuotas", "Valor", "Cuota", "Rut", "R.U.T.", "Pagador", "Empleador", "Fondo", "Cargo", "Abono", "Cotización"];

const nonNull = (rut: string | undefined): string | null => (rut === undefined ? null : normalizeRut(rut));

export type CertificateHeader = {
  /** The issuing fund manager (`PENSION_ISSUERS`). */
  manager: string;
  /** The RUT of the member it certifies, where it reads. Never sent. */
  member: string | null;
  folio: string;
  issued_on: string;
  from_period: string;
  to_period: string;
};

export type ContributionsCertificate = CertificateHeader & { rows: PensionContribution[] };
export type MovementsCertificate = CertificateHeader & { joined_system_on?: string; rows: PensionMovement[] };

const CONTRIBUTIONS_TITLE = /CERTIFICADO COTIZACIONES/;
const MOVEMENTS_TITLE = /CERTIFICADO DE MOVIMIENTOS CUENTA/;

/** Which of the two it is, by its title; null for any other document. */
export function certificateKind(text: string): "contributions" | "movements" | null {
  if (MOVEMENTS_TITLE.test(text)) return "movements";
  return CONTRIBUTIONS_TITLE.test(text) ? "contributions" : null;
}

const CONTRIBUTION_ROW =
  /^\s*(\d{2})-(\d{4})\s+(.+?)\s+(\d{2})\/(\d{2})\/(\d{4})\s+(\d{1,3}(?:\.\d{3})*)\s+(\d{1,3}(?:\.\d{3})*,\d{2})\s+(\d{1,3}(?:\.\d{3})*,\d{2})\s+(\d{1,3}(?:\.\d{3})*-[\dkK])\s+(\S+)\s*$/;

export function parseContributionsCertificate(text: string): ContributionsCertificate {
  if (!CONTRIBUTIONS_TITLE.test(text)) throw new Error("Not an AFP contributions certificate (no «CERTIFICADO COTIZACIONES»)");
  const issuer = certificateIssuer(text);
  refuseOtherColumns(text, /^\s*Fecha\s+Monto\b/, /^\s*\d{2}-\d{4}\s/, TABLE_WORDS);
  const flat = collapse(text);
  const range = /entre (\d{2})\/(\d{4}) y (\d{2})\/(\d{4})/.exec(flat);
  if (!range) throw new Error("Contributions certificate: período range not found");
  const rows: PensionContribution[] = [];
  let starts = 0;
  for (const line of text.split("\n")) {
    if (!/^\s*\d{2}-\d{4}\s/.test(line)) continue;
    starts += 1;
    const m = CONTRIBUTION_ROW.exec(line);
    if (!m) throw new Error(`Contributions certificate: unreadable row «${line.trim()}»`);
    rows.push({
      period: period(m[1]!, m[2]!),
      description: collapse(m[3]!),
      paid_on: `${m[6]}-${m[5]}-${m[4]}`,
      pesos: clp(m[7]!),
      cuotas: parseChileanNumber(m[8]!),
      valor_cuota: parseChileanNumber(m[9]!),
      payer_rut: normalizeRut(m[10]!),
      fund: fundCode(m[11]!, `Contributions certificate: row «${line.trim()}»`),
    });
  }
  if (rows.length !== starts) throw new Error(`Contributions certificate: ${starts} row lines, ${rows.length} rows read`);
  return {
    manager: issuer.manager,
    member: nonNull(/R\.?U\.?T\.?\s*:?\s*(\d{1,3}(?:\.\d{3})*-[\dkK])/.exec(flat)?.[1]),
    folio: folio(text, issuer),
    issued_on: issuedOn(text),
    from_period: period(range[1]!, range[2]!),
    to_period: period(range[3]!, range[4]!),
    rows,
  };
}

const MOVEMENT_START = /^\s*(\d{2})-(\d{4})\s+(Abono|Cargo)\b(.*)$/;

function isPageFurniture(line: string): boolean {
  return (
    /P[áa]gina \d+ de \d+/.test(line) ||
    /Tipo de Movimiento/.test(line) ||
    /^\s*Per[íi]odo\s+Cargo/.test(line) ||
    /^\s*Cotizaci[óo]n\s+Abono/.test(line)
  );
}

/** One row's text (its start line and continuation lines) → a movement. */
function movementFromBlob(per: string, direction: "Abono" | "Cargo", blob: string): PensionMovement {
  const ruts = blob.match(RUT) ?? [];
  if (ruts.length > 1) throw new Error(`Movements certificate: ${ruts.length} RUTs in row «${blob}»`);
  let rest = blob.replace(RUT, " ");
  // The valor cuota is the last figure of a row, so what follows it is the fund.
  const fundMatch = /(?<=,\d{2})\s+(\S+)\s*$/.exec(rest);
  if (!fundMatch) throw new Error(`Movements certificate: no fund in row «${blob}»`);
  const fund = fundCode(fundMatch[1]!, `Movements certificate: row «${blob}»`);
  rest = rest.slice(0, fundMatch.index);
  // Tokens: the code, its description words and the row's numbers (pesos, cuotas, valor cuota).
  // The layout wraps a long description around the pesos column («Reliquidacion … Rezago 302.749
  // Descoordinado»), and may print the pesos on the line above the code, so the words after the
  // code are the description wherever they fall. A description may hold digits («3º Retiro
  // 10%»), never a token that is only a number; nothing but numbers may precede the code.
  // A glued word and amount split back in two, the amount then held to the row's other figures below.
  const glued: string[] = [];
  const tokens = rest
    .split(/\s+/)
    .filter(Boolean)
    .flatMap((t) => {
      const m = GLUED_AMOUNT.exec(t);
      if (!m) return [t];
      glued.push(m[2]!);
      return [m[1]!, m[2]!];
    });
  const codeAt = tokens.findIndex((t) => /^1[12]\d{4}$/.test(t));
  if (codeAt < 0) throw new Error(`Movements certificate: no movement code in row «${blob}»`);
  const before = tokens.slice(0, codeAt);
  const after = tokens.slice(codeAt + 1);
  if (before.some((t) => !NUMBER_TOKEN.test(t))) throw new Error(`Movements certificate: text before the code in row «${blob}»`);
  const description = after.filter((t) => !NUMBER_TOKEN.test(t)).join(" ");
  if (!description) throw new Error(`Movements certificate: no description in row «${blob}»`);
  const numbers = [...before, ...after.filter((t) => NUMBER_TOKEN.test(t))];
  const decimals = numbers.filter((t) => t.includes(","));
  const integers = numbers.filter((t) => !t.includes(","));
  if (decimals.length !== 2) throw new Error(`Movements certificate: expected cuotas and valor cuota in row «${blob}»`);
  if (integers.length !== 1) throw new Error(`Movements certificate: expected one peso amount in row «${blob}»`);
  const [cuotas, valor] = decimals.map(parseChileanNumber) as [number, number];
  const pesos = clp(integers[0]!);
  // A description can end in digits of its own («Art.15», alone or with the amount behind it), so a
  // figure cut off a word counts only when it, and no shorter cut of it, agrees with the others.
  const fits = (figures: readonly string[]) => {
    const [p, c, v] = figures.map(parseChileanNumber) as [number, number, number];
    return pesosFitCuotas(p, c, v);
  };
  const figures = [integers[0]!, ...decimals];
  for (const raw of glued) {
    const at = figures.indexOf(raw);
    const cuts = shorterAmounts(raw).map((cut) => figures.map((f, i) => (i === at ? cut : f)));
    if (!fits(figures) || cuts.some(fits)) {
      throw new Error(`Movements certificate: «${raw}», printed against a word, cannot be told from the description in row «${blob}»`);
    }
  }
  const code = tokens[codeAt]!;
  return {
    period: per,
    direction: direction === "Abono" ? "credit" : "debit",
    code,
    description,
    pesos,
    cuotas,
    valor_cuota: valor,
    employer_rut: ruts[0] ? normalizeRut(ruts[0]) : null,
    fund,
  };
}

export function parseMovementsCertificate(text: string): MovementsCertificate {
  if (!MOVEMENTS_TITLE.test(text)) throw new Error("Not an AFP movements certificate (no «CERTIFICADO DE MOVIMIENTOS CUENTA»)");
  const issuer = certificateIssuer(text);
  refuseOtherColumns(text, /^\s*Per[íi]odo\s+Cargo\b/, /^\s*\d{2}-\d{4}\s*(?:Abono|Cargo)/, TABLE_WORDS);
  const flat = collapse(text);
  const from = /Desde (\d{2})\/(\d{4})/.exec(flat);
  const to = /Hasta (\d{2})\/(\d{4})/.exec(flat);
  if (!from || !to) throw new Error("Movements certificate: período range not found");
  const blobs: { per: string; direction: "Abono" | "Cargo"; text: string }[] = [];
  let current: (typeof blobs)[number] | null = null;
  let tableStarted = false;
  for (const line of text.split("\n")) {
    const m = MOVEMENT_START.exec(line);
    if (m) {
      tableStarted = true;
      if (current) blobs.push(current);
      current = { per: period(m[1]!, m[2]!), direction: m[3] as "Abono" | "Cargo", text: m[4]! };
      continue;
    }
    // A start line it does not read would be lost, or its figures added to the row before.
    if (/^\s*\d{2}-\d{4}\s*(?:Abono|Cargo)/.test(line)) throw new Error(`Movements certificate: unreadable row «${line.trim()}»`);
    if (!tableStarted || !line.trim() || isPageFurniture(line)) continue;
    if (!current) continue;
    current.text += ` ${line.trim()}`;
  }
  if (current) blobs.push(current);
  const rows = blobs.map((b) => movementFromBlob(b.per, b.direction, collapse(b.text)));
  const joined = /Fecha Afiliaci[óo]n al Sistema\s*:\s*(\d{2})\/(\d{2})\/(\d{4})/.exec(flat);
  return {
    manager: issuer.manager,
    member: nonNull(/(\d{1,3}(?:\.\d{3})*-[\dkK])\.? Registra en su/i.exec(flat)?.[1]),
    folio: folio(text, issuer),
    issued_on: issuedOn(text),
    ...(joined ? { joined_system_on: `${joined[3]}-${joined[2]}-${joined[1]}` } : {}),
    from_period: period(from[1]!, from[2]!),
    to_period: period(to[1]!, to[2]!),
    rows,
  };
}

/**
 * The certificate as one per fund: every fund the server named, with rows or not, and every other its rows
 * name. A fund the server has a ledger for (`recent`) is cut to the períodos from `recentFrom`, as is a fund
 * it did not name while it has any ledger; the rest is whole.
 */
export function movementsByFund(
  certificate: MovementsCertificate,
  named: readonly { fund: string; history: "full" | "recent" }[],
  recentFrom: string
): PensionAccountCertificatesPayload["movements"] {
  const { rows, manager: _manager, member: _member, ...header } = certificate;
  const others = named.every((f) => f.history === "full") ? "full" : "recent";
  const history = new Map(rows.map((r) => [r.fund, others as "full" | "recent"]));
  for (const f of named) history.set(f.fund, f.history);
  return [...history].flatMap(([fund, h]) => {
    const from_period = h === "recent" && header.from_period < recentFrom ? recentFrom : header.from_period;
    const kept = rows.filter((r) => r.fund === fund && r.period >= from_period);
    return kept.length === 0 && !named.some((f) => f.fund === fund) ? [] : [{ ...header, from_period, fund, rows: kept }];
  });
}
