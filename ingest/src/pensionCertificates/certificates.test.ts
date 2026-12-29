import { describe, expect, it } from "vitest";
import { parseContributionsCertificate, movementsByFund, parseMovementsCertificate } from "./certificates.js";

// Synthetic certificates in the `pdftotext -layout` shape of AFP UNO's (2026-09): spacing,
// wrapped rows and page furniture as the real ones print them; names and RUTs invented.

const CONTRIBUTIONS = `                      CERTIFICADO COTIZACIONES
                                                                         Folio de Certificación Nº: 1A2B3C4D5E6F
                                                                                                 30 de septiembre de 2030

AFP UNO, certifica que a la fecha, el Sr. : PERSONA DE PRUEBA R.U.T.: 11.111.111-1
OBLIGATORIA    las   siguientes      cotizaciones   correspondientes       al     per íodo   comprendido    entre       09/2029      y
09/2030.
                                            Fecha                      Monto                 Valor           Rut              Tipo
    Período     Tipo de Movimiento
                                             Caja                                            Cuota         Pagador           Fondo
                                                          Pesos                Cuotas
   04-2030    COTIZACION NORMAL           12/05/2030           177.040              1,43     95.334,33   22.222.222-2          A


   03-2030    COTIZACION NORMAL           08/04/2030           261.442              3,96     91.552,21   22.222.222-2          A

                                                       Página 1 de 1
`;

const MOVEMENTS = `     CERTIFICADO DE MOVIMIENTOS CUENTA
                OBLIGATORIA
                                                                                       Folio de Certificación Nº: 9F8E7D6C5B
                                                                                           Santiago, 30 de Septiembre de 2030

AFP UNO, certifica que el afiliado Sr(a). PERSONA DE PRUEBA, RUT
11.111.111-1. Registra en su           CUENTA OBLIGATORIA, los siguientes movimientos,

Período Informado                                            : Desde                09/2029
                                                             : Hasta                09/2030

   Período      Cargo                                                          Monto              Valor        R.U.T.         Tipo
                                 Tipo de Movimiento
  Cotización    Abono                                                  Pesos           Cuotas     Cuota       Empleador      Fondo

 06-2030       Abono                                                   156.578
                        111138 Cot.Recibida Desde Afc Por Concepto De Slp                  1,38   97.219,01   33.333.333-3     A

 06-2030       Abono    110974 Ganancia Por Rentabilidad Valor Cuota         133           0,00   97.219,01   33.333.333-3     A

 04-2030       Cargo                                                     6.227
                        120506 Comision Porcentual Por Cotizacion Recaudada                0,07   95.334,33   22.222.222-2     A

                                                             Página 1 de 2
 Período      Cargo                                                          Monto              Valor        R.U.T.         Tipo
                               Tipo de Movimiento
Cotización    Abono                                                  Pesos           Cuotas     Cuota       Empleador      Fondo

03-2030      Abono    110351 Reliquidacion Traspaso Ingreso Rezago       302.749
                      Descoordinado                                                  4,66   64.975,55   22.222.222-2     A

03-2030      Abono                                                    6.656
                      111415 Cot. Normal Afil. Independiente Transf. Tesoreria General De La0,17
                      Rep. Rezagado                                                         41.261,81   11.111.111-1     A

02-2030      Cargo    122774 3º Retiro 10%                                    1.023.383          18,10   56.401,25                  A

                                                           Página 2 de 2
`;

describe("parseContributionsCertificate", () => {
  it("reads the header and every row with its fecha caja", () => {
    const c = parseContributionsCertificate(CONTRIBUTIONS);
    expect(c).toMatchObject({ folio: "1A2B3C4D5E6F", issued_on: "2030-09-30", from_period: "2029-09", to_period: "2030-09" });
    expect(c.rows).toEqual([
      { period: "2030-04", description: "COTIZACION NORMAL", paid_on: "2030-05-12", pesos: 177040, cuotas: 1.43, valor_cuota: 95334.33, payer_rut: "22.222.222-2", fund: "A" },
      { period: "2030-03", description: "COTIZACION NORMAL", paid_on: "2030-04-08", pesos: 261442, cuotas: 3.96, valor_cuota: 91552.21, payer_rut: "22.222.222-2", fund: "A" },
    ]);
  });

  it("reads a fund of any code, and fails on what is not one", () => {
    const other = parseContributionsCertificate(CONTRIBUTIONS.replace("95.334,33   22.222.222-2          A", "95.334,33   22.222.222-2          G1"));
    expect(other.rows.map((r) => r.fund)).toEqual(["G1", "A"]);
    expect(() => parseContributionsCertificate(CONTRIBUTIONS.replace("22.222.222-2          A", "22.222.222-2          a*"))).toThrow(/«a\*» is not a fund/);
  });

  it("fails on a row line it cannot read", () => {
    expect(() => parseContributionsCertificate(CONTRIBUTIONS.replace("177.040", "136.72x"))).toThrow(/unreadable row/);
  });
});

describe("parseMovementsCertificate", () => {
  it("reads wrapped rows, glued columns, digits in a description and a row with no employer", () => {
    const m = parseMovementsCertificate(MOVEMENTS);
    expect(m).toMatchObject({ folio: "9F8E7D6C5B", issued_on: "2030-09-30", from_period: "2029-09", to_period: "2030-09" });
    expect(m.rows.map((r) => [r.period, r.direction, r.code, r.description, r.pesos, r.cuotas, r.valor_cuota, r.employer_rut])).toEqual([
      ["2030-06", "credit", "111138", "Cot.Recibida Desde Afc Por Concepto De Slp", 156578, 1.38, 97219.01, "33.333.333-3"],
      ["2030-06", "credit", "110974", "Ganancia Por Rentabilidad Valor Cuota", 133, 0, 97219.01, "33.333.333-3"],
      ["2030-04", "debit", "120506", "Comision Porcentual Por Cotizacion Recaudada", 6227, 0.07, 95334.33, "22.222.222-2"],
      ["2030-03", "credit", "110351", "Reliquidacion Traspaso Ingreso Rezago Descoordinado", 302749, 4.66, 64975.55, "22.222.222-2"],
      ["2030-03", "credit", "111415", "Cot. Normal Afil. Independiente Transf. Tesoreria General De La Rep. Rezagado", 6656, 0.17, 41261.81, "11.111.111-1"],
      ["2030-02", "debit", "122774", "3º Retiro 10%", 1023383, 18.1, 56401.25, null],
    ]);
  });

  it("reads a fund of any code, and fails on a row without one", () => {
    for (const fund of ["G1", "FG2060", "2060"]) {
      const { rows } = parseMovementsCertificate(MOVEMENTS.replace(/     A$/gm, `     ${fund}`));
      expect(rows).toEqual(parseMovementsCertificate(MOVEMENTS).rows.map((r) => ({ ...r, fund })));
    }
    // Two words are no code: refused, never read as the last one.
    expect(() => parseMovementsCertificate(MOVEMENTS.replace(/     A$/gm, "     G 1"))).toThrow(/no fund in row/);
    expect(() => parseMovementsCertificate(MOVEMENTS.replace("56.401,25                  A", "56.401,25"))).toThrow(/«56\.401,25» is not a fund/);
  });

  /** The certificate with its third row's line as given: the description's end and the figures. */
  const withRow = (tail: string) =>
    MOVEMENTS.replace(/ 04-2030       Cargo {53}6\.227\n.*\n/, () => ` 04-2030       Cargo\n                        120506 Comision Porcentual ${tail}   22.222.222-2     A\n`);

  it.each([
    ["Comision7.053                0,07   95.334,33", "Comision", 7053, 0.07],
    ["Comision953                0,01   95.334,33", "Comision", 953, 0.01],
    ["Art.7.053                0,07   95.334,33", "Art.", 7053, 0.07],
    ["Comision1.016.653                10,66   95.334,33", "Comision", 1016653, 10.66],
    ["7.053                Comision0,07   95.334,33", "Comision", 7053, 0.07],
    ["Art.15   7.053                0,07   95.334,33", null, 0, 0],
    ["Ley 10% 1981   7.053                0,07   95.334,33", "Ley 10% 1981", 7053, 0.07],
  ] as const)("reads or refuses, never misreads: %s", (tail, word, pesos, cuotas) => {
    if (word === null) expect(() => parseMovementsCertificate(withRow(tail))).toThrow(/one peso amount/);
    else expect(parseMovementsCertificate(withRow(tail)).rows[2]).toMatchObject({ description: `Comision Porcentual ${word}`, pesos, cuotas });
  });

  it.each([
    ["a law article and no pesos", "Art.15                0,07   95.334,33"],
    ["an article with the pesos behind it", "Art.157.053                0,07   95.334,33"],
    ["a fund number with the pesos behind it", "Fondo27.053                0,07   95.334,33"],
    ["a number with the cuotas behind it", "7.053   Art.150,07   95.334,33"],
    ["cuotas too small to tell", "Cuota133                0,00   95.334,33"],
    ["a year", "Año2030                0,07   95.334,33"],
    ["a percentage", "Retiro10%                0,07   95.334,33"],
    ["a percentage with the pesos behind it", "Retiro10%7.053                0,07   95.334,33"],
    ["a date", "Pago05/04/2030                0,07   95.334,33"],
    ["no thousands dots", "Comision7053                0,07   95.334,33"],
    ["a minus sign", "Comision-7.053                0,07   95.334,33"],
    ["a minus sign of its own", "Comision   -7.053                0,07   95.334,33"],
    ["a second decimal", "Tasa1,50   7.053                0,07   95.334,33"],
    ["a glued RUT and no pesos", "Rut11.111.111-1                0,07   95.334,33"],
  ])("fails on %s", (_what, tail) => {
    expect(() => parseMovementsCertificate(withRow(tail))).toThrow(/Movements certificate: /);
  });

  it("fails on a row whose start is glued to its pesos, the first one too", () => {
    expect(() => parseMovementsCertificate(MOVEMENTS.replace(/Abono {51}156\.578/, "Abono156.578"))).toThrow(/unreadable row/);
  });

  it("takes no RUT from the tail of a word", () => {
    const text = MOVEMENTS.replace("3º Retiro 10% ", "3º Retiro Rut11.111.111-1 ");
    expect(parseMovementsCertificate(text).rows.at(-1)).toMatchObject({ employer_rut: null, pesos: 1023383 });
  });

  it("fails on a glued amount in a row that already has its pesos", () => {
    expect(() => parseMovementsCertificate(MOVEMENTS.replace("Valor Cuota         133 ", "Valor Cuota99       133 "))).toThrow(/one peso amount/);
  });

  it("fails on a row with a second peso amount", () => {
    expect(() => parseMovementsCertificate(MOVEMENTS.replace("Valor Cuota         133 ", "Valor Cuota         133   99 "))).toThrow(/one peso amount/);
  });
});

describe("movementsByFund", () => {
  const all = parseMovementsCertificate(MOVEMENTS);
  const [first, second, ...rest] = all.rows;
  const certificate = { ...all, from_period: "1981-05", rows: [{ ...first!, period: "2001-02", fund: "G1" }, { ...second!, period: "2026-01", fund: "G1" }, ...rest.map((r) => ({ ...r, period: "2001-02" }))] };
  const read = (named: Parameters<typeof movementsByFund>[1]) => movementsByFund(certificate, named, "2025-12").map((m) => [m.fund, m.from_period, m.rows.length]);

  it("gives each fund its rows, a named one with none included, and a fund the server did not name", () => {
    expect(read([{ fund: "A", history: "full" }, { fund: "B", history: "full" }])).toEqual([["G1", "1981-05", 2], ["A", "1981-05", rest.length], ["B", "1981-05", 0]]);
  });

  it("cuts a fund that has a ledger to its recent months, whatever the certificate was asked for", () => {
    expect(read([{ fund: "A", history: "recent" }, { fund: "G1", history: "full" }])).toEqual([["G1", "1981-05", 2], ["A", "2025-12", 0]]);
    expect(read([{ fund: "A", history: "recent" }])).toEqual([["G1", "2025-12", 1], ["A", "2025-12", 0]]);
  });
});
