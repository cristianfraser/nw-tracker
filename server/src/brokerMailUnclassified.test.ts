import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { UnclassifiedBrokerMail } from "nw-tracker-contracts";
import { raiseConditionOnce } from "./appMessages.js";
import { db } from "./db.js";
import { endPerMailBrokerConditions, unrecognisedBrokerTemplates } from "./brokerMailUnclassified.js";
import { applyBrokerNotifications } from "./brokerNotificationsApply.js";
import { rolledBack } from "./ingestReceiver.js";

let seq = 0;
function mail(subject: string, at: string, moneyWords = false): UnclassifiedBrokerMail {
  seq += 1;
  return { message_id: `<vitest-unclassified-${seq}@test>`, occurred_at: at, subject, snippet: null, money_words: moneyWords };
}

describe("unrecognisedBrokerTemplates", () => {
  it("counts the mails by subject pattern: what varies between two mails of one template is taken out", () => {
    const templates = unrecognisedBrokerTemplates([
      mail("Una novedad para ti", "2037-01-19T10:00:00.000Z"),
      mail("Vendiste 3,5 acciones de Vitest Corp", "2037-01-20T14:35:00.000Z", true),
      mail("Vendiste 12 acciones de Vitest Corp", "2037-02-03T14:35:00.000Z", true),
      mail("Vendiste 1 acciones de Vitest Corp", "2037-01-02T14:35:00.000Z", false),
    ]);
    expect(templates).toHaveLength(2);
    // The most mails first; one money subject marks the pattern; the newest day is kept.
    expect(templates[0]).toMatchObject({ count: 3, money_words: true, latest_on: "2037-02-03" });
    expect(templates[0]?.pattern).not.toMatch(/\d/);
    expect(templates[1]).toEqual({ pattern: "Una novedad para ti", count: 1, money_words: false, latest_on: "2037-01-19" });
  });
});

describe("broker.notifications and the mails no template reads", () => {
  const KEYS = ["broker-mail:fintual:vitestlegacy00001", "broker-mail:fintual:vitestlegacy00002", "broker-mail:racional:vitestlegacy00003"];
  function cleanUp() {
    for (const key of KEYS) {
      db.prepare(`DELETE FROM app_messages WHERE condition_key = ?`).run(key);
      db.prepare(`DELETE FROM broker_mail_unclassified WHERE condition_key = ?`).run(key);
    }
  }
  beforeEach(cleanUp);
  afterAll(cleanUp);
  const open = (key: string) => (db.prepare(`SELECT COUNT(*) AS n FROM app_messages WHERE condition_key = ? AND resolved_at IS NULL`).get(key) as { n: number }).n;
  const news = mail("Una novedad para ti", "2037-01-19T10:00:00.000Z");

  it("answers the patterns and raises no condition per mail; a payload without the list answers none", () => {
    const before = (db.prepare(`SELECT COUNT(*) AS n FROM app_messages`).get() as { n: number }).n;
    const details = applyBrokerNotifications({ broker: "fintual", notifications: [], unclassified: [news, mail("Una novedad para ti", "2037-01-21T10:00:00.000Z")] });
    expect(details.unrecognised_templates).toEqual([{ pattern: "Una novedad para ti", count: 2, money_words: false, latest_on: "2037-01-21" }]);
    expect((db.prepare(`SELECT COUNT(*) AS n FROM app_messages`).get() as { n: number }).n).toBe(before);
    expect(applyBrokerNotifications({ broker: "fintual", notifications: [] }).unrecognised_templates).toBeUndefined();
  });

  it("ends the per-mail conditions an installation still has open, of that broker only; a dry run ends none", () => {
    for (const key of KEYS) raiseConditionOnce(key, "vitest legacy broker mail", "vitest");
    db.prepare(`INSERT INTO broker_mail_unclassified (condition_key, broker, message_id, occurred_at, subject, snippet) VALUES (?, 'fintual', '<vitest-legacy@test>', '2037-01-19T10:00:00.000Z', 'vitest', NULL)`).run(KEYS[0]);
    rolledBack(() => applyBrokerNotifications({ broker: "fintual", notifications: [], unclassified: [news] }));
    expect(KEYS.map(open)).toEqual([1, 1, 1]);
    applyBrokerNotifications({ broker: "fintual", notifications: [], unclassified: [news] });
    expect(KEYS.map(open)).toEqual([0, 0, 1]);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM broker_mail_unclassified WHERE condition_key = ?`).get(KEYS[0])).toEqual({ n: 0 });
    expect(endPerMailBrokerConditions("racional")).toEqual([KEYS[2]]);
  });
});
