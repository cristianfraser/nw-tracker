import { describe, expect, it } from "vitest";
import {
  brokerNotificationsFromScan,
  classifyBrokerEmail,
  scanBrokerEmails,
  toBrokerNotification,
} from "./brokerEmail.js";
import { chileWallClockIso, yearlessSpanishDate } from "./mailFields.js";

/** Synthetic mails in the layouts of Fintual's peso retiro request and its cancellation. */
const mail = (subject: string, snippet: string, date: string, id = "<vitest-peso-retiro@test>") => ({
  message_id: id,
  sender: "hola@fintual.com",
  subject,
  snippet,
  date,
});

/** To the bank (the 2026-08 layout). */
const toBank = (opts: { requested: string; receive: string; cancel: string; amount?: string }) =>
  `Hola Ana Nos pediste retirar $${opts.amount ?? "1.234.000"} El ${opts.requested} nos pediste un retiro de ` +
  `$${opts.amount ?? "1.234.000"} pesos chilenos desde tu inversión 🐷 Ahorro Casa. Lo recibirás el ${opts.receive} ` +
  `antes de las 18:00 en tu cuenta 1234567890 del Banco Santander. Puedes cancelarlo en retiros pendientes antes ` +
  `${opts.cancel} a las 11:59 hrs Se retirará de: Fondo Mutuo Sintético Serie A Si tienes cualquier duda responde este correo.`;

/** To the Fintual balance (the layout since 2026-09-27). */
const toBalance =
  "Ana nos pediste retirar $100.000 Hola Ana Pediste retirar $100.000 El domingo 20 de septiembre a las 21:05 pediste " +
  "un retiro de $100.000 pesos chilenos desde 🐷 Ahorro Casa . Se retirará de: Fondo Mutuo Sintético Serie A Quedará " +
  "disponible para invertir en Fintual el martes 22 de septiembre antes de las 18:00. El monto final podría variar según " +
  "el valor cuota de los fondos al día de cierre. Puedes cancelarlo en retiros pendientes antes del lunes 21 de " +
  "septiembre a las 11:59. Todo esto corresponde a Ana.";

/** The 2024 layout («Pediste un retiro de …», «$ 1.234.000», «desde tu objetivo», the amount may vary). */
const layout2024 =
  "Hola Ana Nos pediste retirar El miércoles 20 de noviembre a las 09:30 nos pediste un retiro de $ 1.950.000 pesos " +
  "chilenos desde tu objetivo 🐷 Ahorro Casa. Lo recibirás el viernes 22 de noviembre antes de las 18:00 en tu cuenta " +
  "1234567890 del Banco Santander. Puedes cancelarlo en retiros pendientes antes del 21 de noviembre a las 11:59 hrs " +
  "👀 El monto final podría variar según el valor cuota del día de cierre. Se retirará de: Fondo Mutuo Sintético Serie A " +
  "Si tienes cualquier duda responde este correo.";

const cancellation = (title: { day: string; time: string }, order: string) =>
  `Hola Ana El retiro de fondos de tu objetivo "🐷 Ahorro Casa" que solicitaste el ${title.day} de noviembre a las ` +
  `${title.time} de $ 321.000 ha quedado cancelado Número de Orden: 7654321 Fecha de Orden: ${order} ` +
  "Todo esto corresponde a Ana.";

describe("yearless Spanish dates", () => {
  it("takes the next such date for a day ahead, rolling the year over", () => {
    expect(yearlessSpanishDate("2026-12-30", { day: "4", month: "enero", weekday: "lunes" }, "on_or_after")).toBe("2027-01-04");
    expect(yearlessSpanishDate("2026-08-05", { day: "7", month: "agosto" }, "on_or_after")).toBe("2026-08-07");
  });

  it("takes the latest such date for the request's own day", () => {
    expect(yearlessSpanishDate("2027-01-01", { day: "31", month: "diciembre" }, "on_or_before")).toBe("2026-12-31");
    expect(yearlessSpanishDate("2026-08-05", { day: "05", month: "agosto", weekday: "miércoles" }, "on_or_before")).toBe("2026-08-05");
  });

  it("refuses a printed weekday that is not the date's", () => {
    expect(yearlessSpanishDate("2026-08-05", { day: "7", month: "agosto", weekday: "jueves" }, "on_or_after")).toBeNull();
  });

  it("reads a Chile minute with the offset in force", () => {
    expect(chileWallClockIso("2026-08-12", 10, 15)).toBe("2026-08-12T10:15:00-04:00");
    expect(chileWallClockIso("2026-09-20", 21, 5)).toBe("2026-09-20T21:05:00-03:00");
  });
});

describe("Fintual peso retiro request", () => {
  it("reads the bank layout", () => {
    const e = classifyBrokerEmail(
      mail(
        "Pediste retirar de 🐷 Ahorro Casa",
        toBank({ requested: "miércoles 12 de agosto a las 10:15", receive: "viernes 14 de agosto", cancel: "del 13 de agosto" }),
        "2026-08-12T14:15:30.000Z"
      )
    );
    expect(e).toMatchObject({
      kind: "withdrawal_requested",
      is_transaction: true,
      is_complete: true,
      goal_name: "Ahorro Casa",
      fund_name: "Fondo Mutuo Sintético Serie A",
      amount: 1234000,
      currency: "clp",
      requested_at: "2026-08-12T10:15:00-04:00",
      due_on: "2026-08-14",
      cancel_until: "2026-08-13T11:59:00-04:00",
      paid_to: "bank",
      destination_account: "1234567890",
      amount_final: true,
    });
    expect(toBrokerNotification(e)).toMatchObject({
      kind: "withdrawal_requested",
      goal_name: "Ahorro Casa",
      paid_to: "bank",
      destination_account: "1234567890",
      due_on: "2026-08-14",
      requested_at: "2026-08-12T10:15:00-04:00",
      cancel_until: "2026-08-13T11:59:00-04:00",
      amount_final: true,
    });
  });

  it("reads «antes de hoy» as the mail's Chile day", () => {
    const e = classifyBrokerEmail(
      mail(
        "Pediste retirar de 🐷 Ahorro Casa",
        toBank({ requested: "martes 25 de agosto a las 00:40", receive: "miércoles 26 de agosto", cancel: "de hoy" }),
        "2026-08-25T04:40:33.000Z"
      )
    );
    expect(e).toMatchObject({ is_complete: true, cancel_until: "2026-08-25T11:59:00-04:00", requested_at: "2026-08-25T00:40:00-04:00" });
  });

  it("reads the Fintual-balance layout, whose amount may vary", () => {
    const e = classifyBrokerEmail(mail("Pediste retirar desde 🐷 Ahorro Casa", toBalance, "2026-09-21T00:05:41.000Z"));
    expect(e).toMatchObject({
      is_complete: true,
      goal_name: "Ahorro Casa",
      amount: 100000,
      paid_to: "fintual",
      destination_account: null,
      due_on: "2026-09-22",
      cancel_until: "2026-09-21T11:59:00-03:00",
      requested_at: "2026-09-20T21:05:00-03:00",
      amount_final: false,
    });
    expect(toBrokerNotification(e)).toMatchObject({ paid_to: "broker_balance", amount_final: false });
  });

  it("reads the 2024 subject and layout", () => {
    const e = classifyBrokerEmail(mail("Pediste un retiro de 🐷 Ahorro Casa", layout2024, "2024-11-20T12:30:28.000Z"));
    expect(e).toMatchObject({
      kind: "withdrawal_requested",
      is_complete: true,
      goal_name: "Ahorro Casa",
      amount: 1950000,
      requested_at: "2024-11-20T09:30:00-03:00",
      due_on: "2024-11-22",
      cancel_until: "2024-11-21T11:59:00-03:00",
      paid_to: "bank",
      amount_final: false,
    });
  });

  it("rolls the expected day into next year", () => {
    const e = classifyBrokerEmail(
      mail(
        "Pediste retirar de 🐷 Ahorro Casa",
        toBank({ requested: "miércoles 30 de diciembre a las 10:00", receive: "lunes 4 de enero", cancel: "del 31 de diciembre" }),
        "2026-12-30T13:00:05.000Z"
      )
    );
    expect(e).toMatchObject({ is_complete: true, due_on: "2027-01-04", cancel_until: "2026-12-31T11:59:00-03:00" });
  });

  it("stays incomplete when a date does not read, never guessed", () => {
    const wrongWeekday = classifyBrokerEmail(
      mail(
        "Pediste retirar de 🐷 Ahorro Casa",
        toBank({ requested: "miércoles 12 de agosto a las 10:15", receive: "jueves 14 de agosto", cancel: "del 13 de agosto" }),
        "2026-08-12T14:15:30.000Z"
      )
    );
    expect(wrongWeekday.due_on).toBeNull();
    expect(wrongWeekday.is_complete).toBe(false);
    const noBody = classifyBrokerEmail(mail("Pediste retirar de 🐷 Ahorro Casa", "Hola Ana", "2026-08-12T14:15:30.000Z"));
    expect(noBody).toMatchObject({ kind: "withdrawal_requested", is_complete: false, goal_name: "Ahorro Casa", amount: null });
  });
});

describe("Fintual retiro cancellation", () => {
  it("names its request by goal, amount and request minute", () => {
    const e = classifyBrokerEmail(
      mail(
        "Solicitud de retiro cancelada",
        cancellation({ day: " 12", time: "11:20" }, "miércoles 12 de noviembre de 2025 11:20 GMT -03:00"),
        "2025-11-12T14:35:16.000Z"
      )
    );
    expect(e).toMatchObject({
      kind: "withdrawal_cancelled",
      is_transaction: true,
      is_complete: true,
      goal_name: "Ahorro Casa",
      amount: 321000,
      currency: "clp",
      requested_at: "2025-11-12T11:20:00-03:00",
      order_number: "7654321",
    });
    expect(toBrokerNotification(e)).toMatchObject({
      kind: "withdrawal_cancelled",
      requested_at: "2025-11-12T11:20:00-03:00",
      order_number: "7654321",
    });
  });

  it("leaves the request minute out when the title and the order date disagree", () => {
    const e = classifyBrokerEmail(
      mail(
        "Solicitud de retiro cancelada",
        cancellation({ day: "12", time: "11:21" }, "miércoles 12 de noviembre de 2025 11:20 GMT -03:00"),
        "2025-11-12T14:35:16.000Z"
      )
    );
    expect(e.requested_at).toBeNull();
    expect(e.is_complete).toBe(false);
  });

  it("is sent with the money notifications", () => {
    const scan = scanBrokerEmails([
      mail(
        "Solicitud de retiro cancelada",
        cancellation({ day: "12", time: "11:20" }, "miércoles 12 de noviembre de 2025 11:20 GMT -03:00"),
        "2025-11-12T14:35:16.000Z",
        "<vitest-cancel@test>"
      ),
      mail("Pediste retirar desde 🐷 Ahorro Casa", toBalance, "2026-09-21T00:05:41.000Z", "<vitest-request@test>"),
    ]);
    expect(brokerNotificationsFromScan(scan, "fintual").map((n) => n.kind)).toEqual(["withdrawal_cancelled", "withdrawal_requested"]);
  });
});

describe("Fintual retiro cancellation in Chile's winter", () => {
  it("reads the request minute under Santiago's own offset, whatever offset the mail prints", () => {
    const e = classifyBrokerEmail(
      mail(
        "Solicitud de retiro cancelada",
        cancellation({ day: "15", time: "12:47" }, "miércoles 15 de julio de 2026 12:47 GMT -03:00").replace(/noviembre/g, "julio"),
        "2026-07-15T18:00:00.000Z"
      )
    );
    // July is winter in Santiago (−04:00): the instant the request mail names for 12:47.
    expect(e.requested_at).toBe("2026-07-15T12:47:00-04:00");
  });
});
