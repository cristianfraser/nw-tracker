import { describe, expect, it } from "vitest";
import { mimeBodyToText } from "../email/mime.js";
import { santanderMailKind } from "../email/santanderDocs.js";
import { decodeSantanderTermDepositReceipt } from "./santanderReceiptMail.js";

// Synthetic values throughout, in the bank's layouts.
const REQUEST = {
  subject: "Comprobante solicitud de inversión DAP",
  text:
    "Comprobante solicitud depósito a plazo fijo\n\n| Nº0-999-00-00000-1 |\n|---|\n| Cuenta a Cargo | 0 000 00 00000 0 |\n| Nombre | ANA ROJAS |\n| Rut | 11.111.111-1 |\n" +
    "| Tipo depósito | Renovable |\n| Moneda | CLP |\n| Plazo en dias | 14 |\n| Monto invertido | $2.000.000 |\n| Monto a cobrar | $ 2.002.500 |\n| Ganancia | $ 2.500 |\n" +
    "| Fecha de alta | 22/11/2030 |\n| Fecha vencimiento | 06/12/2030 |\n| Tasa de interés plazo solicitado | 0,13% |",
};
const TAKEN = {
  subject: "Toma de Dep&oacute;sito a Plazo",
  text:
    "Comprobante Depósito a Plazo NÂº depósito : 099900000002 Cuenta de cargo : Cuenta Corriente Tipo de depósito : Depósito a plazo renovable en pesos " +
    "Tipo de reajuste/divisa : Pesos Plazo en días : 30 Monto invertido ($): : 1.200.000 Monto a cobrar ($): : 1.207.000 Intereses a ganar ($): : 7.000 " +
    "Fecha inversión: : viernes 4 de octubre de 2030 Fecha vencimiento: : lunes 4 de noviembre de 2030",
};
const PAID = {
  subject: "Comprobante de Cobro.",
  text:
    "Comprobante de Cobro de Depósito a Plazo Nº depósito : 099900000002 Cuenta de abono : Cuenta Corriente Tipo de depósito : Depósito a plazo renovable en pesos " +
    "Plazo en días : 30 Monto invertido ($): : 1.207.000 Monto cobrado ($): : 1.215.000 Intereses ganados ($): : 7.500 " +
    "Fecha inversión: : lunes 4 de noviembre de 2030 Fecha cobro: : sábado 7 de diciembre de 2030",
};

describe("decodeSantanderTermDepositReceipt", () => {
  it("reads the investment request, its number without the dashes", () => {
    expect(decodeSantanderTermDepositReceipt(REQUEST)).toEqual({
      bank: "santander", deposit_number: "099900000001", event: "opened", currency: "clp",
      principal: 2_000_000, payout: 2_002_500, start_on: "2030-11-22", end_on: "2030-12-06", renewable: true,
    });
    expect(decodeSantanderTermDepositReceipt({ ...REQUEST, text: REQUEST.text.replace("Renovable", "Fijo") })?.renewable).toBe(false);
  });

  it("reads the older receipt, whose subject carries an HTML entity", () => {
    expect(decodeSantanderTermDepositReceipt(TAKEN)).toMatchObject({
      deposit_number: "099900000002", event: "opened", principal: 1_200_000, payout: 1_207_000, start_on: "2030-10-04", end_on: "2030-11-04", renewable: true,
    });
  });

  it("reads a payout by its two amounts, not the interest it prints", () => {
    expect(decodeSantanderTermDepositReceipt(PAID)).toMatchObject({
      deposit_number: "099900000002", event: "collected", principal: 1_207_000, payout: 1_215_000, start_on: "2030-11-04", end_on: "2030-12-07",
    });
  });

  it("reads the archive's rendering of an HTML mail", () => {
    const cells = REQUEST.text.split("\n").filter((l) => l.startsWith("| ")).map((l) => `<tr>${l.slice(2, -2).split(" | ").map((c) => `<td>${c}</td>`).join("")}</tr>`);
    const html = `<html><body><h1>Comprobante</h1><table>${cells.join("")}</table></body></html>`.replace("Nº", "N&ordm; ").replace(/ó/g, "&oacute;");
    expect(decodeSantanderTermDepositReceipt({ subject: REQUEST.subject, text: mimeBodyToText(html, 8000) })).toEqual(decodeSantanderTermDepositReceipt(REQUEST));
  });

  it("leaves other mails alone, a payout receipt of another product included", () => {
    expect(decodeSantanderTermDepositReceipt({ subject: "Comprobante Transferencia de fondos", text: PAID.text })).toBeNull();
    expect(decodeSantanderTermDepositReceipt({ subject: PAID.subject, text: "Comprobante de cobro de un servicio" })).toBeNull();
    for (const m of [REQUEST, TAKEN, PAID]) expect(santanderMailKind(m.subject)).toBeNull();
  });

  it("throws, naming what is missing, on a receipt it cannot read or in another currency", () => {
    expect(() => decodeSantanderTermDepositReceipt({ ...PAID, text: PAID.text.replace("Monto cobrado", "Monto") })).toThrow(/payout/);
    expect(() => decodeSantanderTermDepositReceipt({ ...REQUEST, text: REQUEST.text.replace("CLP", "USD") })).toThrow(/usd/);
  });
});
