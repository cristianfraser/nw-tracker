import { describe, expect, it } from "vitest";
import { pageReadNotices } from "../pageReads.js";
import { santanderHomePageReads, santanderHomeProductBoxes } from "./homePageRead.js";

// The home page's product boxes as the bank renders them (shape of the saved page of 2026-12-11), invented values.
const amount = (label: string, unit: string): string =>
  `<p class="amount-pipe-4" aria-label="${label} ${unit}"><span class="divisa" aria-hidden="true"> $</span>${label}</p>`;
const account = (name: string, number: string, available: string, creditLine?: string): string =>
  `<div fxlayout="row wrap" matripple="" class="mat-ripple box-product ng-star-inserted" style="display: flex;">` +
  `<div fxflex="35" role="button" class="datos"><p>${name}</p><p>${number}</p></div>` +
  `<div fxflex="" role="button" class="monto1"><p>Disponible</p><span class="ng-star-inserted">${amount(available, "pesos chilenos")}</span></div>` +
  (creditLine ? `<div class="monto2 ng-star-inserted"><p fxflex.xs="50">Línea de Crédito</p><span>${amount(creditLine, "pesos chilenos")}</span></div>` : "") +
  `<div class="menu-popup"><div class="body-small">Movimientos</div></div></div>`;
const card = (name: string, last4: string, clp: string, usd: string): string =>
  `<div fxlayout="row wrap" role="button" class="mat-ripple box-product ng-star-inserted">` +
  `<div class="datos ng-star-inserted"><p>${name}</p><div fxlayout="row"><img src="x.svg" alt="visa"><p> * ${last4} </p></div></div>` +
  `<div fxflex="" class="monto1 ng-star-inserted"><p>Disponible</p><span>${amount(clp, "pesos chilenos")}${amount(usd, "dólares")}</span></div>` +
  `<div fxflex="" fxhide.xs="" class="monto2 ng-star-inserted"><p>Disponible</p><span>${amount(usd, "dólares")}</span></div></div>`;

const PAGE =
  `<html><body><div class="box-title">Pide tu crédito por $10.000.000</div>` +
  account("Cuenta Corriente", "0 000 11 22333 4", "150.000", "20.000") +
  account("Cuenta Vista", "0 000 55 66777 8", "0") +
  card("CARD ONE", "0001", "1.500.000", "2.345,67") +
  `</body></html>`;

const API = {
  cards: [
    { card_last4: "0001", currency: "clp", available: 1_500_000 },
    { card_last4: "0001", currency: "usd", available: 2345.67 },
  ],
  accounts: [
    { number: "000011223334", currency: "clp", balance: 150_000 },
    { number: "000055667778", currency: "clp", balance: 0 },
    { number: "005100000009", currency: "usd", balance: 12.5 },
  ],
};

describe("Santander home page read", () => {
  it("reads each product box: its account digits or card ending, and the first «Disponible» amounts", () => {
    expect(santanderHomeProductBoxes(PAGE)).toEqual([
      { accountDigits: "000011223334", cardLast4: null, available: [{ currency: "clp", printed: "150.000" }] },
      { accountDigits: "000055667778", cardLast4: null, available: [{ currency: "clp", printed: "0" }] },
      { accountDigits: null, cardLast4: "0001", available: [{ currency: "clp", printed: "1.500.000" }, { currency: "usd", printed: "2.345,67" }] },
    ]);
  });

  it("holds every figure of the summary against the page; one the page does not print is not found", () => {
    const reads = santanderHomePageReads(PAGE, API);
    expect(reads.map((r) => [r.figure, r.page.status, r.agrees])).toEqual([
      ["card ·0001 clp available", "read", true],
      ["card ·0001 usd available", "read", true],
      ["account ·3334 clp available", "read", true],
      ["account ·7778 clp available", "read", true],
      ["account ·0009 usd available", "not_found", null],
    ]);
    expect(pageReadNotices("Santander", reads)).toEqual([]);
  });

  it("a figure that differs, and one the page shows with no API answer, are notices", () => {
    const differs = santanderHomePageReads(PAGE, { cards: [{ card_last4: "0001", currency: "clp", available: 1_400_000 }], accounts: [] });
    expect(differs[0]).toMatchObject({ figure: "card ·0001 clp available", api: 1_400_000, agrees: false });
    expect(differs.filter((r) => r.api === "missing").map((r) => r.figure)).toEqual([
      "account ·3334 clp available",
      "account ·7778 clp available",
      "card ·0001 usd available",
    ]);

    const noAnswer = santanderHomePageReads(PAGE, null);
    expect(noAnswer).toHaveLength(4);
    expect(noAnswer.every((r) => r.api === "missing" && r.page.status === "read")).toBe(true);
    expect(pageReadNotices("Santander", noAnswer)).toHaveLength(4);
  });

  it("a page without boxes reads nothing, and an amount in another shape is unreadable, never a number", () => {
    expect(santanderHomePageReads("<html><body>Ingresa a tu banco</body></html>", API).every((r) => r.page.status === "not_found")).toBe(true);
    const hidden = santanderHomePageReads(account("Cuenta Corriente", "0 000 11 22333 4", "••••"), { cards: [], accounts: API.accounts.slice(0, 1) });
    expect(hidden[0]?.page).toEqual({ status: "unreadable", printed: "••••" });
  });
});
