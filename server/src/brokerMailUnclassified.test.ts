import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { UnclassifiedBrokerMail } from "nw-tracker-contracts";
import { resolveAppMessagesByHand } from "./appMessages.js";
import { db } from "./db.js";
import { brokerMailConditionKey, settleUnclassifiedBrokerMail } from "./brokerMailUnclassified.js";
import { applyBrokerNotifications } from "./brokerNotificationsApply.js";
import { rolledBack } from "./ingestReceiver.js";

const sale: UnclassifiedBrokerMail = {
  message_id: "<vitest-unclassified-sale>",
  occurred_at: "2037-01-20T14:35:00.000Z",
  subject: "Vendiste 3,5 acciones de Vitest Corp",
  snippet: "Cantidad de acciones 3,5 Precio por acción US $ 20,00 Total US $ 70,00 Recibiste US $ 70,00",
  money_words: true,
};
const news: UnclassifiedBrokerMail = {
  message_id: "<vitest-unclassified-news>",
  occurred_at: "2037-01-19T10:00:00.000Z",
  subject: "Una novedad para ti",
  snippet: null,
  money_words: false,
};
const keyOf = (m: UnclassifiedBrokerMail) => brokerMailConditionKey("fintual", m.message_id);

function messages(m: UnclassifiedBrokerMail): { open: number; all: number } {
  return db
    .prepare(
      `SELECT COUNT(*) AS "all", COALESCE(SUM(resolved_at IS NULL), 0) AS open FROM app_messages WHERE condition_key = ?`
    )
    .get(keyOf(m)) as { open: number; all: number };
}

function cleanUp() {
  for (const m of [sale, news]) {
    db.prepare(`DELETE FROM app_messages WHERE condition_key = ?`).run(keyOf(m));
    db.prepare(`DELETE FROM broker_mail_unclassified WHERE condition_key = ?`).run(keyOf(m));
  }
}

describe("settleUnclassifiedBrokerMail", () => {
  beforeEach(cleanUp);
  afterAll(cleanUp);

  it("notifies each mail once and lists the open ones", () => {
    const first = settleUnclassifiedBrokerMail("fintual", [news, sale]);
    expect(first.notified.sort()).toEqual([keyOf(news), keyOf(sale)].sort());
    expect(first.open.map((o) => [o.message_id, o.money_words])).toEqual([
      [news.message_id, false],
      [sale.message_id, true],
    ]);
    const again = settleUnclassifiedBrokerMail("fintual", [news, sale]);
    expect(again.notified).toEqual([]);
    expect(messages(sale)).toEqual({ open: 1, all: 1 });
  });

  it("keeps a hand resolve: the mail is no longer open and is not notified again", () => {
    settleUnclassifiedBrokerMail("fintual", [sale]);
    expect(resolveAppMessagesByHand(keyOf(sale))).toBe(1);
    const after = settleUnclassifiedBrokerMail("fintual", [sale]);
    expect(after.open).toEqual([]);
    expect(after.notified).toEqual([]);
    expect(messages(sale)).toEqual({ open: 0, all: 1 });
  });

  it("resolves a mail a later send no longer lists, and notifies it anew if it comes back", () => {
    settleUnclassifiedBrokerMail("fintual", [news, sale]);
    const later = settleUnclassifiedBrokerMail("fintual", [news]);
    expect(later.resolved).toEqual([keyOf(sale)]);
    expect(messages(sale)).toEqual({ open: 0, all: 1 });
    expect(settleUnclassifiedBrokerMail("fintual", [news, sale]).notified).toEqual([keyOf(sale)]);
  });
});

describe("broker.notifications carries the unclassified list", () => {
  beforeEach(cleanUp);
  afterAll(cleanUp);
  const count = () =>
    (db.prepare(`SELECT COUNT(*) AS n FROM broker_mail_unclassified WHERE condition_key = ?`).get(keyOf(news)) as { n: number }).n;

  it("judges the list when the payload carries it, nothing when it does not, and a dry run writes nothing", () => {
    expect(rolledBack(() => applyBrokerNotifications({ broker: "fintual", notifications: [], unclassified: [news] })).unclassified?.notified).toEqual([
      keyOf(news),
    ]);
    expect(count()).toBe(0);
    expect(messages(news).all).toBe(0);
    expect(applyBrokerNotifications({ broker: "fintual", notifications: [], unclassified: [news] }).unclassified?.open.map((o) => o.message_id)).toEqual([
      news.message_id,
    ]);
    const without = applyBrokerNotifications({ broker: "fintual", notifications: [] });
    expect(without.unclassified).toBeUndefined();
    expect(messages(news)).toEqual({ open: 1, all: 1 });
  });
});
