import { describe, expect, it } from "vitest";
import {
  appStoreLabel,
  brandsFromPayees,
  cardMerchantsByAccount,
  cartolaTransferParty,
  cartolaRefundParty,
  cartolaTraspasoParty,
  checkingTransferParty,
  cleanBankMerchant,
  counterpartyLabel,
  counterpartyNamesFromRows,
  expenseLineDisplayNames,
  payslipLineName,
  receiptLabel,
  splitProcessorPrefix,
  type DisplayNameContext,
} from "./expenseDisplayNames.js";
import { shortPersonName, stripLegalSuffix, titleCaseName } from "./expenseNameText.js";
import {
  foldVendorName,
  loadVendorCatalog,
  saveVendorBranchChoice,
  vendorCatalogFromEntries,
  type VendorCatalogEntry,
} from "./vendorCatalog.js";
import { placeBranch } from "./chilePlaces.js";
import { db } from "./db.js";
import { repairMojibake } from "./textRepair.js";
import type { PaymentReceiptDto } from "./paymentProcessorReceipts.js";

const seed = (kind: VendorCatalogEntry["kind"], pattern: string, display: string): VendorCatalogEntry => ({
  kind,
  pattern: kind === "rut" ? pattern : foldVendorName(pattern),
  display,
  source: "seed",
});

const catalog = vendorCatalogFromEntries([
  seed("prefix", "AMZN MKTP", "Amazon.com"),
  seed("prefix", "MERCADOLIBRE", "Mercadolibre (Chile)"),
  seed("prefix", "MICOCA", "miCoca-Cola"),
  seed("prefix", "FIVE GUYS", "Five Guys"),
  seed("prefix", "FINTUAL", "Fintual"),
  seed("prefix", "TINDER", "Tinder"),
  seed("prefix", "ENEL", "Enel"),
  seed("exact", "UBER", "Uber"),
  seed("branch", "JUMBO", "Jumbo"),
  seed("branch", "AHUM", "Ahumada"),
  seed("branch", "EXPRESS", "Lider Express"),
  seed("branch", "STREAT BURGER", "Streat Burger"),
  seed("exact", "UBER EATS", "Uber Eats"),
  seed("prefix", "UBER EAT Z", "Zona Prueba"),
  seed("rut", "11111111K", "Arriendo Prueba"),
  { kind: "prefix", pattern: "ENEL", display: "Enel (user)", source: "user" },
]);

const receipt = (processor: string, payee: string, extra: Partial<PaymentReceiptDto> = {}) =>
  ({ processor, payee, stay: null, guess: false, ...extra }) as PaymentReceiptDto;

describe("in-event charges", () => {
  const events = new Map([
    ["2036-05-10", [{ name: "Festival Uno", starts_on: "2036-05-10" }]],
    ["2036-10-30", [{ name: "Noche Dos", starts_on: "2036-10-30" }]],
  ]);
  const ctx = (): DisplayNameContext => ({
    catalog: vendorCatalogFromEntries([seed("prefix", "GLOVOX", "Glovox"), seed("prefix", "TOLIV", "Toliv")]),
    counterparties: new Map(),
    brands: [],
    cardMerchantsByAccount: new Map(),
    ticketEventsByDay: events,
  });
  const line = (merchant: string, day: string) => ({
    source: "cc" as const,
    merchant,
    account_id: 1,
    payment_receipt: undefined,
    transfer_counterparty: undefined,
    purchase_on: day,
    occurred_on: day,
  });
  it("links a producer's charge on an event night, or the morning after, to that event", () => {
    expect(expenseLineDisplayNames(line("MERPAGO*GLOVOX GLOVOX PRO", "2036-05-11"), ctx()).link_label).toMatchObject({
      arrow: "≈",
      text: "Festival Uno",
      event_on: "2036-05-10",
    });
    expect(expenseLineDisplayNames(line("TUU*toliv", "2036-10-30"), ctx()).link_label?.text).toBe("Noche Dos");
  });
  it("links nothing on another day, or for another vendor", () => {
    expect(expenseLineDisplayNames(line("GLOVOX", "2036-05-13"), ctx()).link_label).toBeUndefined();
    expect(expenseLineDisplayNames(line("KIOSKO", "2036-05-10"), ctx()).link_label).toBeUndefined();
  });
});

describe("vendor catalog", () => {
  it("matches exact, prefix and branch, user entries first", () => {
    expect(catalog.lookup("AMZN Mktp US*403MJ2GN3")).toBe("Amazon.com");
    expect(catalog.lookup("uber")).toBe("Uber");
    expect(catalog.lookup("UBER TRIP")).toBeNull();
    expect(catalog.lookup("JUMBO BILBAO")).toBe("Jumbo (Bilbao)");
    expect(catalog.lookup("JUMBO")).toBe("Jumbo");
    expect(catalog.lookup("JUMBOX")).toBeNull();
    expect(catalog.lookup("AHUM L272 LOS LEONES 1")).toBe("Ahumada (Los Leones 1)");
    expect(catalog.lookup("ENEL")).toBe("Enel (user)");
    expect(catalog.lookupRut("11.111.111-k")).toBe("Arriendo Prueba");
  });

  it("seeds the brands migration 249 adds", () => {
    const seeded = loadVendorCatalog();
    expect(seeded.lookup("ARCOSDEVALPARAISO")).toBe("McDonald's (San Martín)");
    expect(seeded.lookup("SABA ARAUCO PAO")).toBe("Saba (Parque Arauco)");
    expect(seeded.lookup("SABA PLAZA BELLAVISTA")).toBe("Saba (Plaza Bellavista)");
    expect(seeded.lookup("IKEA OPEN KENNEDY")).toBe("Ikea (Parque Arauco)");
    expect(seeded.lookup("IKEA OPEN KENNE")).toBe("Ikea (Parque Arauco)");
    expect(seeded.lookup("IKEA PLAZA OESTE")).toBe("Ikea (Plaza Oeste)");
    expect(seeded.lookup("SABA ARAUCO KEN")).toBe("Saba (Parque Arauco)");
    expect(seeded.lookup("CLINICA ALEMANA PZA EGANA")).toBe("Clínica Alemana (Plaza Egaña)");
    expect(seeded.lookup("DL*GOOGLE YOUTUBE")).toBe("YouTube Premium");
    expect(seeded.lookup("ANTHROPIC* CLAUDE SUB")).toBe("Claude");
    expect(seeded.lookup("RENDER.COM")).toBe("render.com");
  });

  it("seeds the brands migration 250 adds", () => {
    const seeded = loadVendorCatalog();
    expect(seeded.lookup("AMAZON* 4H4FI9OJ5")).toBe("Amazon.com");
    expect(seeded.lookup("MERCADO PAGO 4 TCOM")).toBe("Mercado Pago");
    expect(seeded.lookup("MUEVO COPEC")).toBe("Copec (App)");
    expect(seeded.lookup("OKM SUECIA")).toBe("Oxxo (Suecia)");
    expect(seeded.lookup("LONDON COFFEE ALCANT")).toBe("Santander Work/Café (Alcántara)");
    expect(seeded.lookup("HIPER PUENTE NUEVO.")).toBe("Hiper Lider (Puente Nuevo)");
    expect(seeded.lookup("IKEA COM")).toBe("Ikea");
    expect(seeded.lookup("GOOGLE PLAY-YO")).toBe("YouTube Premium");
    expect(seeded.lookup("OK MARKET S.A.")).toBe("Oxxo");
    expect(seeded.lookup("MUNICIPALIDAD DE MAIPU")).toBe("Permiso de circulación (Maipú)");
  });

  it("seeds the names migration 386 adds: Isapre Colmena on the card and the checking listing", () => {
    const seeded = loadVendorCatalog();
    expect(seeded.lookup("PAGO PROVEEDOR COLMENA GOL")).toBe("Isapre Colmena");
    expect(seeded.lookup("COLMENA GOLDEN CROSS")).toBe("Isapre Colmena");
  });

  it("seeds the names migration 325 adds: store numbers in brackets, Oxxo for OK Market", () => {
    const seeded = loadVendorCatalog();
    expect(seeded.lookup("SB 731")).toBe("Salcobrand (731)");
    expect(seeded.lookup("CRUZ VERDE CV 1034")).toBe("Cruz Verde (1034)");
    expect(seeded.lookup("CRUZVERDE CV 1096")).toBe("Cruz Verde (1096)");
    expect(seeded.lookup("FARM CRUZ VERDE CV 792")).toBe("Cruz Verde (792)");
    expect(seeded.lookup("C. VERDE LAS COND 1234")).toBe("Cruz Verde (Las Condes 1234)");
    expect(seeded.lookup("CV 1223")).toBe("Cruz Verde (1223)");
    expect(seeded.lookup("TOTTUS KENNEDY II")).toBe("Tottus (Kennedy II)");
    expect(seeded.lookup("DECATHLON CHILE SPA")).toBe("Decathlon");
    expect(seeded.lookup("OKM CENTRO")).toBe("Oxxo (Centro)");
    expect(seeded.lookup("OK MARKET APOQUINDO")).toBe("OK Market (Apoquindo)");
    expect(seeded.lookup("PUNTO COPEC MACUL")).toBe("Punto Copec (Macul)");
    expect(seeded.lookup("CPS COPEC POE")).toBe("Copec");
    expect(seeded.lookup("UPA] F123 APOQUINDO")).toBe("Upa! (Apoquindo)");
    expect(seeded.lookup("DECATHLON MUT")).toBe("Decathlon (MUT)");
    expect(seeded.lookup("GLOVOXPRODUCC")).toBe("Glovox");
    expect(seeded.lookup("GLOVO #C1R73BBF")).toBe("Glovo");
    expect(seeded.lookup("NAME-CHEAP.COM* QODD6H")).toBe("namecheap.com");
  });

  it("spells a branch's places and completes the one a cut branch starts", () => {
    expect(catalog.lookup("JUMBO PENALOLEN")).toBe("Jumbo (Peñalolén)");
    expect(catalog.lookup("JUMBO J875 VINA DEL MA")).toBe("Jumbo (Viña del Mar)");
    expect(catalog.lookup("EXPRESS AVDA VALPARAI")).toBe("Lider Express (Avda Valparaíso)");
    expect(catalog.lookup("AHUM L272 LOS LEONES 1160")).toBe("Ahumada (Los Leones 1160)");
    // Short enough not to be cut: a partial word stays as printed.
    expect(catalog.lookup("JUMBO VALPA")).toBe("Jumbo (Valpa)");
    expect(placeBranch("Santi", true)).toEqual({ text: "Santiago", choices: null });
  });

  it("a cut branch several places could be stays as printed, with the choices", () => {
    const placed = placeBranch("Las", true);
    expect(placed.text).toBe("Las");
    expect(placed.choices).toEqual(expect.arrayContaining(["Las Condes", "Las Catalpas"]));
    const m = catalog.match("EXPRESS VERY LONG NAME LAS");
    expect(m?.display).toBe("Lider Express (Very Long Name las)");
    expect(m?.branchChoices).toEqual(expect.arrayContaining(["Lider Express (Very Long Name Las Condes)"]));
  });

  it("stores a picked branch, matched before the seed's branch row", () => {
    db.prepare(`DELETE FROM vendor_catalog WHERE source = 'choice'`).run();
    try {
      expect(() => saveVendorBranchChoice("EXPRESS VERY LONG NAME LAS", "Lider Express (Nowhere)")).toThrow(/not a branch/);
      saveVendorBranchChoice("EXPRESS VERY LONG NAME LAS", "Lider Express (Very Long Name Las Condes)");
      const after = loadVendorCatalog().match("EXPRESS VERY LONG NAME LAS");
      // The pick names the branch; the category rule stays the brand's.
      expect(after).toEqual({ display: "Lider Express (Very Long Name Las Condes)", brand: "Lider Express", branchChoices: null });
    } finally {
      db.prepare(`DELETE FROM vendor_catalog WHERE source = 'choice'`).run();
    }
  });

  it("does not wrap a branch the name already sets apart", () => {
    expect(catalog.lookup("Streat Burger (Isidora)")).toBe("Streat Burger (Isidora)");
    expect(catalog.lookup("Streat Burger - Isidora")).toBe("Streat Burger (Isidora)");
    expect(catalog.lookup("Jumbo - Costanera Center")).toBe("Jumbo (Costanera Center)");
    expect(catalog.lookup("Jumbo – Bilbao")).toBe("Jumbo (Bilbao)");
    expect(catalog.lookup("Jumbo -")).toBe("Jumbo");
  });
});

describe("text rules", () => {
  it("title-cases capitals and lower case, keeps someone's own mixed spelling", () => {
    expect(titleCaseName("COMUNIDAD EDIFICIO DE PRUEBA")).toBe("Comunidad Edificio de Prueba");
    expect(titleCaseName("ana perez")).toBe("Ana Perez");
    expect(titleCaseName("Ana de la Fuente")).toBe("Ana de la Fuente");
  });

  it("drops legal suffixes", () => {
    expect(stripLegalSuffix("SOCIEDAD COMERCIAL PRUEBA SPA")).toBe("SOCIEDAD COMERCIAL PRUEBA");
    expect(stripLegalSuffix("Grindr LLC")).toBe("Grindr");
    expect(stripLegalSuffix("COLCHONES PRUEBA SAIC")).toBe("COLCHONES PRUEBA");
    expect(stripLegalSuffix("PARQUE PRUEBA SA")).toBe("PARQUE PRUEBA");
    expect(stripLegalSuffix("UPS de Chile Ltda")).toBe("UPS de Chile");
  });

  it("shortens a person to first name + first surname", () => {
    expect(shortPersonName("Ana Maria Perez Soto")).toBe("Ana Perez");
    expect(shortPersonName("Pedro Perez Soto")).toBe("Pedro Perez");
    expect(shortPersonName("Ana Maria Prado del Solar")).toBe("Ana Prado");
    expect(shortPersonName("Ana Perez")).toBe("Ana Perez");
  });

  it("repairs UTF-8 read as Latin-1 and nothing else", () => {
    expect(repairMojibake("SebastiÃ¡n")).toBe("Sebastián");
    expect(repairMojibake("Sebastián")).toBe("Sebastián");
    expect(repairMojibake("Ãrbol")).toBe("Ãrbol");
  });
});

describe("merchant cleanup", () => {
  it("drops the bank's clutter and the processor prefix", () => {
    expect(cleanBankMerchant("EXPRESS LYON, SANTIAGO (T)")).toBe("EXPRESS LYON");
    expect(cleanBankMerchant("ENEL                            COMPRAS P.A.T.")).toBe("ENEL");
    expect(cleanBankMerchant("0012345678 Transf. Ana P")).toBe("Transf. Ana P");
    expect(cleanBankMerchant("Agustinas Giro en Cajero Automático")).toBe("Giro en Cajero Automático");
    expect(splitProcessorPrefix("MERPAGO*MICOCACOLA")).toEqual({ name: "MICOCACOLA", processor: "Mercado Pago" });
    expect(splitProcessorPrefix("PAYU   *UBER EATS")).toEqual({ name: "UBER EATS", processor: "PayU" });
    expect(splitProcessorPrefix("HAULMER*PAPAS RICAS Y")).toEqual({ name: "PAPAS RICAS Y", processor: "Haulmer" });
    expect(splitProcessorPrefix("JUMBO BILBAO")).toEqual({ name: "JUMBO BILBAO", processor: null });
    expect(splitProcessorPrefix("DL     *GOOGLE PLAY-YO")).toEqual({ name: "GOOGLE PLAY-YO", processor: "dLocal" });
    expect(splitProcessorPrefix("PAYPAL *EPOCH ICFTECHN")).toEqual({ name: "EPOCH ICFTECHN", processor: "PayPal" });
    expect(splitProcessorPrefix("IZ *Phone HUB")).toEqual({ name: "Phone HUB", processor: "Zettle" });
  });

  it("drops an old listing's «COMPRA» before the merchant, not the statement's own lines", () => {
    expect(cleanBankMerchant("COMPRA JUMBO PENALOLEN")).toBe("JUMBO PENALOLEN");
    expect(cleanBankMerchant("Compra Nacional Llaves Servicat")).toBe("Llaves Servicat");
    expect(cleanBankMerchant("Compras Sodimac")).toBe("Sodimac");
    expect(cleanBankMerchant("COMPRAS DEL PERIODO (ESTIMADO)")).toBe("COMPRAS DEL PERIODO (ESTIMADO)");
    expect(cleanBankMerchant("COMPRAS INTERNACIONALES (ESTIMADO)")).toBe("COMPRAS INTERNACIONALES (ESTIMADO)");
    expect(cleanBankMerchant("Compras Internet")).toBe("Compras Internet");
  });

  it("payslip lines: the employer without its legal suffix, words spelled", () => {
    expect(payslipLineName("Comisión AFP · EMPRESA PRUEBA SPA")).toBe("Comisión AFP · Empresa Prueba");
    expect(payslipLineName("Impuesto Unico (LQ) · PRUEBA CHILE SPA")).toBe("Impuesto Único · Prueba Chile");
    expect(payslipLineName("IMPUESTO UNICO TRABAJADORES · PRUEBA S.A.")).toBe("Impuesto Único Trabajadores · Prueba");
    expect(payslipLineName("Cotizacion Salud · PRUEBA LTDA")).toBe("Cotización Salud · Prueba");
  });
});

describe("link labels", () => {
  const brands = brandsFromPayees(["Streat Burger - Isidora", "La Birra Bar (Lira)", "Five Guys - Burgers, Fries & Shakes"]);

  it("receipts: the payee, a branch in parentheses, never the processor", () => {
    expect(receiptLabel(receipt("uber_eats", "Streat Burger - Isidora"), catalog, brands)?.text).toBe("Streat Burger (Isidora)");
    expect(receiptLabel(receipt("uber_eats", "Streat Burger Isidora"), catalog, brands)?.text).toBe("Streat Burger (Isidora)");
    expect(receiptLabel(receipt("uber_eats", "Streat Burger (Isidora)"), catalog, brands)?.text).toBe("Streat Burger (Isidora)");
    expect(receiptLabel(receipt("uber_eats", "Jumbo - Costanera Center"), catalog, brands)?.text).toBe("Jumbo (Costanera Center)");
    expect(receiptLabel(receipt("uber_eats", "Five Guys - Burgers, Fries & Shakes"), catalog, brands)?.text).toBe("Five Guys");
    expect(receiptLabel(receipt("uber_eats", "⚡️SPID Express (Los Leones)"), catalog, brands)?.text).toBe("SPID Express (Los Leones)");
    expect(receiptLabel(receipt("uber_eats", "The Frita's Empanadas Gourmet."), catalog, brands)?.text).toBe("The Frita's Empanadas Gourmet");
  });

  it("receipts: MercadoLibre sellers, URLs, e-mails, placeholders", () => {
    expect(receiptLabel(receipt("mercadolibre", "MERCADOLIBRE CHILE LIMITADA"), catalog, brands)?.text).toBe("Mercadolibre (Chile)");
    expect(receiptLabel(receipt("mercadolibre", "TIENDA UNO SPA, TIENDA DOS SPA"), catalog, brands)?.text).toBe("Tienda Uno +1");
    expect(receiptLabel(receipt("mercadolibre", "REQUETEOFERTAS SPA"), catalog, brands)?.text).toBe("Requeteofertas");
    expect(receiptLabel(receipt("pago_facil", "http://www.example.cl"), catalog, brands)?.text).toBe("example.cl");
    expect(receiptLabel(receipt("flow", "someone@example.com"), catalog, brands)).toBeNull();
    expect(receiptLabel(receipt("pago_facil", "Servicio Creado Automáticamente"), catalog, brands)).toBeNull();
    expect(receiptLabel(receipt("shopify", "CORRALES DEL SUR"), catalog, brands)?.text).toBe("Corrales del Sur");
    expect(receiptLabel(receipt("adidas", "adidas"), catalog, brands)?.text).toBe("adidas");
  });

  it("receipts: a stay is its city and nights", () => {
    const stay = receipt("booking", "Some Long Apartment Name", { stay: { check_in: "2026-01-10", check_out: "2026-01-13", city: "Lisboa" } });
    expect(receiptLabel(stay, catalog, brands)).toEqual({ text: "Lisboa", nights: 3 });
  });

  it("App Store: the app's name before its tagline, several apps joined", () => {
    expect(appStoreLabel("Grindr - Gay Dating & Chat", catalog)).toBe("Grindr");
    expect(appStoreLabel("Tinder Dating App: Meet & Date + Grindr - Gay Dating & Chat", catalog)).toBe("Tinder + Grindr");
    expect(appStoreLabel("Kingdom Rush: Tower Defense TD", catalog)).toBe("Kingdom Rush");
  });

  it("transfers: catalog by RUT, the name the RUT is known by, short people and companies", () => {
    const names = counterpartyNamesFromRows([
      { rut: "22222222-2", name: "ANA MARIA PEREZ SOTO", n: 5, last: "2024-01-01" },
      { rut: "22222222-2", name: "anita", n: 1, last: "2023-01-01" },
      { rut: "33333333-3", name: "PEREZ SOTO PEDRO", n: 2, last: "2024-01-01" },
      { rut: "33333333-3", name: "PEDRO PEREZ SOTO", n: 9, last: "2023-01-01" },
    ]);
    expect(counterpartyLabel({ rut: "11.111.111-K", name: "INMOBILIARIA X" }, catalog, names)).toBe("Arriendo Prueba");
    expect(counterpartyLabel({ rut: "22222222-2", name: "ANA MARIA PEREZ SOTO" }, catalog, names)).toBe("Anita");
    expect(counterpartyLabel({ rut: "33333333-3", name: "PEREZ SOTO PEDRO" }, catalog, names)).toBe("Pedro Perez");
    expect(counterpartyLabel({ rut: null, name: "SOCIEDAD COMERCIAL PRUEBA SPA" }, catalog, names)).toBe("Sociedad Comercial Prueba");
    expect(counterpartyLabel({ rut: null, name: "FINTUAL ADMINISTRADORA GENERAL DE FONDOS S.A." }, catalog, names)).toBe("Fintual");
  });
});

describe("expenseLineDisplayNames", () => {
  const ctx: DisplayNameContext = {
    catalog,
    counterparties: new Map(),
    brands: [],
    cardMerchantsByAccount: cardMerchantsByAccount([
      { source: "cc", merchant: "PAYU   *UBER EATS", account_id: 1 },
      { source: "cc", merchant: "PAYU *UBER EATS", account_id: 1 },
      { source: "cc", merchant: "PAYU *UBER EATS", account_id: 2 },
      { source: "cc", merchant: "PAYU *UBER EAT ZONA", account_id: 2 },
    ]),
  };

  it("a card line: cleaned, processor split, catalog applied", () => {
    expect(expenseLineDisplayNames({ source: "cc", merchant: "MERPAGO*MICOCACOLA", account_id: 1 }, ctx)).toEqual({
      display_merchant: "miCoca-Cola",
      merchant_processor: "Mercado Pago",
    });
    expect(expenseLineDisplayNames({ source: "cc", merchant: "JUMBO BILBAO", account_id: 1 }, ctx)).toEqual({ display_merchant: "Jumbo (Bilbao)" });
    expect(expenseLineDisplayNames({ source: "cc", merchant: "SOMEWHERE", account_id: 1 }, ctx)).toEqual({});
  });

  it("a merchant the listing cut reads as the longer one it starts on the same account", () => {
    // The bank collapses the cut row's spaces: «PAYU   *UBER EATS» arrives as «PAYU *UBER EA».
    expect(expenseLineDisplayNames({ source: "cc", merchant: "PAYU   *UBER EA", account_id: 1 }, ctx)).toEqual({
      display_merchant: "Uber Eats",
      merchant_processor: "PayU",
    });
    expect(expenseLineDisplayNames({ source: "cc", merchant: "PAYU *UBER EA", account_id: 1 }, ctx).display_merchant).toBe("Uber Eats");
  });

  it("a cut merchant stays as printed without one reading of the longer merchants", () => {
    // Account 2 prints two longer merchants that read differently: no pick.
    expect(expenseLineDisplayNames({ source: "cc", merchant: "PAYU *UBER EA", account_id: 2 }, ctx)).toEqual({
      display_merchant: "UBER EA",
      merchant_processor: "PayU",
    });
    // No longer merchant on the account: another account's lines are not evidence.
    expect(expenseLineDisplayNames({ source: "cc", merchant: "PAYU *UBER EA", account_id: 3 }, ctx).display_merchant).toBe("UBER EA");
    // Longer than the cut width: not a cut name.
    expect(
      expenseLineDisplayNames({ source: "cc", merchant: "PAYU *UBER EA EXTRA", account_id: 1 }, ctx).display_merchant
    ).toBe("UBER EA EXTRA");
  });

  it("a shop's own receipt names the merchant the bank's name hides", () => {
    const shop = expenseLineDisplayNames(
      { source: "cc", merchant: "COMERCIALPRUEBA", account_id: 1, payment_receipt: receipt("shopify", "CORRALES DEL SUR") },
      ctx
    );
    expect(shop.display_merchant).toBe("Corrales del Sur");
    expect(shop.link_label?.inline).toBe(false);
    // A platform selling for others keeps the platform as the merchant.
    const platform = expenseLineDisplayNames(
      { source: "cc", merchant: "PAYU *UBER EATS", account_id: 1, payment_receipt: receipt("uber_eats", "Streat Burger (Isidora)") },
      ctx
    );
    expect(platform.display_merchant).toBe("Uber Eats");
    expect(platform.link_label).toMatchObject({ text: "Streat Burger (Isidora)", inline: true });
  });

  it("a receipt's label is not repeated on the row when the merchant says it", () => {
    const names = expenseLineDisplayNames(
      { source: "cc", merchant: "UBER", account_id: 1, payment_receipt: receipt("uber", "Uber") },
      ctx
    );
    expect(names.link_label).toEqual({ arrow: "→", text: "Uber", nights: null, inline: false });
  });

  it("a ticket receipt links the event and its day; the vendor stays the merchant, and no category rule per event", () => {
    const event = { name: "Banda Uno en Vivo", starts_on: "2035-03-15", starts_at: "21:00", ends_on: null, venue: "Teatro Prueba" };
    const names = expenseLineDisplayNames(
      { source: "cc", merchant: "PUNTO TICKET WEB", account_id: 1, payment_receipt: receipt("puntoticket", "PuntoTicket", { event, concept: "GENERAL" }) },
      ctx
    );
    expect(names.link_label).toEqual({ arrow: "→", text: "Banda Uno en Vivo", nights: null, event_on: "2035-03-15", inline: true });
    expect(names.category_link).toBeUndefined();
  });

  it("a ticket vendor's receipt with no event links what was bought", () => {
    expect(receiptLabel(receipt("puntoticket", "PuntoTicket", { event: null, concept: "Estacionamiento General" }), catalog, [])).toEqual({
      text: "Estacionamiento General",
      nights: null,
    });
  });

  it("a checking transfer reads «Transf. a <label>», label not repeated", () => {
    const names = expenseLineDisplayNames(
      {
        source: "checking",
        merchant: "Transf a INMOBILIARIA Y CONSTR",
        account_id: 3,
        transfer_counterparty: {
          direction: "out", name: "ANA MARIA PEREZ SOTO", rut: null, bank: "Banco Prueba", account_type: null,
          account_number: null, email: null, comment: null, sent_at_chile: "2026-01-01 10:00",
        },
      },
      ctx
    );
    expect(names.display_merchant).toBe("Transf. a Ana Perez");
    expect(names.link_label).toEqual({ arrow: "→", text: "Ana Perez", nights: null, inline: false });
    expect(names.category_link).toEqual({ kind: "recipient", key: "N:ANA MARIA PEREZ SOTO", label: "Ana Perez", specific_default: true });
  });

  it("the link a specific category rule keys on, with its «Específico» default", () => {
    const delivery = expenseLineDisplayNames(
      { source: "cc", merchant: "PAYU *UBER EATS", account_id: 1, payment_receipt: receipt("uber_eats", "Jumbo - Costanera Center") },
      ctx
    );
    expect(delivery.category_link).toEqual({ kind: "receipt", key: "JUMBO", label: "Jumbo (Costanera Center)", specific_default: false });
    const seller = expenseLineDisplayNames(
      { source: "cc", merchant: "MERCADO PAGO 4 TCOM", account_id: 1, payment_receipt: receipt("mercadolibre", "TIENDA UNO SPA, TIENDA DOS SPA") },
      ctx
    );
    expect(seller.category_link).toMatchObject({ kind: "receipt", key: "TIENDA UNO", specific_default: true });
    const app = expenseLineDisplayNames(
      { source: "cc", merchant: "APPLE.COM/BILL", account_id: 1, payment_receipt: receipt("apple_app_store", "Grindr - Gay Dating & Chat") },
      ctx
    );
    expect(app.category_link).toMatchObject({ kind: "app", key: "GRINDR", specific_default: true });
    const stay = expenseLineDisplayNames(
      {
        source: "cc",
        merchant: "AIRBNB * HM123",
        account_id: 1,
        payment_receipt: receipt("airbnb", "Some flat", { stay: { check_in: "2026-01-10", check_out: "2026-01-12", city: "Lisboa" } }),
      },
      ctx
    );
    expect(stay.category_link).toBeUndefined();
  });

  it("a pending listing of an automatic declared payment shows the name the bank posts it under", () => {
    // Its own name unknown to the catalog: the entry's other pattern, as the catalog names it, no link.
    const vitest: DisplayNameContext = {
      catalog: vendorCatalogFromEntries([seed("exact", "VITEST SEGURO", "Vitest Seguro"), seed("exact", "VITEST OTRO", "Vitest Otro")]),
      counterparties: new Map(),
      brands: [],
      cardMerchantsByAccount: new Map(),
    };
    const entry = { id: 1, name: "Seguro auto", patterns: ["VITEST CONVENIO", "VITEST SEGURO"] };
    const listing = { source: "cc" as const, merchant: "VITEST CONVENIO", account_id: 1, recurring_payment: entry };
    expect(expenseLineDisplayNames(listing, vitest)).toEqual({ display_merchant: "Vitest Seguro" });
    // The posted line itself: its own name is known, so it keeps the «≈» link with the entry's name.
    expect(expenseLineDisplayNames({ ...listing, merchant: "VITEST SEGURO" }, vitest)).toEqual({
      display_merchant: "Vitest Seguro",
      link_label: { arrow: "≈", text: "Seguro auto", nights: null, inline: true },
    });
    // A line whose own name the catalog knows keeps the «≈» link, whatever the other pattern is.
    expect(expenseLineDisplayNames({ ...listing, merchant: "VITEST OTRO" }, vitest)).toEqual({
      display_merchant: "Vitest Otro",
      link_label: { arrow: "≈", text: "Seguro auto", nights: null, inline: true },
    });
    // No other pattern the catalog knows: the entry's own name, no link repeating it.
    const unknown = { ...listing, recurring_payment: { id: 1, name: "Seguro auto", patterns: ["VITEST CONVENIO", "VITEST SIN CATALOGO"] } };
    expect(expenseLineDisplayNames(unknown, vitest)).toEqual({ display_merchant: "Seguro auto" });
    // A single pattern only: the line is itself the posted name, so nothing is renamed.
    const alone = { ...listing, recurring_payment: { id: 1, name: "Seguro auto", patterns: ["VITEST CONVENIO"] } };
    expect(expenseLineDisplayNames(alone, vitest)).toEqual({
      link_label: { arrow: "≈", text: "Seguro auto", nights: null, inline: true },
    });
  });
});

describe("a refund paired with its purchase is no other merchant", () => {
  const ml = vendorCatalogFromEntries([seed("prefix", "MERCADO LIBRE", "Mercadolibre (Chile)")]);
  const ctxWith = (lines: Parameters<typeof cardMerchantsByAccount>[0]): DisplayNameContext => ({
    catalog: ml,
    counterparties: new Map(),
    brands: [],
    cardMerchantsByAccount: cardMerchantsByAccount(lines),
  });
  const plan = { source: "cc" as const, merchant: "VITEST MP *MERCADO", account_id: 1 };

  it("a cut merchant keeps reading as the one longer merchant when a paired refund prints another", () => {
    const lines = [
      { source: "cc" as const, merchant: "MP *MERCADO", account_id: 1 },
      { source: "cc" as const, merchant: "MP *MERCADO LIBRE", account_id: 1 },
      { source: "cc" as const, merchant: "MP *MERCADOPAGO NT", account_id: 1, refund_of_line_id: -5 },
    ];
    expect(expenseLineDisplayNames({ ...lines[0]!, account_id: 1 }, ctxWith(lines)).display_merchant).toBe("Mercadolibre (Chile)");
    // Unpaired, the same credit is evidence of another merchant and the rule gives up.
    const unpaired = lines.map(({ refund_of_line_id: _r, ...l }) => l);
    expect(expenseLineDisplayNames(lines[0]!, ctxWith(unpaired)).display_merchant).toBe("MERCADO");
    expect(plan.account_id).toBe(1);
  });

  it("a MercadoLibre receipt proves the store behind a bare MercadoPago-prefix charge, not behind a seller's", () => {
    const withReceipt = (merchant: string, guess = false) =>
      expenseLineDisplayNames(
        { source: "cc", merchant, account_id: 1, payment_receipt: receipt("mercadolibre", "Tienda Uno SpA", { guess }) },
        ctxWith([])
      );
    expect(withReceipt("MP *MERCADOPAGO NT").display_merchant).toBe("Mercadolibre (Chile)");
    expect(withReceipt("MP *MERCADO").display_merchant).toBe("Mercadolibre (Chile)");
    expect(withReceipt("MERCADOPAGO *TIENDAUNO").display_merchant).toBe("TIENDAUNO");
    expect(withReceipt("MP *MERCADOPAGO NT", true).display_merchant).toBe("MERCADOPAGO NT");
  });
});

describe("a cartola's own transfer lines", () => {
  const ctx: DisplayNameContext = { catalog, counterparties: new Map(), brands: [], cardMerchantsByAccount: new Map() };
  const shown = (merchant: string) =>
    expenseLineDisplayNames({ source: "checking", merchant, account_id: 1 }, ctx).display_merchant ?? merchant;

  it("are named like a transfer mail's line, through the mail's counterparty label", () => {
    expect(shown("0088274989 TRANSF A PEDRO PRUEBA SOTO")).toBe("Transf. a Pedro Prueba");
    expect(shown("Transf. a ANA PRUEBA")).toBe("Transf. a Ana Prueba");
    expect(shown("0156319643 TRANSF. JUAN PABLO PRUEBA SOTO")).toBe("Transf. de Juan Prueba");
    expect(shown("Transf de PEREZ SOTO")).toBe("Transf. de Perez Soto");
    expect(shown("0938340005 Transf. COMERCIAL PRUEBA S A")).toBe("Transf. de Comercial Prueba");
    // The same label a mail naming that counterparty gives.
    const mail = counterpartyLabel({ name: "JUAN PABLO PRUEBA SOTO", rut: null }, catalog, new Map());
    expect(shown("TRANSF. JUAN PABLO PRUEBA SOTO")).toBe(`Transf. de ${mail}`);
  });

  it("drop a document number glued into the name; generic or unreadable lines are no transfer party", () => {
    expect(cartolaTransferParty("Transf. MARIA PRUEBA 6070966 SOTO")).toEqual({ direction: "in", name: "MARIA PRUEBA SOTO", rut: null });
    // A leading number whose verifier fails is no RUT.
    expect(cartolaTransferParty("0123456789 Transf. DIEGO PRUEBA")).toEqual({ direction: "in", name: "DIEGO PRUEBA", rut: null });
    expect(cartolaTransferParty("Transf. Internet a otro Bancos")).toBeNull();
    expect(cartolaTransferParty("Transf.Internet a 3o mismo Bco")).toBeNull();
    expect(cartolaTransferParty("0107738622 TRANSF. C")).toBeNull();
    expect(cartolaTransferParty("Giro Nacional VD")).toBeNull();
  });

  it("reads the counterparty's RUT the cartola prints first, so any spelling gets the RUT's name", () => {
    expect(cartolaTransferParty("0123456785 TRANSF. PRUEBA SOTO ANA MARIA")).toEqual({
      direction: "in",
      name: "PRUEBA SOTO ANA MARIA",
      rut: "123456785",
    });
    const byRut: DisplayNameContext = {
      catalog: vendorCatalogFromEntries([seed("rut", "12345678-5", "Ana Prueba")]),
      counterparties: new Map(),
      brands: [],
      cardMerchantsByAccount: new Map(),
    };
    const names = (merchant: string) =>
      expenseLineDisplayNames({ source: "checking", merchant, account_id: 1 }, byRut).display_merchant;
    // Surname first and cut, or given names first: one name, the catalog's for the RUT.
    expect(names("0123456785 TRANSF. PRUEBA SOTO ANA MAR")).toBe("Transf. de Ana Prueba");
    expect(names("0123456785 TRANSF A ANA MARIA PRUEBA SOTO")).toBe("Transf. a Ana Prueba");
    // A transfer mail that names no RUT: the RUT the cartola line prints names it.
    expect(
      expenseLineDisplayNames(
        {
          source: "checking",
          merchant: "00123456785 Transf. ANA MAR",
          account_id: 1,
          transfer_counterparty: {
            direction: "in",
            name: "ANA MARIA PRUEBA SOTO",
            rut: null,
            bank: null,
            account_type: null,
            account_number: null,
            email: null,
            comment: null,
            sent_at_chile: "2026-01-02 10:00",
          },
        },
        byRut
      ).display_merchant
    ).toBe("Transf. de Ana Prueba");
    // The name the RUT's transfer mails go by, when the catalog has none.
    const fromMails: DisplayNameContext = { ...byRut, catalog, counterparties: new Map([["123456785", "Anita Prueba"]]) };
    expect(expenseLineDisplayNames({ source: "checking", merchant: "0123456785 TRANSF. PRUEBA SOTO ANA", account_id: 1 }, fromMails).display_merchant).toBe(
      "Transf. de Anita Prueba"
    );
  });

  it("word a cartola's «Traspaso a / de» like the transfers, keeping what it names as printed", () => {
    expect(shown("Traspaso a Cuenta de Otro Banco")).toBe("Transf. a Cuenta de Otro Banco");
    expect(shown("Traspaso a Cuenta de Otro Banc")).toBe("Transf. a Cuenta de Otro Banc");
    expect(shown("Traspaso de Cuenta Vista")).toBe("Transf. de Cuenta Vista");
    expect(cartolaTraspasoParty("Traspaso a Cuenta de Otro Banco")).toEqual({ direction: "out", label: "Cuenta de Otro Banco" });
    expect(cartolaTraspasoParty("Traspaso AFP Modelo")).toBeNull();
  });

  it("hand the same party to every reader: a mail's, the cartola's printed one, a «Traspaso a»", () => {
    const party = (merchant: string) => checkingTransferParty({ merchant, transfer_counterparty: undefined }, ctx);
    expect(party("0088274989 TRANSF A PEDRO PRUEBA SOTO")).toEqual({ direction: "out", label: "Pedro Prueba" });
    expect(party("Traspaso a Cuenta de Otro Banco")).toEqual({ direction: "out", label: "Cuenta de Otro Banco" });
    expect(party("Giro Nacional VD")).toBeNull();
    // A merchant the catalog knows is no transfer party.
    expect(party("JUMBO BILBAO")).toBeNull();
  });

  it("name a cartola refund («DEVOLUCION X») by who paid it back, through the RUT the cartola prints", () => {
    expect(cartolaRefundParty("0123456785 DEVOLUCION CLINICA PRUE")).toEqual({ name: "CLINICA PRUE", rut: "123456785" });
    expect(cartolaRefundParty("Giro Nacional VD")).toBeNull();
    const byRut: DisplayNameContext = {
      catalog: vendorCatalogFromEntries([seed("rut", "12345678-5", "Clínica Prueba")]),
      counterparties: new Map(),
      brands: [],
      cardMerchantsByAccount: new Map(),
    };
    const line = { source: "checking" as const, merchant: "0123456785 DEVOLUCION CLINICA PRUE", account_id: 1 };
    // The name cut, the RUT whole: the catalog's name for the RUT.
    expect(expenseLineDisplayNames(line, byRut).display_merchant).toBe("Devolución Clínica Prueba");
    expect(checkingTransferParty({ merchant: line.merchant, transfer_counterparty: undefined }, byRut)).toEqual({
      direction: "in",
      label: "Clínica Prueba",
      refund: true,
    });
    // No name for the RUT: the printed name, title-cased.
    expect(shown("0123456785 DEVOLUCION CLINICA PRUE")).toBe("Devolución Clinica Prue");
  });

  it("is a checking rule only: a card merchant is never read as a transfer", () => {
    expect(expenseLineDisplayNames({ source: "cc", merchant: "TRANSF A PEDRO PRUEBA", account_id: 1 }, ctx).display_merchant).toBeUndefined();
  });
});

describe("a listing line whose branch the 15-character cut left short", () => {
  const sb = vendorCatalogFromEntries([seed("branch", "SALCOBRAND", "Salcobrand")]);
  const ctxWith = (merchants: string[]): DisplayNameContext => ({
    catalog: sb,
    counterparties: new Map(),
    brands: [],
    cardMerchantsByAccount: cardMerchantsByAccount(merchants.map((merchant) => ({ source: "cc" as const, merchant, account_id: 1 }))),
  });
  const cut = { source: "cc" as const, merchant: "SALCOBRAND LOS", account_id: 1, web_paste: true };

  it("reads as the longer name of that brand the card prints", () => {
    const names = expenseLineDisplayNames(cut, ctxWith(["SALCOBRAND LOS", "SALCOBRAND LOS LEONES"]));
    expect(names.display_merchant).toBe("Salcobrand (Los Leones)");
    expect(names.branch_choices).toBeUndefined();
  });

  it("asks which place when the card prints none, or two", () => {
    for (const merchants of [["SALCOBRAND LOS"], ["SALCOBRAND LOS LEONES", "SALCOBRAND LOS DOMINICOS"]]) {
      const names = expenseLineDisplayNames(cut, ctxWith(merchants));
      expect(names.display_merchant).toBe("Salcobrand (Los)");
      expect(names.branch_choices?.options).toContain("Salcobrand (Los Leones)");
    }
  });

  it("a statement line that short is read as printed", () => {
    const names = expenseLineDisplayNames({ ...cut, web_paste: false }, ctxWith(["SALCOBRAND LOS", "SALCOBRAND LOS LEONES"]));
    expect(names.display_merchant).toBe("Salcobrand (Los)");
    expect(names.branch_choices).toBeUndefined();
  });
});
