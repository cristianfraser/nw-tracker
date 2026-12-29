import { describe, expect, it } from "vitest";
import { certificateOnlyRead, certificatePair, coversWholeLife, recognisePairs } from "./certificatePairs.js";
import { parseContributionsCertificate } from "./certificates.js";

// Synthetic, in the `pdftotext -layout` shape of the real ones; names, RUTs and figures invented.

type Options = { issuer?: string; folio?: string; rut?: string; day?: string; from?: string; joined?: string };

const contributionsText = ({ issuer = "AFP UNO", folio = "Folio de Certificación Nº: 1A2B3C", rut = "11.111.111-1", day = "30 de septiembre de 2030", from = "01/2030" }: Options = {}) => `
                      CERTIFICADO COTIZACIONES
                                                                         ${folio}
                                                                                                 ${day}

${issuer}, certifica que a la fecha, el Sr. : PERSONA DE PRUEBA R.U.T.: ${rut} registra en su CUENTA
OBLIGATORIA    las   siguientes      cotizaciones   correspondientes       al     período   comprendido    entre       ${from}      y
09/2030.
                                            Fecha                      Monto                 Valor           Rut              Tipo
    Período     Tipo de Movimiento
                                             Caja                                            Cuota         Pagador           Fondo
                                                          Pesos                Cuotas
   04-2030    COTIZACION NORMAL           12/05/2030            20.000              2,00     10.000,00   22.222.222-2          G1

                                                       Página 1 de 2
   03-2030    COTIZACION NORMAL REZAGADO  08/04/2030             9.000              1,00      9.000,00   22.222.222-2          G1
                                                       Página 2 de 2
`;

const movementsText = ({ issuer = "AFP UNO", rut = "11.111.111-1", day = "Santiago, 30 de Septiembre de 2030", from = "01/2030", joined = "02/03/2030" }: Options = {}) => `
     CERTIFICADO DE MOVIMIENTOS CUENTA
                OBLIGATORIA
                                                                Folio de Certificación Nº: 9F8E7D
                                                                ${day}
${issuer}, certifica que el afiliado (a) PERSONA DE PRUEBA, RUT:
${rut}. Registra en su           CUENTA OBLIGATORIA, los siguientes movimientos,

Período Informado                                            : Desde                ${from}
                                                             : Hasta                09/2030
Fecha Afiliación al Sistema                                  : ${joined}

   Período      Cargo                                                          Monto              Valor        R.U.T.         Tipo
                                 Tipo de Movimiento
  Cotización    Abono                                                  Pesos           Cuotas     Cuota       Empleador      Fondo

 04-2030       Abono    110101 Cotizacion Normal                        20.000           2,00   10.000,00   22.222.222-2     G1

 04-2030       Cargo    120506 Comision Porcentual                       5.000           0,50   10.000,00   22.222.222-2     G1

 03-2030       Abono    110101 Cotizacion Normal                         9.000           1,00    9.000,00   22.222.222-2     G1
`;

describe("a pair told by its text", () => {
  it("is one read in either order, with the sum of its rows when it covers the whole life", () => {
    const pair = certificatePair([movementsText(), contributionsText()]);
    expect(certificatePair([contributionsText(), movementsText()])).toEqual(pair);
    expect(coversWholeLife(pair)).toBe(true);
    const { payload, source } = certificateOnlyRead(pair);
    expect(payload).toMatchObject({
      manager: "uno",
      read_at: "2030-09-30T16:00:00.000Z",
      balance_source: "certificate",
      holdings: [{ fund: "G1", cuotas: 2.5, valor_cuota: 10_000, pesos: 25_000 }],
      movements: [{ fund: "G1", joined_system_on: "2030-03-02", from_period: "2030-01" }],
    });
    expect(payload.movements[0]!.rows).toHaveLength(3);
    // The member's RUT is told, compared and never sent.
    expect(JSON.stringify({ payload, source })).not.toContain("11.111.111-1");
  });

  it("states no balance when it starts after the member joined", () => {
    const pair = certificatePair([contributionsText(), movementsText({ from: "04/2030" })]);
    expect(certificateOnlyRead(pair).payload.holdings).toEqual([]);
  });

  it.each([
    ["one file twice", [movementsText(), movementsText()], /both files are the movements certificate/],
    ["another document", [movementsText(), "CARTOLA"], /neither the contributions certificate/],
    ["another member's", [movementsText({ rut: "33.333.333-3" }), contributionsText()], /do not name the same member/],
    ["an AFP nobody knows", [movementsText({ issuer: "AFP SINTETICA" }), contributionsText()], /«AFP SINTETICA» issues the certificate/],
    ["a code nobody knows", [movementsText().replace("120506", "129999"), contributionsText()], /«129999 Comision Porcentual» of 2030-04/],
    ["another column", [movementsText().replace("Monto  ", "Recargo"), contributionsText()], /column that is not known: «Recargo»/],
    ["no fund", [movementsText().replace(/     G1/, "       "), contributionsText()], /no fund in row|is not a fund/],
    ["a page missing at the end", [movementsText(), contributionsText().split("   03-2030")[0]!], /page 2 of 2 is missing/],
    ["a page missing in the middle", [movementsText() + "Página 1 de 3\n Página 3 de 3\n", contributionsText()], /page 2 of 3 is missing/],
    ["movements only through a month before its issue", [movementsText().replace("Hasta                09/2030", "Hasta                07/2030"), contributionsText()], /end in 2030-07 and the certificate was issued in 2030-09/],
    ["no movement", [movementsText().split("\n 04-2030")[0]!, contributionsText()], /lists no movement/],
  ])("is refused, saying what was not understood: %s", (_what, texts, why) => {
    expect(() => certificatePair(texts)).toThrow(why);
  });
});

describe("AFP Modelo", () => {
  const modelo = { issuer: "A.F.P. Modelo S.A.", folio: "Folio Nº : 4D5E6F" };

  it("has its contributions certificate read", () => {
    const c = parseContributionsCertificate(contributionsText(modelo));
    expect(c).toMatchObject({ manager: "modelo", folio: "4D5E6F", from_period: "2030-01", to_period: "2030-09" });
    expect(c.rows.map((r) => [r.period, r.description, r.paid_on, r.pesos, r.cuotas, r.valor_cuota, r.fund])).toEqual([
      ["2030-04", "COTIZACION NORMAL", "2030-05-12", 20_000, 2, 10_000, "G1"],
      ["2030-03", "COTIZACION NORMAL REZAGADO", "2030-04-08", 9_000, 1, 9_000, "G1"],
    ]);
  });

  it("has a pair refused, naming what is missing, whatever its other file is", () => {
    for (const other of [movementsText(modelo), "a layout nobody has seen"]) {
      expect(() => certificatePair([contributionsText(modelo), other])).toThrow(/AFP Modelo: only its contributions certificate can be read so far\. Its movements certificate/);
    }
  });
});

it("states a fund the member emptied as empty: left out, it would read as not said", () => {
  const emptied = movementsText().replace("120506 Comision Porcentual                       5.000           0,50", "122774 Retiro                                    30.000           3,00");
  expect(certificateOnlyRead(certificatePair([contributionsText(), emptied])).payload.holdings).toEqual([{ fund: "G1", cuotas: 0, valor_cuota: 10_000, pesos: 0 }]);
});

describe("several certificates of one day", () => {
  const found = (files: Record<string, string>, owner?: string) => recognisePairs(Object.keys(files), (f) => files[f]!, owner);

  it("are one pair when one of each kind states all the others do", () => {
    const files = {
      "/x/m-short.pdf": movementsText({ from: "04/2030" }).split("\n 03-2030")[0]!,
      "/x/m.pdf": movementsText(),
      "/x/m-again.pdf": movementsText(),
      "/x/c.pdf": contributionsText(),
      "/x/c-again.pdf": contributionsText({ folio: "Folio de Certificación Nº: FFFF" }),
    };
    const { pairs, leftOut } = found(files);
    expect(pairs).toEqual([{ at: new Date("2030-09-30T16:00:00Z"), contributions: "/x/c.pdf", movements: "/x/m.pdf", wholeLife: true }]);
    expect(leftOut).toEqual(["c-again.pdf: c.pdf states all it does", "m-short.pdf: m.pdf states all it does", "m-again.pdf: m.pdf states all it does"]);
  });

  it("are none when they state different things", () => {
    const { pairs, leftOut } = found({ "/x/c.pdf": contributionsText(), "/x/a.pdf": movementsText(), "/x/b.pdf": movementsText().replace("20.000           2,00", "30.000           3,00") });
    expect(pairs).toEqual([]);
    expect(leftOut).toEqual([expect.stringMatching(/2 movements certificates of that day, none of which states all the others do/)]);
  });

  it("leaves another person's out when the install says whose it is", () => {
    const files = { "/x/c.pdf": contributionsText(), "/x/m.pdf": movementsText() };
    expect(found(files, "11111111-1").pairs).toHaveLength(1);
    expect(found(files, "22.222.222-2")).toEqual({ pairs: [], leftOut: [expect.stringMatching(/^c\.pdf, m\.pdf: .*another person/)] });
  });
});

it("finds the pairs among files of any name, and says why each other file makes none", () => {
  const files: Record<string, string> = {
    "/x/a (1).pdf": movementsText(),
    "/x/b.pdf": contributionsText(),
    "/x/later.pdf": movementsText({ day: "Santiago, 15 de Octubre de 2030", from: "05/2030" }),
    "/x/photo.pdf": "",
  };
  const { pairs, leftOut } = recognisePairs(Object.keys(files), (f) => files[f]!);
  expect(pairs).toEqual([{ at: new Date("2030-09-30T16:00:00Z"), contributions: "/x/b.pdf", movements: "/x/a (1).pdf", wholeLife: true }]);
  expect(leftOut).toEqual([expect.stringMatching(/^photo\.pdf: not one of/), expect.stringMatching(/^later\.pdf: the contributions certificate of that day is missing/)]);
});
