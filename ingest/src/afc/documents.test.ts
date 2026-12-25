import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { unemploymentFundDocumentsKind } from "nw-tracker-contracts";
import { parseAfcCartola, parseAfcCotizacionesCertificate, unemploymentFundDocumentsPayload } from "./documents.js";
import { readStagedAfcCartolas } from "./stagedCartolas.js";

// Synthetic layout text (pdftotext -layout shapes: inline «Mes YYYY», the month/year split around
// a data line, an employer name wrapped onto its own lines). Amounts are made up.
const CERT_TEXT = [
  "                                                                    N° de folio TEST-0000",
  "Certificado de cotizaciones previsionales acreditadas de Cuenta Individual por Cesantía",
  "AFC CHILE S.A. certifica que la Cuenta Individual de Cesantía, perteneciente al afiliado(a) VITEST PERSON,",
  "RUT 11.111.111-1, registra en el periodo comprendido entre OCTUBRE/2002 - SEPTIEMBRE/2099, las siguientes cotizaciones pagadas",
  "a:",
  "                    RUT                                          Renta           Monto          Fecha de",
  "   Período                             Razón Social",
  "                  Empleador                                    Imponible        Cotizado          pago",
  "   Enero 2099     11.111.111-1   EMPRESA UNO SPA                  $1.000.000          $6.000   10/02/2099",
  "   Enero 2099     11.111.111-1   EMPRESA UNO SPA                  $1.000.000         $16.000   10/02/2099",
  "  Septiembre",
  "                  22.222.222-2   EMPRESA DOS LIMITADA             $2.000.000         $12.000   10/10/2099",
  "     2099",
  "  Septiembre",
  "                  22.222.222-2   EMPRESA DOS LIMITADA             $2.000.000         $32.000   10/10/2099",
  "     2099",
  "  Noviembre     44.444.444-4   EMPRESA CUATRO SA                  $300.000           $1.000   09/12/2099",
  "     2099",
  "                                   EMPRESA TRES",
  "  Octubre 2099    33.333.333-3                                    $500.000           $3.000   12/11/2099",
  "                                         LIMITADA",
  "                                                                         TOTAL                $70.000",
  "Se extiende el presente certificado a petición del interesado(a), para los fines que estime conveniente.",
  "",
].join("\n");

const CARTOLA_TEXT = [
  "  Estado cuatrimestral",
  "  de su Cuenta Individual por Cesantía.",
  "  período del 1 de Septiembre al 31 de Diciembre de 2099",
  "SR(A): VITEST PERSON",
  "    1. Saldo inicial",
  " Al 31-08-2099                                                                 (1) $100.000",
  "    2. Ingresos",
  "  Total de cotizaciones                 Otros ingresos        Ganancia          Total ingresos (2)",
  " $48.000                               $0                    $0                $48.000",
  "    3. Egresos",
  "  Total comisiones                      Otros egresos         Uso de la Cuenta Individual   Total egresos (3)",
  " $500                                  $0                    $60.000                       $60.500",
  "    Saldo final",
  " Al 31-12-2099                                                                 (1+2-3) $87.500",
  "    Detalle de cotizaciones",
  " Razón social empleador                            Mes de pago                    Cotización mensual",
  " EMPRESA DOS LIMITADA                              Octubre-2099                          $44.000",
  " EMPRESA TRES LIMITADA                             Noviembre-2099                         $3.000",
  " EMPRESA CUATRO SA                                 Diciembre-2099                         $1.000",
  "                                                                       Total                  $48.000",
  "                                                                     Beneficios del Fondo de Cesantía",
  "",
].join("\n");

describe("AFC certificado de cotizaciones — parser", () => {
  it("parses every leg with its período and pay date, checks the printed TOTAL", () => {
    const cert = parseAfcCotizacionesCertificate(CERT_TEXT);
    expect(cert.total_clp).toBe(70000);
    expect(cert.legs.map((l) => [l.period_ym, l.pay_ymd, l.amount_clp, l.employer])).toEqual([
      ["2099-01", "2099-02-10", 6000, "EMPRESA UNO SPA"],
      ["2099-01", "2099-02-10", 16000, "EMPRESA UNO SPA"],
      ["2099-09", "2099-10-10", 12000, "EMPRESA DOS LIMITADA"],
      ["2099-09", "2099-10-10", 32000, "EMPRESA DOS LIMITADA"],
      ["2099-11", "2099-12-09", 1000, "EMPRESA CUATRO SA"],
      ["2099-10", "2099-11-12", 3000, ""],
    ]);
    expect(cert.legs[0]!.renta_imponible_clp).toBe(1000000);
    expect(cert.legs[0]!.employer_rut).toBe("11.111.111-1");
  });

  it("fails fast on a TOTAL that does not match, or a cotización without a período", () => {
    expect(() => parseAfcCotizacionesCertificate(CERT_TEXT.replace("$70.000", "$70.001"))).toThrow(/TOTAL/);
    const orphan = CERT_TEXT.replace("  Septiembre\n                  22.222.222-2   EMPRESA DOS LIMITADA             $2.000.000         $12.000", "                  22.222.222-2   EMPRESA DOS LIMITADA             $2.000.000         $12.000");
    expect(() => parseAfcCotizacionesCertificate(orphan)).toThrow(/without a período/);
  });
});

describe("AFC estado cuatrimestral — parser", () => {
  it("reads the period, both saldos, the totals and the detalle, and checks the printed identities", () => {
    const c = parseAfcCartola(CARTOLA_TEXT);
    expect(c.period_from_ymd).toBe("2099-09-01");
    expect(c.period_to_ymd).toBe("2099-12-31");
    expect(c.saldo_inicial_ymd).toBe("2099-08-31");
    expect(c.saldo_inicial_clp).toBe(100000);
    expect(c.saldo_final_ymd).toBe("2099-12-31");
    expect(c.saldo_final_clp).toBe(87500);
    expect(c.cotizaciones_clp).toBe(48000);
    expect(c.comisiones_clp).toBe(500);
    expect(c.uso_cuenta_clp).toBe(60000);
    expect(c.detalle).toEqual([
      { employer: "EMPRESA DOS LIMITADA", pay_month_ym: "2099-10", amount_clp: 44000 },
      { employer: "EMPRESA TRES LIMITADA", pay_month_ym: "2099-11", amount_clp: 3000 },
      { employer: "EMPRESA CUATRO SA", pay_month_ym: "2099-12", amount_clp: 1000 },
    ]);
  });

  it("reads the mailed rendering (slash dates, a space after $, a footnoted Total line) identically", () => {
    const mailed = CARTOLA_TEXT.replace(/Al (\d{2})-(\d{2})-(\d{4})/g, "Al $1/$2/$3")
      .replace(/\$(\d)/g, "$$ $1")
      .replace(/^\s+Total\s+\$ 48\.000$/m, "* 11 años de contrato con el mismo empleador. Su empleador sigue aportando.          Total   $ 48.000");
    expect(mailed).not.toBe(CARTOLA_TEXT);
    expect(parseAfcCartola(mailed)).toEqual(parseAfcCartola(CARTOLA_TEXT));
  });

  it("throws when the saldo identity or the detalle sum is broken", () => {
    expect(() => parseAfcCartola(CARTOLA_TEXT.replace("(1+2-3) $87.500", "(1+2-3) $87.400"))).toThrow(/saldo final/);
    expect(() => parseAfcCartola(CARTOLA_TEXT.replace("$3.000\n", "$3.001\n"))).toThrow(/detalle/);
  });
});

// The older wording of the same layout: an ordinal day, the period sentence broken across lines.
const OLDER_TITLE = "  período del\n1° de Septiembre al 31 de Diciembre de 2099.";
const OLDER_SENTENCE = "  período del\nÉsta es la cartola anual de su Cuenta Individual de Cesantía del período que\ncomprende desde el 1° de septiembre al 31 de diciembre de 2099.";
const CURRENT_TITLE = "  período del 1 de Septiembre al 31 de Diciembre de 2099";

// The 2019 table layout: cuotas columns, gross contributions by month of pay, one signed amount per line at the right of
// another table, and nothing beside a line that did not move.
const TABLE_TEXT = [
  "Ésta es la cartola cuatrimestral de su Cuenta Individual de Cesantía del período que comprende desde el 1° de enero al 30 de abril de 2099.",
  "     Saldo inicial al                 Saldo inicial en cuotas            Valor cuota             Saldo inicial en pesos",
  "                   31/12/2098                          100,00               1.000,00                          100.000",
  "",
  "             RUT o razón social empleador             Mes de pago        Mes remuneración           Monto en pesos",
  " EMPRESA UNO SPA                                     Enero     2099       Diciembre     2098                30.000",
  "        Información de rentabilidad anual de los Fondos de Cesantía y Cesantía Solidario",
  "                                                                        Monto total de cotizaciones          30.000",
  "resultado de las inversiones de los Fondos.                             Fondo de Cesantía Solidario          -8.200",
  "                                                                        Pago de beneficios",
  "                                                                        Comisiones cobradas                    -150",
  " Tipo de Fondo                  Últimos 12 meses                        Otros ingresos",
  "                                                                        Ingreso aporte 10% pensión",
  " Fondo de Cesantía (CIC)                    1,00                        Otros egresos",
  " Fondo de Cesantía Solidario (FCS)          1,00                        Egreso aporte 10% pensión",
  "Notas:                                                                  Ganancia del período                  1.350",
  "",
  "     Saldo final al                   Saldo final en cuotas              Valor cuota             Saldo final en pesos",
  "",
  "                   30/04/2099                          121,78               1.010,00                          123.000",
  "",
].join("\n");

describe("AFC cartola layouts", () => {
  it("reads the older wording of the period sentence identically", () => {
    for (const older of [OLDER_TITLE, OLDER_SENTENCE]) {
      const text = CARTOLA_TEXT.replace(CURRENT_TITLE, older);
      expect(text).not.toBe(CARTOLA_TEXT);
      expect(parseAfcCartola(text)).toEqual(parseAfcCartola(CARTOLA_TEXT));
    }
  });

  it("refuses two different periods and a layout it does not know", () => {
    const two = `${CARTOLA_TEXT}comprende desde el 1° de enero al 31 de diciembre de 2099.`;
    expect(() => parseAfcCartola(two)).toThrow(/two different períodos/);
    expect(() => parseAfcCartola("vitest: some other document")).toThrow(/unknown layout/);
  });

  it("reads the 2019 table layout: its balances, and contributions net of the solidarity share, marked as not the credited amount", () => {
    const c = parseAfcCartola(TABLE_TEXT);
    expect(c).toMatchObject({
      period_from_ymd: "2099-01-01",
      saldo_inicial_ymd: "2098-12-31",
      saldo_inicial_clp: 100000,
      saldo_final_ymd: "2099-04-30",
      saldo_final_clp: 123000,
      cotizaciones_clp: 21800,
      ganancia_clp: 1350,
      comisiones_clp: 150,
      uso_cuenta_clp: 0,
      cotizaciones_netas: true,
      detalle: [],
    });
    const sent = unemploymentFundDocumentsKind.payload.parse(unemploymentFundDocumentsPayload(null, [{ ...c, issued_on: "2099-06-04" }]));
    expect(sent.statements[0]).toMatchObject({ contributions_derived: true, issued_on: "2099-06-04", detail: [] });
  });

  it("refuses a table whose lines do not explain the change, or that lacks one of them", () => {
    expect(() => parseAfcCartola(TABLE_TEXT.replace("1.350", "1.351"))).toThrow(/saldo final/);
    expect(() => parseAfcCartola(TABLE_TEXT.replace(/^.*Comisiones cobradas.*$/m, ""))).toThrow(/0 lines «Comisiones cobradas»/);
    expect(() => parseAfcCartola(TABLE_TEXT.replace("121,78", "151,78"))).toThrow(/cuotas × valor cuota/);
  });
});

describe("the staged cartolas", () => {
  it("reads the others when one does not parse, and names it", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vitest-afc-staged-"));
    try {
      const texts: Record<string, string> = { "2019 other.pdf": "vitest: some other document", "2099 new.pdf": CARTOLA_TEXT };
      for (const f of [...Object.keys(texts), "2020 shut.pdf.locked"]) fs.writeFileSync(path.join(dir, f), "");
      const read = readStagedAfcCartolas(dir, (file) => parseAfcCartola(texts[path.basename(file)]!));
      expect(read.files).toEqual(["2099 new.pdf"]);
      expect(read.cartolas).toEqual([parseAfcCartola(CARTOLA_TEXT)]);
      expect(read.unreadable).toEqual([{ file: "2019 other.pdf", error: "afc cartola: unknown layout" }]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("unemployment_fund.documents payload", () => {
  it("carries the mailed cartolas alone, with no certificate", () => {
    const payload = unemploymentFundDocumentsKind.payload.parse(unemploymentFundDocumentsPayload(null, [parseAfcCartola(CARTOLA_TEXT)]));
    expect(payload.certificate).toBeNull();
    expect(payload.statements).toHaveLength(1);
  });

  it("carries both documents as printed", () => {
    const payload = unemploymentFundDocumentsKind.payload.parse(
      unemploymentFundDocumentsPayload(parseAfcCotizacionesCertificate(CERT_TEXT), [parseAfcCartola(CARTOLA_TEXT)])
    );
    expect(payload.certificate?.total).toBe(70000);
    expect(payload.certificate?.legs[0]).toEqual({
      period_month: "2099-01",
      employer_rut: "11.111.111-1",
      employer: "EMPRESA UNO SPA",
      taxable_income: 1000000,
      amount: 6000,
      paid_on: "2099-02-10",
    });
    expect(payload.statements[0]).toMatchObject({ opening: { date: "2099-08-31", balance: 100000 }, closing: { date: "2099-12-31", balance: 87500 }, account_use: 60000 });
  });
});
