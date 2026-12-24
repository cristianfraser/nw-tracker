import type { ImapFlow } from "imapflow";
import { describe, expect, it } from "vitest";
import { MAIL_POLL_ROUTES } from "../mailPoll/routes.js";
import { unreadShipmentMailQuery } from "../shipments/unreadShipmentMails.js";
import { gmailQueryAsImap } from "./gmailQuery.js";
import { serverQuery } from "./mailFetcher.js";

describe("gmailQueryAsImap", () => {
  it("translates fields, alternatives, phrases and exclusions", () => {
    expect(gmailQueryAsImap("from:(a@x.com OR b@x.com)")).toEqual({ or: [{ from: "a@x.com" }, { from: "b@x.com" }] });
    expect(gmailQueryAsImap('subject:receipt "partners with"')).toEqual({ not: { or: [{ not: { subject: "receipt" } }, { not: { text: "partners with" } }] } });
    expect(gmailQueryAsImap('-category:promotions -from:x.cl subject:("tu pedido" OR envío)')).toEqual({
      not: { or: [{ not: { not: { from: "x.cl" } } }, { not: { or: [{ subject: "tu pedido" }, { subject: "envío" }] } }] },
    });
  });

  it("throws on a form it does not know instead of searching for less", () => {
    for (const q of ["has:attachment", "from:(a b)", "from:(a OR (b))", "from:a OR from:b", "a -OR b", "", "-category:promotions"]) expect(() => gmailQueryAsImap(q)).toThrow(/Gmail query/);
  });

  it("translates every Gmail query a mail source uses", () => {
    const queries = Object.entries(MAIL_POLL_ROUTES)
      // Its providers come from a config file of the installation.
      .filter(([atom]) => atom !== "utility-bills")
      .flatMap(([, routes]) => routes())
      .flatMap((r) => ("gmraw" in r.query ? [r.query.gmraw] : []));
    expect(queries.length).toBeGreaterThan(0);
    for (const q of [...queries, unreadShipmentMailQuery(["a@x.cl", "x.cl"])]) expect(() => gmailQueryAsImap(q)).not.toThrow();
  });

  it("is used only where the server has no Gmail search", () => {
    const server = (...capabilities: string[]) => ({ capabilities: new Map(capabilities.map((c) => [c, true])) }) as unknown as ImapFlow;
    expect(serverQuery(server("X-GM-EXT-1"), { gmraw: "from:a" })).toEqual({ gmraw: "from:a" });
    expect(serverQuery(server(), { gmraw: "from:a" })).toEqual({ from: "a" });
  });
});
