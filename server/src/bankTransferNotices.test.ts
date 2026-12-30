import { describe, expect, it } from "vitest";
import type { TransferNotice } from "nw-tracker-contracts";
import { matchTransferNotices, type LegOnFile, type StatedAsTransfer, type TransferCandidateLeg } from "./bankTransferNotices.js";

const CORRIENTE = 1;
const VISTA = 2;
const FUND = 9;
const tracked = new Map([
  ["11111", CORRIENTE],
  ["22222", VISTA],
]);
const party = (account_number: string | null, name: string | null = null) => ({
  name, rut: null, bank: null, account_type: null, account_number, email: null,
});
let seq = 0;
function notice(kind: TransferNotice["kind"], sent: string, amount: number, from: string | null, to: string | null, name?: string): TransferNotice {
  return {
    message_id: `m${++seq}`, sent_at_chile: sent, subject: "Transferencia", kind, date: sent.slice(0, 10), amount,
    from: party(from), to: party(to, name ?? null), comment: null, scheduled: false,
  };
}
const leg = (movement_id: number, account_id: number, day: string, amount: number, other: number | null = null): TransferCandidateLeg => ({
  movement_id, account_id, other_account_id: other, position: 0, day, amount,
});

const onFile = (text: string | null, paired_with: string | null = null): LegOnFile => ({ text, written_from: null, paired_with });

describe("matchTransferNotices", () => {
  it("pairs an outgoing mail with the debit posted within the window, not a transfer between own accounts", () => {
    const legs = [leg(1, VISTA, "2036-07-01", -700000, CORRIENTE), leg(1, CORRIENTE, "2036-07-01", 700000, VISTA), leg(2, VISTA, "2036-07-01", -700000, FUND)];
    const out = notice("outgoing", "2036-06-30 23:20", 700000, "22222", "917", "FONDO");
    const own = notice("between_own_products", "2036-07-01 14:14", 700000, "22222", "11111");
    const r = matchTransferNotices([own, out], tracked, legs);
    expect(r.pairs).toEqual([
      { message_id: out.message_id, movement_id: 2, account_id: VISTA },
      { message_id: own.message_id, movement_id: 1, account_id: VISTA },
      { message_id: own.message_id, movement_id: 1, account_id: CORRIENTE },
    ]);
  });

  it("pairs each bank row once: the second mail of one transfer and the schedule notice find nothing", () => {
    const legs = [leg(5, CORRIENTE, "2036-03-02", -600000)];
    const scheduled = notice("schedule_created", "2036-03-01 20:00", 600000, "11111", "333");
    const ran = notice("outgoing", "2036-03-02 10:00", 600000, "11111", "333");
    const echo = notice("incoming", "2036-03-02 10:00", 600000, null, "444");
    const r = matchTransferNotices([scheduled, ran, echo], tracked, legs);
    expect(r.pairs).toEqual([{ message_id: ran.message_id, movement_id: 5, account_id: CORRIENTE }]);
    expect(Object.values(r.unpaired).reduce((a, b) => a + b, 0)).toBe(2);
  });

  it("pairs same-day twins in order and reports a tie between different rows", () => {
    const twins = [leg(10, CORRIENTE, "2036-05-04", -60000), leg(11, CORRIENTE, "2036-05-04", -60000)];
    const a = notice("outgoing", "2036-05-04 10:00", 60000, "11111", "555");
    const b = notice("outgoing", "2036-05-04 11:00", 60000, "11111", "555");
    expect(matchTransferNotices([a, b], tracked, twins).pairs.map((p) => p.movement_id)).toEqual([10, 11]);

    const different = [leg(20, CORRIENTE, "2036-05-04", -60000, 10), leg(21, CORRIENTE, "2036-05-04", -60000, FUND)];
    const r = matchTransferNotices([notice("outgoing", "2036-05-04 10:00", 60000, "11111", "555")], tracked, different);
    expect(r.pairs).toEqual([]);
    expect(r.ambiguous).toHaveLength(1);
  });

  it("leaves a line not printed as a transfer aside only while a row known to be one fits", () => {
    const [first, second] = [leg(40, CORRIENTE, "2036-06-02", -80000), leg(41, CORRIENTE, "2036-06-04", -80000)];
    const mail = notice("outgoing", "2036-06-02 10:00", 80000, "11111", "555");
    const pairedWith = (...stated: StatedAsTransfer[]) =>
      matchTransferNotices([mail], tracked, [first, second].slice(0, stated.length), undefined, undefined, (l) => stated[l.movement_id - 40]!).pairs.map((p) => p.movement_id);
    expect(pairedWith("other", "transfer")).toEqual([41]);
    expect(pairedWith("other")).toEqual([40]);
    // A row nothing is known of is no better than a line whose print no rule knows.
    expect(pairedWith("other", null)).toEqual([40]);
    expect(pairedWith("transfer", "transfer")).toEqual([40]);
  });

  it("of a day's lines of the same pesos takes the one that prints the mail's counterpart, whichever was imported first", () => {
    const mail = notice("incoming", "2036-08-03 10:00", 90000, null, "11111");
    mail.from = { ...mail.from, name: "Ana María Prueba Demo" };
    const prints = { hers: "Transf a PRUEBA DEMO ANA", his: "Transf a EJEMPLO SOTO LUIS", nobody: "Transf. Internet" };
    const pairedWith = (first: keyof typeof prints, second: keyof typeof prints) => {
      const lines = [first, second];
      const legs = lines.map((_, i) => leg(50 + i, CORRIENTE, "2036-08-03", 90000));
      const r = matchTransferNotices([mail], tracked, legs, undefined, undefined, undefined, undefined, (l) => onFile(prints[lines[l.movement_id - 50]!]));
      return r.pairs.map((p) => lines[p.movement_id - 50]);
    };
    for (const other of ["his", "nobody"] as const) {
      expect(pairedWith("hers", other)).toEqual(["hers"]);
      expect(pairedWith(other, "hers")).toEqual(["hers"]);
    }
    expect(pairedWith("his", "nobody")).toEqual(["nobody"]);

    // A RUT both state decides before the name: a namesake's line is not hers.
    mail.from.rut = "11.111.111-1";
    Object.assign(prints, { hers: "0111111111 Transf.", his: "0222222222 Transf. PRUEBA DEMO ANA" });
    expect(pairedWith("his", "hers")).toEqual(["hers"]);
  });

  it("takes a day's lines with nothing to tell them apart in the statement's order, whichever was imported first", () => {
    const mail = notice("incoming", "2036-08-03 10:00", 90000, null, "11111");
    const legs = [{ ...leg(60, CORRIENTE, "2036-08-03", 90000), position: 7 }, { ...leg(61, CORRIENTE, "2036-08-03", 90000), position: 3 }];
    expect(matchTransferNotices([mail], tracked, legs).pairs.map((p) => p.movement_id)).toEqual([61]);
  });

  it("of a day's lines with different texts that name nobody of the mail chooses none, and keeps a mail on the one it was on", () => {
    const mail = notice("outgoing", "2036-08-03 10:00", 90000, "11111", "555", "Ana Prueba Demo");
    const legs = [leg(70, CORRIENTE, "2036-08-04", -90000), leg(71, CORRIENTE, "2036-08-04", -90000)];
    const match = (texts: readonly string[], pairedOn?: number) =>
      matchTransferNotices([mail], tracked, legs, undefined, undefined, undefined, undefined, (l) => onFile(texts[l.movement_id - 70]!, l.movement_id === pairedOn ? mail.message_id : null));
    for (const texts of [["Transf. Internet a otro Bancos", "Traspaso a Cuenta de Otro Banc"], ["Transf a EJEMPLO SOTO LUIS", "Transf a MODELO RUIZ EVA"]]) {
      expect(match(texts)).toMatchObject({ pairs: [], ambiguous: [expect.stringContaining("70, 71")] });
      expect(match(texts, 71).pairs.map((p) => p.movement_id)).toEqual([71]);
    }
    // Two relatives share the surnames, a joining word or a company's form is nobody's name, one shared name is not a person.
    for (const texts of [
      ["Transf a PRUEBA DEMO LUIS", "Transf a PRUEBA DEMO EVA"],
      ["Transf a EJEMPLO SOTO LUIS", "Transf a ANA MODELO RUIZ"],
    ]) {
      expect(match(texts)).toMatchObject({ pairs: [], ambiguous: [expect.stringContaining("70, 71")] });
      expect(match(texts, 71).pairs.map((p) => p.movement_id)).toEqual([71]);
    }
    mail.to = { ...mail.to, name: "Comercial de la Prueba SpA" };
    expect(match(["Transf a MODELO SOTO LUIS", "Transf a EJEMPLO DE LA RUIZ SPA"])).toMatchObject({ pairs: [], ambiguous: [expect.stringContaining("70, 71")] });
    mail.to = { ...mail.to, name: "Ana Prueba Demo" };
    // One text twice: either line says the same of the mail.
    expect(match(["Transf. Internet a otro Bancos", "Transf. Internet a otro Bancos"]).pairs.map((p) => p.movement_id)).toEqual([70]);
  });

  it("leaves a mail from before the account's first bank row unpaired as history, not as a missing row", () => {
    const r = matchTransferNotices([notice("incoming", "2030-01-01 10:00", 5000, null, "11111")], tracked, [leg(1, CORRIENTE, "2036-01-01", 1)]);
    expect(r.unpaired).toEqual({ "before the account's bank history": 1 });
  });
});

describe("matchTransferNotices with known counterparties", () => {
  it("pairs a mail to the fund manager with the transfer into the fund, and a third-party payment with the plain debit", () => {
    const legs = [leg(30, CORRIENTE, "2036-04-01", -600000, FUND), leg(31, CORRIENTE, "2036-04-01", -600000)];
    const fund = notice("outgoing", "2036-03-31 21:34", 600000, "11111", "777", "FONDO");
    fund.to.rut = "76.000.000-1";
    const rent = notice("outgoing", "2036-03-31 22:00", 600000, "11111", "888", "ARRIENDO");
    const counterparties = { byRut: new Map([["760000001", new Set([FUND])]]), byNumber: new Map() };
    const r = matchTransferNotices([rent, fund], tracked, legs, counterparties);
    expect(Object.fromEntries(r.pairs.map((p) => [p.message_id, p.movement_id]))).toEqual({ [fund.message_id]: 30, [rent.message_id]: 31 });
  });
});
