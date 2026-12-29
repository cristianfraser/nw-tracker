import { describe, expect, it } from "vitest";
import { fintualDj1929TaxYear } from "../email/fintualDj1929.js";
import {
  brokerFromSender,
  classifyBrokerEmail,
  collapseBrokerEmailEventsByMessageId,
  scanBrokerEmails,
  toBrokerNotification,
  brokerNotificationsFromScan,
  subjectNamesMoney,
  unclassifiedFromScan,
} from "./brokerEmail.js";

/**
 * Every subject keeps the wording of the brokers' templates (2026-03 … 2026-08), including a dividend and
 * its reinvestment, the pair that prompted this whole connector. The SPY and VT figures are invented.
 */
const FINTUAL = "hola@fintual.com";
const RACIONAL = "racional@racional.cl";

describe("brokerEmail", () => {
  it("only treats real broker senders as brokers", () => {
    expect(brokerFromSender(FINTUAL)).toBe("fintual");
    expect(brokerFromSender(RACIONAL)).toBe("racional");
    // Newsletters must never trigger a fetch.
    expect(brokerFromSender("newsletter@fintualist.com")).toBeNull();
    expect(brokerFromSender("racionalteam@racional.cl")).toBeNull();
  });

  it("parses a SPY dividend and its reinvestment", () => {
    const dividend = classifyBrokerEmail({
      sender: FINTUAL,
      subject: "Recibiste un dividendo de SPY por 2,50 dólares",
      date: "2025-08-06T06:00:00Z",
    });
    expect(dividend).toMatchObject({
      broker: "fintual",
      kind: "dividend",
      is_transaction: true,
      ticker: "SPY",
      amount: 2.5,
      currency: "usd",
    });

    const buy = classifyBrokerEmail({
      sender: FINTUAL,
      subject:
        "Invertiste US $2,50 dólares en 0,005555555 acciones de State Street SPDR S&P 500 ETF Trust",
      date: "2025-08-06T13:30:00Z",
    });
    expect(buy).toMatchObject({ kind: "buy", is_transaction: true, amount: 2.5, currency: "usd" });
    // 9 decimals must survive as a string, never a float round-trip.
    expect(buy.units).toBe("0.005555555");
  });

  it("parses a Fintual sale («Vendiste US $X dólares de N acciones de <fund>»)", () => {
    const sell = classifyBrokerEmail({
      sender: FINTUAL,
      subject: "Vendiste US $1.234,57 dólares de 12,345678901 acciones de Vitest Mining Corporation",
      date: "2097-11-10T15:00:00Z",
    });
    expect(sell).toMatchObject({
      kind: "sell",
      is_transaction: true,
      is_complete: true,
      amount: 1234.57,
      currency: "usd",
      fund_name: "Vitest Mining Corporation",
      units: "12.345678901",
    });
  });

  it("parses a dividend whose subject dropped the amount (it moved to the body)", () => {
    const dividend = classifyBrokerEmail({
      sender: FINTUAL,
      subject: "Recibiste un dividendo de VTBBB",
      snippet:
        "Recibiste un dividendo de Vitest B plc. Hola Camila Recibiste un dividendo de VTBBB por US $6,80 " +
        "y lo asignamos a tu cuenta Como el dividendo es mayor o igual a US $0,20, cuando abra el mercado " +
        "reinvertiremos este monto en acciones de Vitest B plc.",
      date: "2097-10-06T02:00:00Z",
    });
    expect(dividend).toMatchObject({
      kind: "dividend",
      is_transaction: true,
      is_complete: true,
      ticker: "VTBBB",
      amount: 6.8,
      currency: "usd",
    });
  });

  it("reads the name a dividend prints beside its ticker, in both templates", () => {
    const name = (subject: string, snippet: string) => classifyBrokerEmail({ sender: FINTUAL, subject, snippet, date: "2097-10-06T02:00:00Z" }).fund_name;
    const recent = (printed: string) =>
      `Recibiste un dividendo de ${printed}. Hola Camila Recibiste un dividendo de VTBBB por US $6,80 y lo asignamos a tu cuenta`;
    const NEW = "Recibiste un dividendo de VTBBB";
    expect(name(NEW, recent("Vitest B plc"))).toBe("Vitest B plc");
    // The name's own full stop is kept, the sentence's is not; entities are read as in a trade's subject.
    expect(name(NEW, recent("Vitest.com &amp; Co, Inc."))).toBe("Vitest.com & Co, Inc.");
    const OLD = "Recibiste un dividendo de VTBBB por 6,80 dólares";
    const old = (printed: string) => `Hola Camila Recibiste un dividendo de ${printed} por US $ 6,80 y lo asignamos a tu cuenta`;
    const headers = "----==_mimepart_0a Content-Type: text/plain; charset=UTF-8 Content-Transfer-Encoding: quoted-printable ";
    expect(name(OLD, headers + old("Vitest B plc") + " <p> " + old("Vitest B plc"))).toBe("Vitest B plc");
    // None printed, only the ticker, two names, and one the transfer encoding cut.
    expect(name(OLD, "")).toBeNull();
    expect(name(NEW, "Hola Camila Recibiste un dividendo de VTBBB por US $6,80 y lo asignamos a tu cuenta")).toBeNull();
    expect(name(OLD, `${old("Vitest B plc")} ${old("Vitest C plc")}`)).toBeNull();
    expect(name(OLD, old("Vitest Compa=C3=B1ia"))).toBeNull();
    expect(name(OLD, old("V".repeat(201)))).toBeNull();
    expect(name(OLD, old("  "))).toBeNull();
  });

  it("keeps the copy of a dividend mail that prints the name, and never at the cost of its amount", () => {
    const copy = (snippet: string) =>
      classifyBrokerEmail({ message_id: "<vitest-div@test>", sender: FINTUAL, subject: "Recibiste un dividendo de VTBBB", snippet, date: "2097-10-06T02:00:00Z" });
    const amount = "Hola Camila Recibiste un dividendo de VTBBB por US $6,80 y lo asignamos";
    const kept = (...snippets: string[]) => collapseBrokerEmailEventsByMessageId(snippets.map(copy));
    const whole = `Recibiste un dividendo de Vitest B plc. ${amount}`;
    expect(kept(amount, whole)).toMatchObject([{ amount: 6.8, fund_name: "Vitest B plc" }]);
    expect(kept("Recibiste un dividendo de Vitest B plc. Hola Camila", amount)).toMatchObject([{ amount: 6.8, fund_name: null }]);
  });

  it("parses the «Reinvertimos» DRIP fill: ticker in the subject, the trade in the body", () => {
    const fill = classifyBrokerEmail({
      sender: FINTUAL,
      subject: "Reinvertimos tu dividendo de VTBBB",
      snippet:
        "Reinvertimos tu dividendo de VTBBB Hola Camila Reinvertimos tu dividendo de $6,80 en VTBBB " +
        "Monto invertido US $6,80 Precio de la acción US $195,25 Acciones compradas 0,034827145 " +
        "Si tienes dudas responde este correo y te ayudamos.",
      date: "2097-10-06T13:30:00Z",
    });
    expect(fill).toMatchObject({
      kind: "buy",
      is_transaction: true,
      is_complete: true,
      ticker: "VTBBB",
      amount: 6.8,
      price: 195.25,
      currency: "usd",
    });
    expect(fill.units).toBe("0.034827145");
    // A body the parser cannot read leaves the fill incomplete — a nudge, never a unit-less row.
    const bare = classifyBrokerEmail({
      sender: FINTUAL,
      subject: "Reinvertimos tu dividendo de VTBBB",
      snippet: "Hola Camila, revisa tu cuenta.",
      date: "2097-10-06T13:30:00Z",
    });
    expect(bare).toMatchObject({ kind: "buy", is_transaction: true, is_complete: false, ticker: "VTBBB" });
  });

  it("parses the 2026-10 «Recibimos tu depósito» mail: a wire waiting in the Fintual balance", () => {
    const deposit = classifyBrokerEmail({
      sender: FINTUAL,
      subject: "Recibimos tu depósito",
      snippet:
        "Decide cómo lo quieres invertir. Hola Camila Recibimos tus $500.000 Decide cómo los " +
        "quieres invertir. Si no lo haces dentro de los próximos 7 días, devolveremos el depósito",
      date: "2097-10-07T15:00:00Z",
    });
    expect(deposit).toMatchObject({ kind: "deposit", is_complete: true, amount: 500000, currency: "clp" });
    const bare = classifyBrokerEmail({ sender: FINTUAL, subject: "Recibimos tu depósito", snippet: "Hola", date: "2097-10-07T15:00:00Z" });
    expect(bare).toMatchObject({ kind: "deposit", is_transaction: true, is_complete: false, amount: null });
  });

  it("parses «Compraste dólares»: dollars bought, pesos paid and the rate", () => {
    const fx = classifyBrokerEmail({
      sender: FINTUAL,
      subject: "Compraste dólares",
      snippet:
        "Hola Camila Compraste US $ 500,00 El lunes 7 de octubre a las 12:00 con tus $500.000 " +
        "pesos chilenos compraste US $ 500,00 a un tipo de cambio de $1.000,00 CLP/USD. Todo esto",
      date: "2097-10-07T15:00:00Z",
    });
    expect(fx).toMatchObject({
      kind: "wallet_funded",
      is_complete: true,
      amount: 500,
      clp_amount: 500000,
      price: 1000,
      currency: "usd",
    });
  });

  it("keeps an amount-less dividend mail as an incomplete transaction, never a silent 'other'", () => {
    const dividend = classifyBrokerEmail({
      sender: FINTUAL,
      subject: "Recibiste un dividendo de VTBBB",
      snippet: "Hola Camila, revisa tu cuenta.",
      date: "2097-10-06T02:00:00Z",
    });
    expect(dividend).toMatchObject({ kind: "dividend", is_transaction: true, is_complete: false, ticker: "VTBBB", amount: null });
  });

  it("does not count the pending order as a movement", () => {
    // "Invertiremos" is the instruction; "Invertiste" is the fill. Counting both would double.
    const order = classifyBrokerEmail({
      sender: FINTUAL,
      subject: "Invertiremos US $2,50 de tus dólares en State Street SPDR S&P 500 ETF Trust",
      date: "2025-08-06T06:00:02Z",
    });
    expect(order.kind).toBe("order_placed");
    expect(order.is_transaction).toBe(false);
  });

  it("parses a Racional purchase, including units and price from the body", () => {
    const buy = classifyBrokerEmail({
      sender: RACIONAL,
      subject: "Invertiste en Silver Trust ETF iShares (SLV)",
      snippet:
        "Tu orden de compra de Silver Trust ETF iShares (SLV) Acciones compradas 25 " +
        "Precio promedio US$50 Monto comprado US$1250 Comisión transacción US$0 Horario Mercado",
      date: "2097-07-01T16:00:00Z",
    });
    expect(buy).toMatchObject({
      broker: "racional",
      kind: "buy",
      is_transaction: true,
      ticker: "SLV",
      amount: 1250,
      price: 50,
      currency: "usd",
    });
    expect(buy.units).toBe("25");
  });

  it("reads a sale from the shared trade template (the sold column's values)", () => {
    const sell = classifyBrokerEmail({
      sender: RACIONAL,
      subject: "Vendiste Vitest Silver Trust (VITSLV)",
      snippet:
        "Tu orden de venta de Vitest Silver Trust (VITSLV) Acciones compradas Acciones vendidas 3.5 " +
        "Precio promedio US$40.1 Monto comprado Monto vendido US$140 Comisión transacción US$0 " +
        "Horario Extendido Mercado",
      date: "2097-11-23T19:00:00Z",
    });
    expect(sell).toMatchObject({
      broker: "racional",
      kind: "sell",
      is_transaction: true,
      is_complete: true,
      ticker: "VITSLV",
      amount: 140,
      price: 40.1,
      currency: "usd",
    });
    expect(sell.units).toBe("3.5");
  });

  it("reads a split notice's share counts before and after", () => {
    const split = classifyBrokerEmail({
      sender: RACIONAL,
      message_id: "<vitest-split@test>",
      subject: "VTSPL tuvo una divisi\u00f3n de acciones, y vari\u00f3 tu cantidad de Stocks \u{1F916}",
      snippet:
        "Tus acciones de VTSPL se convirtieron en 3 ***** Hola, VTSPL realiz\u00f3 una divisi\u00f3n de acciones ( https://x.example/l ) " +
        "(o stock split ), en la que cada acci\u00f3n se convirti\u00f3 en 3 acciones. Esto significa que las 12.34567891 acciones " +
        "que ten\u00edas de VTSPL pre split , ahora se convirtieron en 37.03703673 acciones post split.",
      date: "2097-11-05T05:00:00Z",
    });
    expect(split).toMatchObject({
      kind: "stock_split",
      is_transaction: true,
      is_complete: true,
      ticker: "VTSPL",
      units: "12.34567891",
      units_after: "37.03703673",
    });
    expect(toBrokerNotification(split)).toMatchObject({ kind: "stock_split", units: "12.34567891", units_after: "37.03703673" });
  });

  it("captures the wallet funding the app's movement list never shows", () => {
    const funded = classifyBrokerEmail({
      sender: RACIONAL,
      subject: "Agregaste USD $5.432,10 a tu Billetera",
      date: "2097-07-01T16:00:00Z",
    });
    // The CLP→USD conversion's USD leg.
    expect(funded).toMatchObject({
      kind: "wallet_funded",
      is_transaction: true,
      amount: 5432.10,
      currency: "usd",
    });
  });

  it("recognises deposits, portfolio buys and dividends", () => {
    expect(
      classifyBrokerEmail({
        sender: RACIONAL,
        subject: "Tu depósito de CLP $4.000.000 está listo para invertir",
        date: "2097-05-14T22:11:05Z",
      })
    ).toMatchObject({ kind: "deposit", amount: 4000000, currency: "clp", is_transaction: true });

    expect(
      classifyBrokerEmail({
        sender: RACIONAL,
        subject: "Invertiste $4.000.000 en tu Portafolio IPSA 😎",
        date: "2097-05-16T02:05:00Z",
      })
    ).toMatchObject({ kind: "portfolio_buy", amount: 4000000, currency: "clp", portfolio: null });
    const listed = (caja: string) =>
      classifyBrokerEmail({
        message_id: "<portfolio@test>",
        sender: RACIONAL,
        subject: "Invertiste $4.000.000 en tu Portafolio IPSA 😎",
        snippet: `***** El detalle de la inversión en tu Portafolio IPSA ***** ZZFUND $3.940.000 Caja $${caja} *Total* *$4.000.000* Recuerda que el 1,5% de tu depósito queda en caja`,
        date: "2097-05-15T20:00:00.000Z",
      });
    const portfolio = { positions: [{ ticker: "ZZFUND", amount: 3940000 }], cash: 60000 };
    expect(listed("60.000").portfolio).toEqual(portfolio);
    expect(toBrokerNotification(listed("60.000")).portfolio).toEqual(portfolio);
    expect(listed("59.000").portfolio).toBeNull();

    // Until 2026-09 the dividend mail named the instrument only: a nudge for the crawl.
    expect(
      classifyBrokerEmail({
        sender: RACIONAL,
        subject: "Recibiste dividendos de VEA 💸",
        date: "2097-06-23T10:00:00Z",
      })
    ).toMatchObject({ kind: "dividend", ticker: "VEA", is_transaction: true, is_complete: false, amount: null });
    // Since 2026-09-18 the subject carries the amount: complete, imports without a crawl.
    expect(
      classifyBrokerEmail({
        sender: RACIONAL,
        subject: "Recibiste USD $4,00 en dividendos de SOXX",
        date: "2097-09-18T11:00:00Z",
      })
    ).toMatchObject({
      kind: "dividend",
      ticker: "SOXX",
      // The subject figure is the GROSS dividend (Racional credits 3,40 after the 15% US
      // withholding), so it is recorded but never bookable: the event stays a nudge.
      amount: null,
      gross_amount: 4,
      currency: "usd",
      is_transaction: true,
      is_complete: false,
    });
  });

  it("never triggers on marketing, login alerts or statements", () => {
    const noise = [
      { sender: RACIONAL, subject: "🛡️ ¿Fuiste tú? Detectamos un inicio de sesión desde un nuevo dispositivo", date: "x" },
      { sender: RACIONAL, subject: "Cambia tu cuenta de Stocks a Margin y evita Alertas de Buena Fe", date: "x" },
      { sender: RACIONAL, subject: "Así se movió tu plata en junio", date: "x" },
      { sender: "newsletter@fintualist.com", subject: "¿Por qué están de moda los ETFs?", date: "x" },
      { sender: FINTUAL, subject: "Certificado de Transacciones", date: "x" },
      { sender: FINTUAL, subject: "Cartola mensual de Acciones", date: "x" },
    ];
    for (const n of noise) {
      expect(classifyBrokerEmail(n).is_transaction).toBe(false);
    }
  });

  it("files Fintual's yearly «Operación Renta» mail as a document, by the subject rule its own fetcher reads it with", () => {
    for (const subject of ["Operación Renta 2026 por tus inversiones en Fintual", "Operación renta 2025: todo lo que necesitas"]) {
      expect(fintualDj1929TaxYear(subject)).not.toBeNull();
      expect(classifyBrokerEmail({ sender: FINTUAL, subject, date: "x" })).toMatchObject({ kind: "certificate", is_transaction: false });
    }
    // No year, or another mail about taxes: no template reads it, so it stays visible.
    for (const subject of ["Operación Renta por tus inversiones", "Tu renta 2026", "Operación Renta 20260"]) {
      expect(fintualDj1929TaxYear(subject)).toBeNull();
      expect(classifyBrokerEmail({ sender: FINTUAL, subject, date: "x" }).kind).toBe("other");
    }
  });

  it("treats Racional's dividend mail as a nudge, because it carries no amount", () => {
    // "Tienes nuevos dólares en tu Billetera … acabas de ganar dividendos por tu inversión en
    // VEA" — proof it happened, but nothing to import. This is what opens the browser.
    const nudge = classifyBrokerEmail({
      sender: RACIONAL,
      subject: "Recibiste dividendos de VEA 💸",
      snippet:
        "Tienes nuevos dólares en tu Billetera Camila, acabas de ganar dividendos por tu " +
        "inversión en VEA (VEA). Ya puedes utilizarlo para comprar más Stocks.",
      date: "2097-06-23T10:00:00Z",
    });
    expect(nudge).toMatchObject({ kind: "dividend", is_transaction: true, is_complete: false });
    expect(nudge.amount).toBeNull();
  });

  it("reads a Fintual withdrawal amount out of the body, not the subject", () => {
    // The subject is just "Pagamos tu retiro de 🏦 Reserva"; the amount is in the body. Before
    // the IMAP body was decoded this parsed as an amount-less nudge and asked for a fetch.
    const paid = classifyBrokerEmail({
      sender: FINTUAL,
      subject: "Pagamos tu retiro de 🏦 Reserva",
      snippet:
        "Se pagó a tu cuenta de banco. Hola Camila Pagamos tu retiro de $2.000.000 " +
        "El lunes 08 de julio a las 11:00 pagamos tu retiro desde 🏦 Reserva. Monto $2.000.000",
      date: "2097-07-08T15:00:00Z",
    });
    expect(paid).toMatchObject({
      kind: "withdrawal_paid",
      is_transaction: true,
      is_complete: true,
      amount: 2000000,
      currency: "clp",
    });
  });

  it("reads the account a retiro was paid into, and sends it with the notification", () => {
    // The pesos went to the cuenta vista, whose number differs from the corriente's.
    const snippet = (account: string) =>
      "Se pagó a tu cuenta de banco. Hola Camila Pagamos tu retiro de $100.000 El miércoles 27 de " +
      `noviembre a las 11:00 pagamos tu retiro desde 🏦 Reserva. Monto $100.000 Destino Cuenta ${account} de ` +
      "Banco Santander El retiro se hizo desde el Fondo Mutuo Very Conservative Streep Serie A (80,1111 cuotas).";
    const paid = classifyBrokerEmail({
      message_id: "<retiro-vista@test>",
      sender: FINTUAL,
      subject: "Pagamos tu retiro de 🏦 Reserva",
      snippet: snippet("9990005005"),
      date: "2097-11-27T14:00:00Z",
    });
    expect(paid).toMatchObject({ kind: "withdrawal_paid", paid_to: "bank", destination_account: "9990005005", units: "80.1111" });
    expect(toBrokerNotification(paid)).toMatchObject({ kind: "withdrawal_paid", destination_account: "9990005005" });
    // A mail that prints no number (a retiro to the Fintual balance) states none.
    const toFintual = classifyBrokerEmail({
      message_id: "<retiro-balance@test>",
      sender: FINTUAL,
      subject: "Pagamos tu retiro de 🏦 Reserva",
      snippet: "tus $100.000 pesos chilenos quedaron disponibles para invertir en Fintual. equivalente a 70,2222 cuotas .",
      date: "2097-09-23T14:00:00Z",
    });
    expect(toFintual.destination_account).toBeNull();
    expect(toBrokerNotification(toFintual)).not.toHaveProperty("destination_account");
  });

  it("reads a retiro to the Fintual balance: destination and «equivalente a N cuotas»", () => {
    // The 2026-09-29 template: the pesos stay in Fintual for up to 7 days, and the cuota count
    // is no longer in parentheses.
    const paid = classifyBrokerEmail({
      sender: FINTUAL,
      subject: "Pagamos tu retiro de 🏦 Reserva",
      snippet:
        "Camila pagamos tu retiro de 🏦 Reserva Hola Camila Pagamos tu retiro de $100.000 El " +
        "lunes 23 de septiembre a las 11:00 tus $100.000 pesos chilenos quedaron disponibles para " +
        "invertir en Fintual. Se retiró de 🏦 Reserva : $100.000 desde Fondo Mutuo Very " +
        "Conservative Streep Serie A, equivalente a 70,2222 cuotas . Decide cómo lo quieres invertir.",
      date: "2097-09-23T14:00:00Z",
    });
    expect(paid).toMatchObject({
      kind: "withdrawal_paid",
      is_complete: true,
      amount: 100000,
      units: "70.2222",
      paid_to: "fintual",
    });
  });

  it("reads the goal a retiro was paid from, emoji and all", () => {
    const goal = (subject: string) => classifyBrokerEmail({ sender: FINTUAL, subject, date: "2097-08-07T19:00:00Z" }).goal_name;
    expect(goal("Pagamos tu retiro de 🏦 Reserva")).toBe("Reserva");
    expect(goal("Pagamos tu retiro de 💰 Meta Retiro")).toBe("Meta Retiro");
    expect(goal("Pagamos tu retiro")).toBeNull();
  });

  it("names the fund a buy bought, HTML entities decoded", () => {
    const buy = classifyBrokerEmail({
      sender: FINTUAL,
      subject: "Invertiste US $2,50 dólares en 0,005555555 acciones de State Street SPDR S&amp;P 500 ETF Trust",
      date: "2025-08-06T13:30:00Z",
    });
    expect(buy.fund_name).toBe("State Street SPDR S&P 500 ETF Trust");
  });

  it("sends each broker's money mails, collapsed and oldest first, as canonical notifications", () => {
    const scan = scanBrokerEmails([
      { message_id: "<b>", sender: RACIONAL, subject: "Recibiste dividendos de VEA 💸", date: "2097-09-22T10:00:00.000Z" },
      { message_id: "<a>", sender: RACIONAL, subject: "Tu depósito de CLP $1.000.000 está listo para invertir", date: "2097-09-01T12:00:00.000Z" },
      { message_id: "<n>", sender: RACIONAL, subject: "Así se movió tu plata en junio", date: "2097-07-01T12:00:00.000Z" },
      { message_id: "<u>", sender: RACIONAL, subject: "Una plantilla que nadie lee", date: "2097-07-02T12:00:00.000Z" },
      { message_id: "<f>", sender: FINTUAL, subject: "Recibiste un dividendo de SPY por 2,50 dólares", date: "2025-08-06T06:00:00Z" },
    ]);
    expect(scan.unrecognised.map((e) => e.message_id)).toEqual(["<u>"]);
    const racional = brokerNotificationsFromScan(scan, "racional");
    expect(racional.map((n) => [n.message_id, n.kind, n.amount])).toEqual([
      ["<a>", "deposit", 1_000_000],
      ["<b>", "dividend", null],
    ]);
    expect(brokerNotificationsFromScan(scan, "fintual")[0]).toMatchObject({
      kind: "dividend",
      ticker: "SPY",
      amount: 2.5,
      occurred_at: "2025-08-06T06:00:00.000Z",
    });
  });

  it("names a retiro to the Fintual balance the broker's balance, and refuses a mail with no id", () => {
    const paid = classifyBrokerEmail({
      message_id: "<p>",
      sender: FINTUAL,
      subject: "Pagamos tu retiro de 🏦 Reserva",
      snippet:
        "Pagamos tu retiro de $100.000 El lunes 23 de septiembre a las 11:00 tus $100.000 pesos chilenos " +
        "quedaron disponibles para invertir en Fintual. … Serie A, equivalente a 70,2222 cuotas .",
      date: "2097-09-23T14:00:00Z",
    });
    expect(toBrokerNotification(paid).paid_to).toBe("broker_balance");
    expect(() => toBrokerNotification({ ...paid, message_id: null })).toThrow(/no Message-ID/);
  });

  it("collapses a mail staged in several scan files to its richest parse", () => {
    const retiro = {
      sender: FINTUAL,
      subject: "Pagamos tu retiro de 🏦 Reserva",
      date: "2097-08-31T15:00:00Z",
    };
    const body =
      "Pagamos tu retiro de $100.000 desde 🏦 Reserva. El retiro se hizo desde el Fondo Mutuo " +
      "Very Conservative Streep Serie A (60,3333 cuotas).";
    const events = [
      // Short-preview copy from an older scan: amount only, no cuotas.
      classifyBrokerEmail({ ...retiro, message_id: "<m1>", snippet: "Pagamos tu retiro de $100.000" }),
      classifyBrokerEmail({ ...retiro, message_id: "<m1>", snippet: body }),
      // A different mail, same everything else — a real second retiro.
      classifyBrokerEmail({ ...retiro, message_id: "<m2>", snippet: body, date: "2097-08-31T16:00:00Z" }),
      // Hand-built input with no id passes through untouched.
      classifyBrokerEmail({ ...retiro, snippet: body }),
    ];
    const collapsed = collapseBrokerEmailEventsByMessageId(events);
    expect(collapsed).toHaveLength(3);
    const m1 = collapsed.find((e) => e.message_id === "<m1>")!;
    expect(m1.units).toBe("60.3333");
    expect(collapsed.filter((e) => e.message_id === "<m2>")).toHaveLength(1);
    expect(collapsed.filter((e) => e.message_id == null)).toHaveLength(1);
  });
});

// Real 2026-08-25 template excerpts (amounts anonymized to synthetic values).
const CONVERSION_SNIPPET =
  "*** Agregaste dólares a Billetera de Stocks *** Camila, tus $1.000,00 dólares ya están en " +
  "tránsito a tu cuenta de inversión en Estados Unidos, y te aparecerán en tu Poder de Compra " +
  "( https://example.test ) para invertir en Stocks. Estos dólares los compraste con tu " +
  "depósito de $1.000.000, a un precio promedio de $1.000,00 por dólar.";

const BUY_SNIPPET_MARGIN_ERA =
  "*** Tu orden de compra de Vitest Semis ETF (VITSOX) *** Acciones compradas Acciones " +
  "vendidas 2.5 Precio promedio US$400 Monto comprado Monto vendido US$1000 " +
  "Comisión transacción US$0 Horario Extendido Mercado";

describe("brokerEmail — mail no template reads", () => {
  it("files known non-movement templates as notices, so only new templates stay unclassified", () => {
    for (const [sender, subject] of [
      [FINTUAL, "Tus dólares generaron intereses"],
      [FINTUAL, "Pagamos tu retiro en dólares"],
      [FINTUAL, "Cancelaste tu compra de ANT"],
      [RACIONAL, "Tu cuenta de Stocks ya es Margin"],
    ] as const) {
      expect(classifyBrokerEmail({ sender, subject, date: "2026-12-01T12:00:00Z" }).kind, subject).toBe("notice");
    }
    expect(classifyBrokerEmail({ sender: FINTUAL, subject: "Pediste comprar ANT", date: "2026-12-01T12:00:00Z" }).kind).toBe("order_placed");
  });

  it("sends each unclassified mail once, oldest first, marking the ones whose subject names money", () => {
    const sale = { message_id: "<s>", sender: FINTUAL, subject: "Te devolvimos US $ 12,30 de comisión", date: "2026-12-21T14:35:00Z" };
    const scan = scanBrokerEmails([
      sale,
      { ...sale, snippet: "Te devolvimos la comisión de tu compra" },
      { message_id: "<m>", sender: FINTUAL, subject: "Una novedad para ti", date: "2026-12-20T10:00:00Z" },
      { message_id: "<r>", sender: RACIONAL, subject: "Otra novedad", date: "2026-12-20T10:00:00Z" },
    ]);
    expect(unclassifiedFromScan(scan, "fintual")).toEqual([
      { message_id: "<m>", occurred_at: "2026-12-20T10:00:00.000Z", subject: "Una novedad para ti", snippet: null, money_words: false },
      // Its copies collapse to one, keeping the longer preview.
      { message_id: "<s>", occurred_at: "2026-12-21T14:35:00.000Z", subject: sale.subject, snippet: "Te devolvimos la comisión de tu compra", money_words: true },
    ]);
    expect(unclassifiedFromScan(scan, "racional").map((u) => u.message_id)).toEqual(["<r>"]);
  });

  it("reads the «Vendiste N acciones de <fund>» sale from its body, and refuses a commission it cannot book", () => {
    const subject = "Vendiste 12,5 acciones de Vitest Corp";
    const body = (commission: string) =>
      `${subject} Hola Vendiste ${subject.slice(9)} Cantidad de acciones 12,5 Precio por acción US $ 80,00 ` +
      `Total US $ 1.000,00 Comisión US $ ${commission} Recibiste US $ 1.000,00 Si tienes dudas responde este correo`;
    const sale = classifyBrokerEmail({ message_id: "<s>", sender: FINTUAL, subject, snippet: body("0,00"), date: "2026-12-21T14:35:00Z" });
    expect(sale).toMatchObject({ kind: "sell", units: "12.5", amount: 1000, price: 80, fund_name: "Vitest Corp", is_complete: true });
    expect(() => classifyBrokerEmail({ sender: FINTUAL, subject, snippet: body("1,00"), date: "2026-12-21T14:35:00Z" })).toThrow(/commission/);
    const cut = classifyBrokerEmail({ sender: FINTUAL, subject, snippet: subject, date: "2026-12-21T14:35:00Z" });
    expect(cut).toMatchObject({ kind: "sell", amount: null, is_complete: false });
  });

  it("reads an amount, a currency or a trade verb as money in a subject", () => {
    expect(subjectNamesMoney("Recibiste US $ 12,30")).toBe(true);
    expect(subjectNamesMoney("Vendiste tus cuotas")).toBe(true);
    expect(subjectNamesMoney("Nueva función en la app")).toBe(false);
  });
});

describe("brokerEmail — 2026-08 Racional templates", () => {
  it("parses the Margin-era buy body with interleaved column headers", () => {
    const buy = classifyBrokerEmail({
      sender: RACIONAL,
      subject: "Invertiste en Vitest Semis ETF (VITSOX)",
      snippet: BUY_SNIPPET_MARGIN_ERA,
      date: "2097-08-25T16:00:00.000Z",
    });
    expect(buy).toMatchObject({
      kind: "buy",
      is_transaction: true,
      is_complete: true,
      ticker: "VITSOX",
      amount: 1000,
      price: 400,
      currency: "usd",
    });
    expect(buy.units).toBe("2.5");
  });

  it("reads the conversion's CLP leg from the body (digit-terminated, sentence comma excluded)", () => {
    const funded = classifyBrokerEmail({
      sender: RACIONAL,
      subject: "Agregaste USD $1.000,00 a tu Billetera",
      snippet: CONVERSION_SNIPPET,
      date: "2097-08-25T16:00:00.000Z",
    });
    expect(funded).toMatchObject({
      kind: "wallet_funded",
      amount: 1000,
      currency: "usd",
      clp_amount: 1_000_000,
    });
  });
});
