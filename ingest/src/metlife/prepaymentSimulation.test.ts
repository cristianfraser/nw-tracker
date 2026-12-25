import { describe, expect, it } from "vitest";
import { PREPAYMENT_SIMULATION_SOURCES, simulationsOfMail } from "../mortgage/prepaymentSimulationMails.js";
import { decodeMetlifePrepaymentSimulation } from "./prepaymentSimulation.js";

// Synthetic values throughout, in the document's layout. UF 40.000,50 a day in 2030.
const DOCUMENT = `
                 LIQUIDACIÓN PREPAGO DE CRÉDITO HIPOTECARIO

   NUMERO DE OPERACION                    2029010101B007
   DIVIDENDOS IMPAGOS                     0
   MONEDA DE ORIGEN                       UF
   TIPO DE PREPAGO                        Parcial-Abono a Capital
   MONTO MUTUO                            2.500,0000

                                          VALOR EN UF        VALOR EN $
   MONTO DE PREPAGO A CAPITAL             100,0000           4.000.050
   COMISION DE PREPAGO                    0,5000             20.000
   INTERES DEVENGADO                      0,2500             10.000
   SEGUROS MES PREPAGO                    0,0000             0
   SEGUROS MESES DE GRACIA                0,0000             0
   PROVISION DIVIDENDOS                   0,0000             0
   MONTO DIVIDENDOS IMPAGOS               0,0000             0
   INTERES PENAL DIV.                     0,0000             0
   GASTOS DE COBRANZA DIV.                0,0000             0
   GASTOS DE ALZAMIENTO                   0,0000             0
   TOTAL A PAGAR                          100,7500           4.030.050

   *NUEVO SALDO ACTUAL EN MONEDA ORIGEN: 1.900,0000 UF
   Valores calculados al: 05/02/2030
   Paridad: 40.000,50
`;
/** The same document in the other number style. */
const US = DOCUMENT.replace(/[\d.,]*\d[.,]\d[\d.,]*/g, (n) => n.replace(/[.,]/g, (c) => (c === "." ? "," : ".")));
const EXPECTED = {
  lender: "metlife", credit_number: "2029010101B007", quoted_on: "2030-02-05", kind: "partial", loan_currency: "uf", payment_currency: "clp",
  original_loan: 2500, capital_loan: 100, capital: 4_000_050, commission: 20_000, interest: 10_000, other: 0, unpaid: 0, total: 4_030_050,
};

describe("decodeMetlifePrepaymentSimulation", () => {
  it("reads both number styles the documents print", () => {
    expect(US).toContain("4,030,050");
    expect(decodeMetlifePrepaymentSimulation(DOCUMENT)).toEqual(EXPECTED);
    expect(decodeMetlifePrepaymentSimulation(US)).toEqual(EXPECTED);
  });
  it("tells a payoff, and what was owed besides, from the prepayment", () => {
    const text = DOCUMENT.replace("Parcial-Abono a Capital", "Total")
      .replace(/(MONTO DIVIDENDOS IMPAGOS +)0,0000( +)0/, "$110,0000$2400.005")
      .replace("4.030.050", "4.430.055");
    expect(decodeMetlifePrepaymentSimulation(text)).toMatchObject({ kind: "total", unpaid: 400_005, total: 4_430_055 });
  });
  it("is null for another document", () => {
    expect(decodeMetlifePrepaymentSimulation("CARTOLA TRIMESTRAL DE CRÉDITO HIPOTECARIO")).toBeNull();
  });
  it("refuses a figure in another style, rows that miss the total, a capital off its rate, a missing row", () => {
    expect(() => decodeMetlifePrepaymentSimulation(DOCUMENT.replace("20.000\n", "20,000\n"))).toThrow(/rows add up|number style/);
    expect(() => decodeMetlifePrepaymentSimulation(DOCUMENT.replace("4.030.050", "4.130.050"))).toThrow(/rows add up/);
    expect(() => decodeMetlifePrepaymentSimulation(DOCUMENT.replace("100,0000 ", "101,0000 "))).toThrow(/at its own rate/);
    expect(() => decodeMetlifePrepaymentSimulation(DOCUMENT.replace("INTERES DEVENGADO", "INTERES"))).toThrow(/0 rows «INTERES DEVENGADO»/);
    expect(() => decodeMetlifePrepaymentSimulation(DOCUMENT.replace("40.000,50", "40000"))).toThrow(/unreadable rate/);
  });
});

describe("simulationsOfMail", () => {
  const [source] = PREPAYMENT_SIMULATION_SOURCES;
  if (!source) throw new Error("no source");
  const pdf = (text: string, filename = "x.pdf") => ({ filename, file: `/x/${filename}`, text });

  it("takes every simulation by its text, whatever the file is called", () => {
    const mail = { message_id: "<a@x>", attachments: [pdf("otra cosa"), pdf(DOCUMENT, "Nombre Apellido.pdf"), pdf(US)] };
    expect(simulationsOfMail(mail, source)?.map((s) => s.ref)).toEqual(["<a@x>", "<a@x>#2"]);
  });
  it("is null for a mail that carries none", () => {
    expect(simulationsOfMail({ message_id: "<b@x>" }, source)).toBeNull();
    expect(simulationsOfMail({ message_id: "<b@x>", attachments: [pdf("otra cosa")] }, source)).toBeNull();
  });
  it("reads the subjects the documents come under, not the quarterly statements", () => {
    expect(["RE: Re: prepago", "Notificación Cierre Requerimiento.", "Cartola Trimestral 1"].map(source.wantSubject)).toEqual([true, true, false]);
  });
});
