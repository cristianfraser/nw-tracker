import { describe, expect, it } from "vitest";
import { classifyBrokerEmail, scanBrokerEmails, toBrokerNotification } from "./brokerEmail.js";

/** Synthetic mails in the layouts Fintual's fund mails have had since 2018. */
const read = (subject: string, snippet: string, date = "2022-12-15T18:20:00.000Z", sender = "hola@fintual.com") =>
  classifyBrokerEmail({ message_id: "<vitest-fund-mail@test>", sender, subject, snippet, date })!;

/** A stored body: its text part and its HTML part, MIME headers between. */
const twoCopies = (text: string, html = text) =>
  `----==_mimepart_1 Content-Type: text/plain; charset=UTF-8 ${text} ----==_mimepart_1 Content-Type: text/html; charset=UTF-8 Hola Ana ${html} ----==_mimepart_1--`;

const line = (goal_name: string | null, amount: number, units: string, serie: string | null = "A", apv_regime: "a" | "b" | null = null) => ({
  goal_name,
  fund_name: "Sintético Uno",
  serie,
  apv_regime,
  amount,
  units,
});

describe("Fintual «Invertimos tu …»", () => {
  it("2018: no goal, the cuotas only in the HTML copy", () => {
    const e = read(
      "Invertimos tu depósito",
      twoCopies("Invertimos tu depósito de $123.000 en: - Sintético Uno: $ 123.000", "Inversión OK Tu dinero se distribuyó así Fondo Mutuo Sintético Uno: $ 123.000 (cuotas: 101,2345) Equipo"),
      "2018-09-12T15:00:00.000Z"
    );
    expect(e).toMatchObject({ kind: "goal_investment", is_complete: true, funded_from: "deposit", amount: 123000, allocations: [line(null, 123000, "101.2345", null)] });
  });

  it("2019: the goal over its fund", () => {
    const e = read(
      "Invertimos tu depósito",
      twoCopies("Tu dinero se distribuyó así: - Retiro Uno APV-A: - Fondo Mutuo Sintético Uno (serie APV) : $ 321.000 (cuotas: 271,8000) Por temas regulatorios"),
      "2019-06-12T15:00:00.000Z"
    );
    expect(e.allocations).toEqual([line("Retiro Uno APV-A", 321000, "271.8000", "APV", "a")]);
  });

  it("2022: the day and minute, goals with subtotals, each its own régimen", () => {
    const e = read(
      "Invertimos tu depósito",
      twoCopies(
        "El jueves 15 de diciembre a las 12:34 tus $ 710.000 pesos chilenos se distribuyeron de la siguiente forma: " +
          "- Retiro Uno APV-A ($ 510.000): - $ 510.000 Fondo Mutuo Sintético Uno Serie APV: 1.333,4440 cuotas. " +
          "- Retiro Dos APV-B ($ 200.000): - $ 200.000 Fondo Mutuo Sintético Uno Serie APV: 77,1230 cuotas. Todo esto corresponde a Ana"
      )
    );
    expect(e).toMatchObject({ amount: 710000, executed_on: "2022-12-15", executed_at: "2022-12-15T12:34:00-03:00" });
    expect(e.allocations).toEqual([line("Retiro Uno APV-A", 510000, "1333.4440", "APV", "a"), line("Retiro Dos APV-B", 200000, "77.1230", "APV", "b")]);
    expect(toBrokerNotification(e)).toMatchObject({ kind: "goal_investment", funded_from: "deposit", allocations: e.allocations });
  });

  it("from the balance, with and without the broker's name before the subject", () => {
    for (const subject of ["Invertimos tu plata en 🐷 Ahorro Casa", "[Fintual] Invertimos tu plata en 🐷 Ahorro Casa"]) {
      const e = read(
        subject,
        "El jueves 15 de diciembre a las 12:34 tus $ 710.000 pesos chilenos se invirtieron de la siguiente forma: - 🐷 Ahorro Casa: - $ 710.000 al Fondo Mutuo Sintético Uno Serie A: 222,3330 cuotas. Todo esto corresponde"
      );
      expect(e).toMatchObject({ kind: "goal_investment", funded_from: "broker_balance", allocations: [line("Ahorro Casa", 710000, "222.3330")] });
    }
  });

  it("the State's bonus, whose sentence states the régimen its goal line leaves out", () => {
    const e = read(
      "Invertimos tu beneficio del Estado",
      "El jueves 15 de diciembre a las 12:34 invertimos $ 300.000 pesos chilenos del beneficio del Estado en tu APV-A así: Retiro Uno $ 300.000 al Fondo Mutuo Sintético Uno Serie APV: 88,1000 cuotas Todo esto corresponde"
    );
    expect(e).toMatchObject({ funded_from: "state_bonus", allocations: [line("Retiro Uno APV-A", 300000, "88.1000", "APV", "a")] });
  });

  it("throws when the lines do not add up to what the mail states, and stays incomplete with no line", () => {
    const text = (sub: string) =>
      `El jueves 15 de diciembre a las 12:34 tus $ 710.000 pesos chilenos se distribuyeron de la siguiente forma: - Ahorro Casa ($ ${sub}): - $ 500.000 Fondo Mutuo Sintético Uno Serie A: 1,5 cuotas. Todo esto`;
    expect(() => read("Invertimos tu depósito", text("500.000"))).toThrow(/add up to 500000, the mail says 710000/);
    expect(() => read("Invertimos tu depósito", text("710.000"))).toThrow(/lines of a goal/);
    expect(read("Invertimos tu depósito", "Hola Ana").is_complete).toBe(false);
  });
});

describe("Fintual's paid retiros and moves", () => {
  const paid = "El miércoles 30 de noviembre a las 10:00 nos pediste un retiro desde tu objetivo 🐷 Ahorro Casa. El retiro se realizó de la siguiente forma: Fondo Mutuo Sintético Uno Serie A, equivalentes a 1234.5678 cuotas. La transferencia se hizo a la cuenta 1234567890 del Banco Santander.";

  it("«Te transferimos»: the goal, the cuotas with a decimal dot, the account", () => {
    expect(read("Te transferimos $ 1.500.000", twoCopies(paid))).toMatchObject({
      kind: "withdrawal_paid", amount: 1500000, goal_name: "Ahorro Casa", units: "1234.5678", paid_to: "bank", destination_account: "1234567890",
    });
  });

  it("«Te depositamos» of 2020 prints no account", () => {
    const e = read("[Fintual] Te depositamos $ 1.500.000", 'Te transferimos los $ 1.500.000 que nos pediste retirar del objetivo: "Ahorro Casa" . El retiro se realizó de: - Fondo Mutuo Sintético Uno (serie A): 1.234,5678 cuotas.');
    expect(e).toMatchObject({ kind: "withdrawal_paid", amount: 1500000, goal_name: "Ahorro Casa", units: "1234.5678", destination_account: null });
  });

  it("«Movimos»: both goals, and only the cuotas sold", () => {
    const e = read(
      "Movimos $ 1.234.000 a 🏦 Viaje",
      twoCopies("El jueves 10 de abril a las 12:34 nos pediste un movimiento desde tu objetivo Ahorro a Casa a 🏦 Viaje. El movimiento se realizó de la siguiente forma: Fondo Mutuo Sintético Uno Serie A, equivalentes a 345.678 cuotas. Y lo reinvertimos así: Fondo Mutuo Sintético Dos Serie A: $ 1.234.000")
    );
    expect(e).toMatchObject({ kind: "goal_transfer", amount: 1234000, goal_name: "Ahorro a Casa", to_goal_name: "Viaje", units: "345.678" });
  });

  it("a returned balance names the account it went to", () => {
    const e = read("Devolvimos tu saldo disponible", "Transferimos los $1.234.000 pesos chilenos que nos pediste devolver de tu disponible. La transferencia se hizo el miércoles 08 de julio de 2026 a las 15:00 a tu cuenta 1234567890 del Banco Santander.");
    expect(toBrokerNotification(e)).toMatchObject({ kind: "cash_returned", destination_account: "1234567890" });
  });
});

describe("Fintual's announced deposits", () => {
  it.each([
    ["Tu depósito se asignó a 'Ahorro Casa'", 'Tu depósito de $ 432.100 llegó y se va a invertir, en tu objetivo "Ahorro Casa", así:', "Ahorro Casa"],
    ["Tu depósito se asignó", "El viernes 14 de abril a las 12:34 recibimos tu transferencia de $ 432.100 pesos chilenos", null],
    ["¿Dónde asignamos tu depósito de $ 432.100 del día 01 de septiembre?", "", null],
    ["Elige dónde asignar tu depósito de $ 432.100 del día 01 de septiembre", "", null],
    ["Recibimos un depósito tuyo", "Recibimos un depósito por $432.100", null],
    ["Pediste traspasar desde tu cuenta de banco", "Pediste traspasar $432.100 a Fintual desde tu cuenta 1234567890 del Banco Santander", null],
  ])("%s", (subject, body, goal) => {
    // Its subject's day is UTC's: on the evening of 31 September it prints 1 September, and no day is taken from it.
    expect(read(subject, body, "2019-09-01T01:30:00.000Z")).toMatchObject({ kind: "deposit_announced", amount: 432100, goal_name: goal, executed_on: null });
  });
});

describe("stocks and Racional's older mails", () => {
  it("a buy with no «US $» and a price rounded by four decimals of a share", () => {
    const e = read("Invertiste 1,70 dólares en 0,0033 acciones de Fondo Sintético ETF", "La compra fue a US $ 515,15 la acción, equivalente a 0,0033 acciones.");
    expect(e).toMatchObject({ kind: "buy", amount: 1.7, units: "0.0033", price: 515.15 });
    expect(() => read("Invertiste 170,00 dólares en 0,0033 acciones de Fondo Sintético ETF", "La compra fue a US $ 515,15 la acción")).toThrow();
  });

  it("dollars bought with a deposit, and the deposit", () => {
    const from = (subject: string, body: string) => read(subject, body, "2026-03-03T15:00:00.000Z", "racional@racional.cl");
    expect(from("Aumentaste los dólares de tu Billetera 💸", "tus $66,60 dólares ya están en tránsito. Estos dólares los compraste con tu depósito de $61.000, a un precio promedio de $915,92 por dólar.")).toMatchObject({
      kind: "wallet_funded", amount: 66.6, currency: "usd", clp_amount: 61000, price: 915.92,
    });
    expect(from("Realizaste un depósito a tu Billetera de Stocks 🏦", "Depositaste $61.000 a tu Billetera de Stocks")).toMatchObject({ kind: "deposit", amount: 61000, currency: "clp" });
  });
});

it("a mail fetched whole replaces the copy staged cut", () => {
  const mail = { message_id: "<vitest-cut@test>", sender: "hola@fintual.com", subject: "Recibimos tu depósito", date: "2026-03-03T15:00:00.000Z" };
  const scan = scanBrokerEmails([
    { ...mail, snippet: "96 :root { color-scheme: light dark; }" },
    { ...mail, snippet: "96 :root { color-scheme: light dark; } Recibimos tus $1.234.000" },
  ]);
  expect(scan.transactions).toMatchObject([{ amount: 1234000, is_complete: true }]);
});
