import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RawReading, storedReadings } from "../rawReadings.js";
import { ACCOUNT_READING, BALANCE_ANSWER, certificateFile, keptCertificates, keptReads, MOVEMENTS_ANSWER, storedSends, type CertificateScope } from "./account.js";
import { pruneCertificates } from "./certificateRetention.js";
import { parseContributionsCertificate, parseMovementsCertificate } from "../pensionCertificates/certificates.js";

// An invented member of a fund with an invented code.
let root: string;
let certs: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "nw-afp-keep-"));
  certs = path.join(root, "afp-uno-certs");
  fs.mkdirSync(certs);
  vi.stubEnv("CFRASER_CSV_DIR", root);
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

/** Months since 2030-01, as «MM-YYYY». */
const month = (n: number, sep = "-") => `${String((((n % 12) + 12) % 12) + 1).padStart(2, "0")}${sep}${2030 + Math.floor(n / 12)}`;
type Row = { month: number; cuotas?: string };
const row = (r: Row) => ({ m: month(r.month), cuotas: r.cuotas ?? "10,00" });

const contributions = (from: number, to: number, rows: readonly Row[]) => `CERTIFICADO COTIZACIONES
Folio de Certificación Nº: 1A2B3C
12 de mayo de 2030
AFP UNO, certifica que a la fecha, el Sr. : PERSONA DE PRUEBA R.U.T.: 11.111.111-1
comprendido entre ${month(from, "/")} y ${month(to, "/")}.
${rows.map(row).map((r) => `   ${r.m}    COTIZACION NORMAL     12/05/2030      1.000     ${r.cuotas}     100,00   22.222.222-2    G1`).join("\n")}
`;
const movements = (from: number, to: number, rows: readonly Row[]) => `CERTIFICADO DE MOVIMIENTOS CUENTA
Folio de Certificación Nº: 9F8E7D
Santiago, 12 de Mayo de 2030
AFP UNO, certifica que el afiliado PERSONA DE PRUEBA, RUT: 11.111.111-1. Registra en su CUENTA OBLIGATORIA
Período Informado : Desde ${month(from, "/")}
 : Hasta ${month(to, "/")}
${rows.map(row).map((r) => ` ${r.m}   Abono   110101 Cotizacion Normal   1.000   ${r.cuotas}   100,00   22.222.222-2   G1`).join("\n")}
`;
const textOf = (pdf: Buffer) => pdf.toString("utf8");

const day = (n: number) => new Date(Date.UTC(2030, 0, 10 + n, 2, 30));
function account(at: Date): void {
  const reading = RawReading.live(ACCOUNT_READING, at);
  reading.store(MOVEMENTS_ANSWER, {}, { codigo: "0", movimientoPortalList: [] });
  reading.store(BALANCE_ANSWER, {}, { respuestaTraerDetalleSaldos: { cuentaDetalleSaldo: [{ cuenta: "CCO", fondo: [{ saldo: 3000, saldoCuota: 30, tipo: "G1", valorCuota: 100 }] }] } });
}
/** A read `n` days in, its certificates over the months `from`–`to` with a row for each of `rows`. */
function keep(n: number, from: number, to: number, rows: readonly Row[], scope: CertificateScope = "read"): void {
  account(day(n));
  fs.writeFileSync(path.join(certs, certificateFile(scope, day(n), "cotizaciones")), contributions(from, to, rows));
  fs.writeFileSync(path.join(certs, certificateFile(scope, day(n), "movimientos")), movements(from, to, rows));
}
const months = (from: number, to: number): Row[] => Array.from({ length: to - from + 1 }, (_, i) => ({ month: from + i }));
const prune = (taken = true) => pruneCertificates(certs, [...storedReadings(ACCOUNT_READING)], taken, textOf);
const kept = (scope: CertificateScope = "read") => keptReads(certs, scope).pairs.map((p) => p.at.getTime());
const days = (...ns: number[]) => ns.map((n) => day(n).getTime());
/** Every row and month the kept pairs state. */
const stated = () => {
  const all = new Set<string>();
  for (const p of [...keptReads(certs, "read").pairs, ...keptReads(certs, "whole").pairs]) {
    const [c, m] = [parseContributionsCertificate(fs.readFileSync(p.contributions, "utf8")), parseMovementsCertificate(fs.readFileSync(p.movements, "utf8"))];
    for (const r of c.rows) all.add(`c ${JSON.stringify(r)}`);
    for (const r of m.rows) all.add(`m ${JSON.stringify(r)}`);
  }
  return [...all].sort();
};

it("keeps the newest of the pairs that state the same", () => {
  for (const n of [0, 1, 2]) keep(n, 0, 12, months(0, 11));
  expect(prune()).toHaveLength(4);
  expect(kept()).toEqual(days(2));
  expect(prune()).toEqual([]);
});

it("loses no month and no row over years of nightly reads, and does not keep one a month", () => {
  const seen = new Set<string>();
  for (let n = 0; n <= 36; n++) {
    keep(n, n - 12, n, months(n - 12, n - 1));
    for (const s of stated()) seen.add(s);
    prune();
    expect(stated()).toEqual([...seen].sort());
    expect(kept().at(-1)).toBe(day(n).getTime());
  }
  expect(kept().length).toBeLessThanOrEqual(5);
});

it("keeps a pair with a row that a newer one states otherwise, or states fewer times", () => {
  keep(0, 0, 12, [{ month: 1, cuotas: "11,00" }]);
  keep(1, 0, 12, [{ month: 1 }, { month: 1 }]);
  keep(2, 0, 12, [{ month: 1 }]);
  expect(prune()).toEqual([]);
  expect(kept()).toEqual(days(0, 1, 2));
});

it("keeps a pair for a month that it alone covers, though nothing moved in it", () => {
  keep(0, -1, 11, months(3, 4));
  keep(1, 0, 12, months(3, 4));
  expect(prune()).toEqual([]);
});

it("deletes no whole history, and counts one that can be sent again", () => {
  keep(0, 0, 12, months(0, 3));
  keep(1, -200, 12, months(-200, 3), "whole");
  keep(2, -200, 12, months(-200, 3), "whole");
  keep(3, 2, 14, months(4, 5));
  prune();
  expect([kept(), kept("whole")]).toEqual([days(3), days(1, 2)]);
});

it("counts on no pair a newer whole history takes the place of, which is not sent again", () => {
  // Alone on what was read before the whole history: a row that one lacks.
  keep(0, 0, 12, months(0, 3));
  keep(1, -200, 12, months(0, 3), "whole");
  keep(2, -200, 12, months(1, 3), "whole");
  keep(3, 0, 12, months(0, 3));
  keep(4, 0, 12, months(1, 3));
  prune();
  expect(kept()).toEqual(days(3, 4));
});

it("counts on no pair whose account is not kept, and on none it cannot read", () => {
  keep(0, 0, 12, months(0, 3));
  keep(1, 0, 12, months(0, 3), "whole");
  fs.rmSync(path.join(root, "afp-uno-readings"), { recursive: true });
  for (const n of [0, 2, 3]) account(day(n));
  fs.writeFileSync(path.join(certs, certificateFile("read", day(2), "cotizaciones")), "another layout");
  fs.writeFileSync(path.join(certs, certificateFile("read", day(2), "movimientos")), "another layout");
  keep(4, 3, 15, months(3, 4));
  expect(prune()).toEqual([]);
  expect(kept()).toEqual(days(0, 2, 4));
});

it("of reads the server refuses night after night, keeps the first and the last, and what was taken before them", () => {
  keep(0, -12, 0, months(-12, -1)); // Taken.
  keep(1, 0, 12, months(0, 11)); // Taken, and what the refused ones state too.
  for (let n = 2; n <= 6; n++) {
    keep(n, 0, 12, months(0, 11));
    prune(false);
  }
  expect(kept()).toEqual(days(0, 1, 6));
});

it("drops a lone certificate once the others state it, and leaves the ones named by their day", () => {
  keep(0, 0, 12, months(0, 3));
  fs.rmSync(path.join(certs, certificateFile("read", day(0), "movimientos")));
  for (const name of ["cotizaciones", "movimientos"]) fs.writeFileSync(path.join(certs, `2030-01-05-${name}.pdf`), "");
  keep(1, 0, 12, months(0, 3));
  expect(prune()).toEqual([certificateFile("read", day(0), "cotizaciones")]);
  expect(keptCertificates(certs)).toHaveLength(1);
});

it("each pair is sent with the account of its own read, in the order they were read", () => {
  // Two reads of one Chile day, and a pair of that day kept under the older name with an account of its own.
  const early = new Date("2030-01-10T14:00:00.000Z");
  account(early);
  for (const name of ["cotizaciones", "movimientos"]) fs.writeFileSync(path.join(certs, `2030-01-10-${name}.pdf`), "");
  keep(1, 0, 12, months(0, 3)); // 02:30 UTC of the 11th: the evening of the 10th.
  const reads = keptReads(certs, "read").pairs;
  account(day(2));
  const plan = storedSends([...storedReadings(ACCOUNT_READING)], { ofDays: keptCertificates(certs), reads });
  expect(plan.sends.map((s) => [s.at.toISOString(), s.certificates?.contributions.split("/").at(-1) ?? null])).toEqual([
    [early.toISOString(), "2030-01-10-cotizaciones.pdf"],
    [day(1).toISOString(), certificateFile("read", day(1), "cotizaciones")],
    [day(2).toISOString(), null],
  ]);
  expect(plan.unread).toEqual([]);
});
