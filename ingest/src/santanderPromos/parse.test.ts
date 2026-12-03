import { describe, expect, it } from "vitest";
import { nearestYear, pageText, parsePromoPage, parsePromoText, promoEnded, PromoParseError } from "./parse.js";

/** A page's text long enough to pass the wall check, around the sentences under test. */
const FILLER = "Banco Santander Personas Tarjetas Promociones. Conoce los beneficios de tu tarjeta de crédito y las condiciones de cada campaña. ".repeat(5);
const page = (...sentences: string[]) => `${FILLER}${sentences.join(" ")} ${FILLER}`;

describe("parsePromoText", () => {
  it("reads «válido del 05 al 07 de octubre de 2026»", () => {
    const p = parsePromoText(page("3 CUOTAS SIN INTERÉS EN TODO", "Promoción válido del 05 al 07 de octubre de 2026."), "2026-10-05");
    expect(p).toEqual({
      title: "3 CUOTAS SIN INTERÉS EN TODO",
      installments: 3,
      valid_from: "2026-10-05",
      valid_until: "2026-10-07",
      raw_text: "válido del 05 al 07 de octubre de 2026",
    });
  });

  it("reads a range across two months with «entre … y el …» and no year", () => {
    const p = parsePromoText(page("6 cuotas sin interés en todo.", "Oferta válida entre el 30 de septiembre y el 2 de octubre."), "2026-09-30");
    expect(p).toMatchObject({ installments: 6, valid_from: "2026-09-30", valid_until: "2026-10-02" });
  });

  it("reads «válido hasta el 31 de agosto de 2026» as an end with no start", () => {
    const p = parsePromoText(page("3 cuotas sin interés en todo", "válido hasta el 31 de agosto de 2026"), "2026-08-10");
    expect(p).toMatchObject({ valid_from: null, valid_until: "2026-08-31" });
  });

  it("accepts «setiembre», number words and capitals", () => {
    const p = parsePromoText(page("TRES CUOTAS SIN INTERÉS en todo", "VÁLIDO DEL 1 AL 3 DE SETIEMBRE DE 2026"), "2026-09-01");
    expect(p).toMatchObject({ installments: 3, valid_from: "2026-09-01", valid_until: "2026-09-03" });
  });

  it("is the promo whatever follows the count (the address says «en todo»)", () => {
    expect(parsePromoText(page("12 cuotas sin intereses", "válido hasta el 5 de enero de 2027"), "2026-12-30")).toMatchObject({ installments: 12 });
  });

  it("prefers the «en todo» wording over another offer named before it", () => {
    const p = parsePromoText(page("10 cuotas sin interés en educación", "3 cuotas sin interés en todo", "válido del 5 al 7 de octubre de 2026"), "2026-10-05");
    expect(p).toMatchObject({ installments: 3, title: "3 cuotas sin interés en todo" });
  });

  it("names no promo when the text names no cuotas sin interés", () => {
    expect(parsePromoText(page("Compra con tu tarjeta y acumula puntos."), "2026-10-01")).toBeNull();
  });

  it("infers a missing year across New Year from the end date, in both directions", () => {
    const text = page("3 cuotas sin interés en todo", "válido del 28 de diciembre al 3 de enero");
    expect(parsePromoText(text, "2026-12-29")).toMatchObject({ valid_from: "2026-12-28", valid_until: "2027-01-03" });
    expect(parsePromoText(text, "2027-01-02")).toMatchObject({ valid_from: "2026-12-28", valid_until: "2027-01-03" });
    const single = page("3 cuotas sin interés en todo", "válido hasta el 3 de enero");
    expect(parsePromoText(single, "2026-12-29")?.valid_until).toBe("2027-01-03");
    expect(parsePromoText(single, "2027-01-20")?.valid_until).toBe("2027-01-03");
  });

  it("does not turn a lingering ended promo into a year-long one", () => {
    const text = page("3 cuotas sin interés en todo", "válido hasta el 11 de octubre");
    const p = parsePromoText(text, "2026-11-20")!;
    expect(p.valid_until).toBe("2026-10-11");
    expect(promoEnded(p, "2026-11-20")).toBe(true);
    expect(promoEnded(p, "2026-10-11")).toBe(false);
  });

  it("throws on a bot wall: little text, or no bank", () => {
    expect(() => parsePromoText("Access Denied. Santander", "2026-10-01")).toThrow(PromoParseError);
    expect(() => parsePromoText("Access Denied ".repeat(100), "2026-10-01")).toThrow(/does not look like the bank's/);
  });

  it("throws on a promo with no readable date", () => {
    expect(() => parsePromoText(page("3 cuotas sin interés en todo", "Aprovecha pronto."), "2026-10-01")).toThrow(/no validity date/);
  });

  it("throws on an unknown month, an impossible day and a range that ends before it starts", () => {
    expect(() => parsePromoText(page("3 cuotas sin interés en todo", "válido hasta el 5 de brumario de 2026"), "2026-10-01")).toThrow(/unknown month/);
    expect(() => parsePromoText(page("3 cuotas sin interés en todo", "válido hasta el 31 de febrero de 2026"), "2026-02-01")).toThrow(/not a calendar day/);
    expect(() => parsePromoText(page("3 cuotas sin interés en todo", "válido del 09 al 07 de octubre de 2026"), "2026-10-01")).toThrow(/start after end/);
  });
});

describe("nearestYear", () => {
  it("picks the year whose date is nearest the read day, within six months", () => {
    expect(nearestYear(10, 11, "2026-11-20")).toBe(2026);
    expect(nearestYear(1, 3, "2026-11-20")).toBe(2027);
    expect(nearestYear(11, 30, "2027-01-05")).toBe(2026);
    expect(nearestYear(9, 1, "2026-01-10")).toBe(2025);
  });

  it("skips a 29 February that does not exist", () => {
    expect(nearestYear(2, 29, "2027-03-01")).toBe(2028);
  });
});

describe("parsePromoPage", () => {
  const html = `<!doctype html><html><head><title>Santander</title><style>.x{content:"3 cuotas sin interés"}</style>
    <script>var t = "válido hasta el 1 de enero de 2000";</script></head>
    <body><nav>Personas Empresas</nav><h1>3 CUOTAS SIN INTER&Eacute;S EN <b>TODO</b></h1>
    <p>Promoci&oacute;n&nbsp;v&aacute;lida del <span>05</span> al 07 de octubre de 2026 para compras con tarjetas de cr&eacute;dito Santander.</p>
    <noscript>3 cuotas sin interés</noscript><p>${"Banco Santander, beneficios y condiciones. ".repeat(15)}</p></body></html>`;

  it("reads a small synthetic page: markup, entities, scripts and styles aside", () => {
    expect(pageText(html)).not.toContain("2000");
    expect(parsePromoPage(html, "2026-10-05")).toEqual({
      title: "3 CUOTAS SIN INTERÉS EN TODO",
      installments: 3,
      valid_from: "2026-10-05",
      valid_until: "2026-10-07",
      raw_text: "válida del 05 al 07 de octubre de 2026",
    });
  });
});
