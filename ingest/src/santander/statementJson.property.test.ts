import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { decodesOrThrowsOwnError, mutated } from "../test/jsonMutation.js";
import {
  internationalRowToLine,
  nationalHeader,
  nationalRowToLine,
  originCardLast4FromPan,
  parseSantanderFixed,
  parseSantanderStatementBody,
  santanderIsoDate,
  type ParsedSantanderStatement,
  type SantanderInternationalRow,
  type SantanderNationalRow,
} from "./statementJson.js";

// Allowed errors: a plain `Error` naming the statement file or the field. The statement bodies are
// the bank's JSON, staged on disk, so every decoder is fed values of any shape (cast to its input type).

const NATIONAL_ROW = {
  Pan: "250905#420050000",
  NombreComercio: "VITEST SHOP",
  FechaTxs: "2026-07-01",
  MontoTxs: "0000023270",
  NumeroCuotas: "00",
  TotalCuotas: "00",
  MontoCuota: "0000000000",
  TipoCuota: "00",
  TasaCompraCuotas: "0000000",
  CodTxs: "000",
  Ciudad: "SANTIAGO",
  Microfilm: "24073006182025490901358",
  GlosaRubroCom: "TIT",
};
const INTERNATIONAL_ROW = {
  Pan: "250905#420050000",
  NombreComercio: "VITEST CLOUD",
  FechaTxs: "2026-07-04",
  FechaProceso: "2026-07-06",
  MontoOrigen: "00000012331+",
  MontoTransaccion: "00000012331+",
  CodPais: "USA",
  CiudadComercio: null,
  NumeroReferencia: "24692166185401911234374",
  CodTxs: "2000",
};
const RESPUESTA = {
  Cuenta: "0099001122",
  Pan: "250905#420050000",
  FechaFactActual: "2026-07-24",
  FechaVenc: "2026-08-10",
  FechaProxFact: "2026-08-24",
  TotalPagos: "0000100000",
  DeudaTotalFact: "0000123270",
};
const NATIONAL_BODY = {
  DATA: { AS_TIB_WM03_Nacional: { OUTPUT: { RESPUESTA, Matriz: [NATIONAL_ROW, { ...NATIONAL_ROW, CodTxs: "067", MontoTxs: "0000100000" }] } } },
  requestBody: { INPUT: { Cuenta: "0099001122", NumExtracto: "123" } },
};
const INTERNATIONAL_BODY = {
  DATA: { AS_TIB_WM03_Internacional: { OUTPUT: { RESPUESTA: { Cuenta: "0099001122" }, MATRIZDATOS: [INTERNATIONAL_ROW] } } },
  requestBody: { INPUT: { Cuenta: "0099001122", NumExtracto: "123" } },
};

// Known gaps (findings, production code untouched), skipped by the regexes below:
//  - A row of a statement that is `null` (a Matriz or MATRIZDATOS holding null, or a row passed
//    alone) dies with `TypeError: Cannot read properties of null (reading 'CodTxs')` (national) or
//    `(reading 'NombreComercio')` (international). parseSantanderStatementBody re-wraps every
//    error as a plain `Error`, so the class is lost but the engine's message survives
//    («<file>: Cannot read properties of null …»); that is what the regex matches.
const ROW_GAPS = [/Cannot read properties of (null|undefined) \(reading '(CodTxs|NombreComercio)'\)/];

const asNational = (doc: unknown): SantanderNationalRow => doc as SantanderNationalRow;
const asInternational = (doc: unknown): SantanderInternationalRow => doc as SantanderInternationalRow;
const asBody = (doc: unknown): Record<string, unknown> => doc as Record<string, unknown>;

function assertStatement(statement: ParsedSantanderStatement | null): void {
  if (statement === null) return;
  expect(statement.header.account).not.toBe("");
  expect(statement.extracto).toMatch(/^\d+$/);
  for (const line of statement.lines) {
    expect(Number.isFinite(line.amount)).toBe(true);
    expect(line.transaction_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  }
}

describe("Santander statement JSON decoders", () => {
  it("decode the valid synthetic statements (the properties' starting point)", () => {
    expect(parseSantanderStatementBody("a.json", NATIONAL_BODY)?.lines).toHaveLength(2);
    expect(parseSantanderStatementBody("b.json", INTERNATIONAL_BODY)?.lines).toHaveLength(1);
  });

  it("parseSantanderStatementBody decodes, answers null, or throws its own error", () => {
    fc.assert(
      fc.property(fc.oneof(fc.dictionary(fc.string({ maxLength: 8 }), fc.jsonValue()), mutated(NATIONAL_BODY), mutated(INTERNATIONAL_BODY)), (body) =>
        decodesOrThrowsOwnError(() => parseSantanderStatementBody("synthetic.json", asBody(body)), assertStatement, ROW_GAPS)
      )
    );
  });

  it("nationalRowToLine and internationalRowToLine decode or throw their own error", () => {
    fc.assert(
      fc.property(fc.oneof(fc.jsonValue(), mutated(NATIONAL_ROW)), fc.oneof(fc.jsonValue(), mutated(INTERNATIONAL_ROW)), (national, international) => {
        decodesOrThrowsOwnError(() => nationalRowToLine(asNational(national)), (line) => expect(Number.isFinite(line.amount)).toBe(true), ROW_GAPS);
        decodesOrThrowsOwnError(() => internationalRowToLine(asInternational(international)), (line) => expect(Number.isFinite(line.amount)).toBe(true), ROW_GAPS);
      })
    );
  });

  it("nationalHeader decodes or throws its own error", () => {
    fc.assert(
      fc.property(fc.oneof(fc.dictionary(fc.string({ maxLength: 8 }), fc.jsonValue()), mutated(RESPUESTA)), (respuesta) =>
        decodesOrThrowsOwnError(() => nationalHeader(asBody(respuesta)), (header) => {
          for (const n of [header.total_pagos, header.deuda_total]) expect(n === null || Number.isFinite(n)).toBe(true);
        })
      )
    );
  });

  it("the field readers answer a value of their shape or throw their own error", () => {
    fc.assert(
      fc.property(fc.string(), fc.constantFrom<0 | 2>(0, 2), (text, decimals) => {
        decodesOrThrowsOwnError(() => parseSantanderFixed(text, decimals), (n) => expect(Number.isFinite(n)).toBe(true));
        decodesOrThrowsOwnError(() => santanderIsoDate(text), (day) => expect(day === null || /^\d{4}-\d{2}-\d{2}$/.test(day)).toBe(true));
        decodesOrThrowsOwnError(() => originCardLast4FromPan(text), (last4) => expect(last4 === null || /^\d{4}$/.test(last4)).toBe(true));
      })
    );
  });
});
