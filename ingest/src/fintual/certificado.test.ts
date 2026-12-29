import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fundAccountTransactionsKind } from "nw-tracker-contracts";
import { fundAccountTransactionsPayload, missingCertificadoNotices } from "./certificado.js";
import { parseFintualCertMoneyCell } from "./certificadoFile.js";

const HEADER =
  "Fecha,Hora,Id Inversión,Nombre Inversión,Nombre Fondo,Serie Fondo,Aporte Cuotas,Rescate Cuotas,Valor Cuota,Saldo Cuotas Final Dia,Aporte Pesos Chilenos,Rescate Pesos Chilenos,Medio,Saldo Pesos Chilenos Final Dia";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function csv(lines: string[]): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "vitest-fintual-cert-"));
  dirs.push(d);
  const file = path.join(d, "fintual-certificado-de-transacciones.csv");
  fs.writeFileSync(file, [HEADER, ...lines].join("\n"));
  return file;
}

describe("fintual certificado → fund_account.transactions", () => {
  it("sends the rows that move pesos or cuotas, as printed, and leaves the daily balance rows out", () => {
    const file = csv([
      '07/06/2026,12:00:00,9000101, Reserva,Very Conservative Streep,A,0,0,"1.001,0000","4.000,0000",0,0,"",$4.004.000',
      '14/05/2026,12:00:00,9000101, Reserva,Very Conservative Streep,A,"1.234,5000",0,"1.000,0000","5.234,5000",$1.234.500,0,Transferencia electronica,$5.234.500',
      '15/05/2026,12:00:00,2000001,APV A,Risky Norris,APV,0,"10,5",,"1,0",0,$40.000,,$1',
    ]);
    const payload = fundAccountTransactionsKind.payload.parse(fundAccountTransactionsPayload(file, { maxMonth: null }));
    expect(payload).toMatchObject({ provider: "fintual", document: "fintual-certificado-de-transacciones.csv", max_month: null });
    expect(payload.transactions).toEqual([
      {
        date: "2026-05-14",
        investment: { id: "9000101", name: "Reserva" },
        medio: "Transferencia electronica",
        clp_in: 1_234_500,
        clp_out: 0,
        units_in: 1234.5,
        units_out: 0,
        unit_value: 1000,
      },
      {
        date: "2026-05-15",
        investment: { id: "2000001", name: "APV A" },
        medio: null,
        clp_in: 0,
        clp_out: 40_000,
        units_in: 0,
        units_out: 10.5,
        unit_value: null,
      },
    ]);
  });

  it("reads Chilean money cells, a parenthesised one as negative", () => {
    expect(parseFintualCertMoneyCell("$5.234.500")).toBe(5_234_500);
    expect(parseFintualCertMoneyCell("1.000,1234")).toBe(1000.1234);
    expect(parseFintualCertMoneyCell("($1.000)")).toBe(-1000);
    expect(parseFintualCertMoneyCell("")).toBeNull();
  });
});

describe("missingCertificadoNotices", () => {
  it("asks for the certificado while mails name goals and none is on file", () => {
    const investment = { kind: "goal_investment", goal_name: null } as const;
    expect(missingCertificadoNotices(false, [investment])).toEqual([{ subject: "fintual", text: expect.stringMatching(/Ask for it in Fintual's app/), facts: ["certificado"] }]);
    expect(missingCertificadoNotices(false, [{ kind: "withdrawal_paid", goal_name: "Vitest Casa" }])).toHaveLength(1);
    expect(missingCertificadoNotices(true, [investment])).toEqual([]);
    expect(missingCertificadoNotices(false, [{ kind: "withdrawal_paid", goal_name: null }, { kind: "buy", goal_name: null }])).toEqual([]);
  });
});
