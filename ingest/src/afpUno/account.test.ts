import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RawReading, storedReadings } from "../rawReadings.js";
import { issuedAt } from "../pensionCertificates/certificatePairs.js";
import {
  ACCOUNT_READING,
  BALANCE_ANSWER,
  balanceEnvelope,
  certificatesEnvelope,
  homeOf,
  isBalanceAnswer,
  keptCertificates,
  MOVEMENTS_ANSWER,
  storedSends,
  type Home,
} from "./account.js";

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "nw-afp-uno-"));
  vi.stubEnv("CFRASER_CSV_DIR", root);
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

const MOVEMENTS = {
  codigo: "0",
  movimientoPortalList: [
    { periodoCotizacion: "203004", codigoMovimiento: "110101", descripcionMovimiento: "Cotizacion", fechaAcreditacion: "20300512", valorMilesMovimiento: "177.040", valorCuotasMovimiento: "1,86" },
  ],
};
const balances = (cuotas: number) => ({
  respuestaTraerDetalleSaldos: {
    cuentaDetalleSaldo: [
      { cuenta: "CCO", fondo: [{ saldo: 177_321, saldoCuota: cuotas, tipo: "A", valorCuota: 95_334.33 }] },
      { cuenta: "CAV", fondo: [{ saldo: 10, saldoCuota: 0.1, tipo: "A", valorCuota: 100 }] },
    ],
  },
});

const READ_AT = "2030-05-13T02:30:00.000Z"; // the evening of the 12th in Chile

function read(iso: string, cuotas = 1.86): RawReading {
  const reading = RawReading.live(ACCOUNT_READING, new Date(iso));
  reading.store(MOVEMENTS_ANSWER, {}, MOVEMENTS);
  reading.store(BALANCE_ANSWER, {}, balances(cuotas));
  return reading;
}
const whole = (reading: RawReading | undefined): Home => {
  const home = reading && homeOf(reading);
  if (!home) throw new Error("no whole reading");
  return home;
};

const CONTRIBUTIONS_TEXT = `                      CERTIFICADO COTIZACIONES
                                                                         Folio de Certificación Nº: 1A2B3C4D5E6F
                                                                                                 12 de mayo de 2030

AFP UNO, certifica que a la fecha, el Sr. : PERSONA DE PRUEBA R.U.T.: 11.111.111-1
OBLIGATORIA    las   siguientes      cotizaciones   correspondientes       al     per íodo   comprendido    entre       05/2029      y
05/2030.
   04-2030    COTIZACION NORMAL           12/05/2030           177.040              1,86     95.334,33   22.222.222-2          A
                                                       Página 1 de 1
`;
const MOVEMENTS_TEXT = `     CERTIFICADO DE MOVIMIENTOS CUENTA
                OBLIGATORIA
                                                                                       Folio de Certificación Nº: 9F8E7D6C5B
                                                                                           Santiago, 12 de Mayo de 2030

AFP UNO, certifica que el afiliado Sr(a). PERSONA DE PRUEBA, RUT
11.111.111-1. Registra en su           CUENTA OBLIGATORIA, los siguientes movimientos,

Período Informado                                            : Desde                05/2029
                                                             : Hasta                05/2030

 04-2030       Abono    110101 Cotizacion Normal                         177.040           1,86   95.334,33   22.222.222-2     A

                                                             Página 1 de 1
`;

describe("the account's envelopes", () => {
  it("are the same from the live answers and from their file", () => {
    const live = read(READ_AT);
    const [stored] = [...storedReadings(ACCOUNT_READING)];
    if (!stored) throw new Error("no file");
    const texts = { contributions: CONTRIBUTIONS_TEXT, movements: MOVEMENTS_TEXT };
    const funds = [{ fund: "A", account_id: null, stated_cuotas: 1.86, ledger_cuotas: 0, certificates_needed: true, history: "full" as const, value_check: null }];
    const [balance, certificates] = [balanceEnvelope(whole(live), live.at), certificatesEnvelope(whole(live), live.at, texts, funds)];
    expect(balanceEnvelope(whole(stored), stored.at)).toEqual(balance);
    expect(certificatesEnvelope(whole(stored), stored.at, texts, funds)).toEqual(certificates);
    expect(balance.payload).toMatchObject({ read_at: READ_AT, holdings: [{ fund: "A", cuotas: 1.86 }], recent_movements: [{ credited_on: "2030-05-12", pesos: 177_040 }] });
    expect(certificates.payload.movements).toMatchObject([{ fund: "A", rows: [{ pesos: 177_040 }] }]);
    expect(certificates.source.ref).toBe("afp-uno-2030-05-13T02-30-00-000Z");
  });

  it("take the last answer that can be read, and name the other accounts with money", () => {
    const reading = RawReading.live(ACCOUNT_READING, new Date(READ_AT));
    reading.store(BALANCE_ANSWER, {}, { respuestaTraerDetalleSaldos: {} });
    expect(homeOf(reading)).toBeNull();
    reading.store(BALANCE_ANSWER, {}, balances(2));
    reading.store(MOVEMENTS_ANSWER, {}, MOVEMENTS);
    reading.store(MOVEMENTS_ANSWER, {}, { codigo: "9", mensaje: "no" });
    expect(homeOf(reading)).toMatchObject({ movements: MOVEMENTS.movimientoPortalList, funds: [{ saldoCuota: 2 }], otherAccounts: ["CAV"] });
  });
});

it("keeps of the portal's «consulta» answers only the one that states the accounts", () => {
  const api = "https://portal.test/api/productos-voluntarios/consulta";
  expect([isBalanceAnswer(`${api}?x=1`, { otra: 1 }), isBalanceAnswer(`${api}-saldos`, balances(1)), isBalanceAnswer(`${api}-perfil`, { correo: "a" }), isBalanceAnswer(`${api}-perfil`, null)]).toEqual([true, true, false, false]);
});

describe("storedSends", () => {
  it("sends each day's certificates with that day's account, then the newest account, and goes on with the ones that have none only after a whole life", () => {
    const certs = path.join(root, "afp-uno-certs");
    fs.mkdirSync(certs);
    for (const day of ["2030-04-10", "2030-05-12"]) for (const name of ["cotizaciones", "movimientos"]) fs.writeFileSync(path.join(certs, `${day}-${name}.pdf`), "");
    read("2030-05-12T12:00:00.000Z", 1);
    read(READ_AT, 1.86);
    read("2030-05-20T02:30:00.000Z", 3);
    const cutShort = RawReading.live(ACCOUNT_READING, new Date("2030-05-21T02:30:00.000Z"));
    cutShort.store(MOVEMENTS_ANSWER, {}, MOVEMENTS);
    const { sends, unread } = storedSends([...storedReadings(ACCOUNT_READING)], { ofDays: keptCertificates(certs) });
    expect(sends.map((s) => [s.home?.funds[0]?.saldoCuota, s.certificates && path.basename(s.certificates.movements)])).toEqual([[1.86, "2030-05-12-movimientos.pdf"], [3, null]]);
    expect(unread).toEqual([]);
    // Certificates alone say nothing of what was held before them, unless they start with the member's first month.
    const alone = (day: string, wholeLife: boolean) => ({ at: issuedAt(day), contributions: "c", movements: "m", wholeLife });
    const planned = (...pairs: ReturnType<typeof alone>[]) => {
      const p = storedSends([...storedReadings(ACCOUNT_READING)], { ofDays: keptCertificates(certs), unread: pairs });
      return [p.sends.map((s) => [s.at.toISOString().slice(0, 10), s.home !== null, s.certificates?.whole ?? null]), p.unread];
    };
    expect(planned(alone("2030-04-10", false))).toEqual([[["2030-05-13", true, false], ["2030-05-20", true, null]], ["2030-04-10"]]);
    expect(planned(alone("2030-05-16", false), alone("2030-04-10", true), alone("2030-02-10", true), alone("2030-03-10", false))).toEqual([
      [["2030-04-10", false, true], ["2030-05-13", true, false], ["2030-05-16", false, false], ["2030-05-20", true, null]],
      [],
    ]);
    fs.rmSync(path.join(certs, "2030-04-10-movimientos.pdf"));
    expect(() => keptCertificates(certs)).toThrow(/2030-04-10-movimientos\.pdf/);
  });
});
