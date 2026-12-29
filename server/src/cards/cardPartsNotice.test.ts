import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildCcGlanceForAccount } from "../ccGlance.js";
import { checkCardParts } from "../ledgerIntegrity.js";
import { billedLine, listingDocument, statementDocument, type TestCard } from "../test/cardDocuments.js";
import { listingLine } from "../test/cardListingPayloads.js";
import { snapshotCardDerivedTables } from "../test/snapshotTables.js";
import { createTempCardMaster, deleteTempCardMaster } from "../test/tempCardMaster.js";

/** A card whose credits outweigh its bill keeps its page, and the nightly check says so. */
const restoreDerivedCardState = snapshotCardDerivedTables();
afterAll(() => restoreDerivedCardState());

describe("a card whose parts do not add up", () => {
  let accountId = 0;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-28T15:00:00Z"));
    accountId = createTempCardMaster({ issuer: "bci", last4: "4972", key: "vitest-card-parts" });
  });
  afterEach(() => {
    deleteTempCardMaster(accountId);
    vi.useRealTimers();
  });

  it("is drawn whole, and is a finding until a document sets it right", () => {
    const card: TestCard = { accountId, issuer: "bci", number: "4972", last4: "4972" };
    const findings = () => checkCardParts().findings.filter((f) => f.key.startsWith(`card-parts:${accountId}:`));
    statementDocument(card, { from: "2026-05-20", close: "2026-06-19" }, [billedLine("2026-06-04", "LIBRERIA DEMO", 5_000)])();
    listingDocument(card, "2026-06-25T15:00:00.000Z", [listingLine("2026-06-22", "PAGO TARJETA WEB", -5_000)])();
    expect(findings()).toEqual([]);

    listingDocument(card, "2026-06-26T15:00:00.000Z", [listingLine("2026-06-22", "PAGO TARJETA WEB", -5_000), listingLine("2026-06-23", "PAGO TARJETA WEB", -5_000)])();
    expect(buildCcGlanceForAccount(accountId)!.sides[0]).toMatchObject({ currency: "clp", used: -5_000, segments: null });
    expect(findings()).toMatchObject([{ key: `card-parts:${accountId}:clp` }]);

    listingDocument(card, "2026-06-27T15:00:00.000Z", [
      listingLine("2026-06-22", "PAGO TARJETA WEB", -5_000),
      listingLine("2026-06-23", "PAGO TARJETA WEB", -5_000),
      listingLine("2026-06-24", "HOTEL DEMO", 9_000),
    ])();
    expect(findings()).toEqual([]);
  });
});
