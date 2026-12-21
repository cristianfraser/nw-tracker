import { describe, expect, it } from "vitest";
import { parseChileanNumber } from "nw-tracker-contracts";
import { mailLeaks, mailPrivacyTerms, scrubBrokerMail, type MailText } from "./mailScrub.js";

// A synthetic sale mail in the shape of the broker's template (invented person, fund and figures).
const SALE: MailText = {
  subject: "Vendiste 12,5 acciones de Vitest Corp",
  snippet:
    "Hola Zacarías, vendiste 12,5 acciones de Vitest Corp el 07 de marzo de 2031 a las 10:42 hrs. Cantidad de acciones 12,5 Precio por acción US $ 80,00 Total US $ 1.000,00 Comisión US $ 0,00 Recibiste US $ 1.000,00 en tu billetera. Orden 4417-2209.",
};

const NAMES = ["Vitest Corp", "Zacarías Quispe"];

function amountAfter(text: string, label: string): number {
  const m = new RegExp(`${label}\\s+US \\$ ([\\d.,]+)`).exec(text);
  if (m?.[1] == null) throw new Error(`no ${label} in «${text}»`);
  return parseChileanNumber(m[1]);
}

describe("scrubBrokerMail", () => {
  const out = scrubBrokerMail(SALE, 7);
  const snippet = out.snippet ?? "";

  it("keeps the template's words and replaces names, figures, dates and codes", () => {
    expect(out.subject).toMatch(/^Vendiste [\d.,]+ acciones de [A-Z][a-z]+ [A-Z][a-z]+$/);
    for (const kept of ["Cantidad de acciones", "Precio por acción", "Total US $", "Comisión US $ 0,00", "Recibiste US $", "en tu billetera"]) expect(snippet).toContain(kept);
    expect(mailLeaks(SALE, out, NAMES)).toEqual([]);
    expect(snippet).not.toContain("2031");
    expect(snippet).not.toContain("4417");
  });

  it("names one thing alike in subject and preview, and keeps the template's arithmetic", () => {
    const fund = /acciones de (\S+ \S+)$/.exec(out.subject)?.[1];
    expect(snippet).toContain(`acciones de ${fund ?? "?"} el`);
    const shares = parseChileanNumber(/Cantidad de acciones ([\d.,]+)/.exec(snippet)?.[1] ?? "");
    const price = amountAfter(snippet, "acción");
    const total = amountAfter(snippet, "Total");
    expect(Math.abs(shares * price - total)).toBeLessThan(0.05 * total);
    expect(amountAfter(snippet, "Recibiste")).toBe(total);
  });

  it("is the same copy under one seed and another copy under another", () => {
    expect(scrubBrokerMail(SALE, 7)).toEqual(out);
    expect(scrubBrokerMail(SALE, 8)).not.toEqual(out);
  });

  it("draws every figure fresh: two mails that differ only in their amounts give one copy", () => {
    const other: MailText = {
      subject: SALE.subject.replace("12,5", "47,5"),
      snippet: (SALE.snippet ?? "").replaceAll("12,5", "47,5").replace("80,00", "42,00").replaceAll("1.000,00", "1.995,00"),
    };
    expect(scrubBrokerMail(other, 7)).toEqual(out);
  });

  it("replaces a ticker-shaped capital even when it is a word of the vocabulary", () => {
    const racional: MailText = { subject: "Vendiste Zeta Holdings (NOW) por US$ 1.234,56", snippet: null };
    const copy = scrubBrokerMail(racional, 3);
    expect(copy.subject).not.toContain("NOW");
    expect(copy.subject).toMatch(/^Vendiste \S+ \S+ \([A-Z]{3}\) por US\$ [\d.,]+$/);
    expect(mailLeaks(racional, copy, [])).toEqual([]);
    expect(mailPrivacyTerms(racional, []).symbols).toEqual(["NOW"]);
  });

  it("leaks nothing under any of many seeds", () => {
    for (let seed = 1; seed <= 300; seed++) expect(mailLeaks(SALE, scrubBrokerMail(SALE, seed), NAMES), `seed ${seed}`).toEqual([]);
  });

  it("keeps a missing preview missing", () => {
    expect(scrubBrokerMail({ subject: "Vendiste 3 acciones de Vitest Corp", snippet: null }, 1).snippet).toBeNull();
  });
});

describe("mailLeaks and mailPrivacyTerms", () => {
  it("name what of the real mail a copy still holds, by kind only", () => {
    const leaky: MailText = { subject: "Vendiste 12,5 acciones de Vitest Corp", snippet: "Total US $ 1.000,00" };
    expect(mailLeaks(SALE, leaky, NAMES).sort()).toEqual(["a number of the real mail", "a word of the real mail", "an account, instrument or ticker name"]);
  });

  it("list the real mail's figures, words and names for the patch scan", () => {
    const terms = mailPrivacyTerms(SALE, NAMES);
    expect(terms.figures).toEqual(expect.arrayContaining(["1.000,00", "100000", "4417", "2209"]));
    expect(terms.texts).toEqual(expect.arrayContaining(["zacarías", "zacarias", "vitest", "Vitest Corp"]));
    expect(terms.texts).not.toContain("acciones");
    expect(terms.figures).not.toContain("000");
    expect(terms.figures).not.toContain("2031");
  });
});
