import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { unverifiedStatementNoticeSubject, ingestNoticeConditionKey } from "nw-tracker-contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appMessagesAttention, hasOpenAppMessage, raiseConditionOnce } from "../appMessages.js";
import { applyCanonicalCardStatements } from "../ccParsedStatementsApply.js";
import { CcStatementImportReconcileError } from "../ccStatementImportReconcile.js";
import { db } from "../db.js";
import { registerCreditCardRoutes } from "../routes/creditCard.js";
import { parsedStatements, type ParsedRecord } from "../test/parsedStatementRecords.js";
import { createTempCardMaster, deleteTempCardMaster } from "../test/tempCardMaster.js";
import { acceptUnverifiedStatement, unverifiedStatementsOf, withdrawStatementAcceptance, withUnverifiedStatements } from "./statementAcceptance.js";
import { settleStatementChains } from "./statementVerification.js";

/** The owner's acceptance of a statement no check verified, through the real import: synthetic dollar statements of test-owned cards. */

const doc = (last4: string, ym: string) => `vitest-accept-${last4} ${ym}-22 estado de cuenta tarjeta usd.pdf`;

function statement(last4: string, ym: string, opening: string | null, lines: readonly [string, string][]): ParsedRecord[] {
  const [y, m] = ym.split("-").map(Number) as [number, number];
  const mm = String(m).padStart(2, "0");
  return lines.map(([merchant, amount], i) => ({
    card_group: "INTL",
    card_last4: last4,
    source_pdf: doc(last4, ym),
    statement_date: `22/${mm}/${y}`,
    period_from: `23/${String(m - 1).padStart(2, "0")}/${y}`,
    period_to: `22/${mm}/${y}`,
    transaction_date: `${String(5 + i).padStart(2, "0")}/${mm}/${y}`,
    merchant,
    amount_usd: amount,
    installment_flag: "false",
    dedupe_key: `vitest-accept-${last4}-${ym}-${i}`,
    row_id: `vitest-accept-${last4}-${ym}-r${i}`,
    currency: "usd",
    parser_layout: "international_usd",
    ...(opening == null ? {} : { statement_saldo_anterior: opening }),
  }));
}

// March opens with 20,00, bills 9,99 and a payment of 20,00: a later April must open with 9,99.
const march = (last4: string, charge = "9,99") => statement(last4, "2037-03", "20,00", [["APP STORE DEMO", charge], ["PAGO DEMO", "-20,00"]]);
const april = (last4: string, opening: string) => statement(last4, "2037-04", opening, [["APP STORE DEMO", "5,00"]]);

describe("a person's acceptance of an unverified statement", () => {
  const accounts: number[] = [];
  const keys: string[] = [];
  let server: Server;
  let base = "";

  const card = (last4: string) => {
    const id = createTempCardMaster({ issuer: "santander", last4, key: `vitest-accept-${last4}` });
    accounts.push(id);
    return id;
  };
  /** The months the import reports as standing unverified: what its keyed notices list. */
  const imported = (id: number, ...records: ParsedRecord[][]) => {
    const details = applyCanonicalCardStatements(parsedStatements(records.flat()), { dryRun: false, accountId: id });
    return (details.accounts[0]?.unverified_standing ?? []).map((u) => u.billing_month);
  };
  const shown = (id: number, ym = "2037-03") => {
    const s = unverifiedStatementsOf(id).find((u) => u.billing_month === ym);
    if (s == null) throw new Error(`no unverified statement of ${ym}`);
    return s;
  };
  const accept = (id: number) => acceptUnverifiedStatement(id, shown(id).statement_id, shown(id).basis);
  const stored = (id: number, ym = "2037-03") =>
    db
      .prepare(
        `SELECT v.verified_by, v.unverified_kind FROM cc_statement_verifications v JOIN cc_statements s ON s.id = v.statement_id
         WHERE s.account_id = ? AND s.source_pdf LIKE ?`
      )
      .get(id, `%${ym}%`);

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    registerCreditCardRoutes(app);
    server = await new Promise<Server>((resolve) => {
      const started: Server = app.listen(0, "127.0.0.1", () => resolve(started));
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const key of keys) db.prepare(`DELETE FROM app_messages WHERE condition_key = ?`).run(key);
    for (const id of accounts) deleteTempCardMaster(id);
  });

  it("ends the listing at the next import and leaves the statement recorded as unverified; taken back, it is listed again", () => {
    const id = card("9301");
    expect(imported(id, march("9301"))).toEqual(["2037-03"]);
    accept(id);
    expect(imported(id, march("9301"))).toEqual([]);
    expect(stored(id)).toEqual({ verified_by: null, unverified_kind: "no_printed_total" });
    withdrawStatementAcceptance(id, shown(id).statement_id);
    expect(imported(id, march("9301"))).toEqual(["2037-03"]);
  });

  it("does not cover the statement once an import changes a line of it, until it is accepted again", () => {
    const id = card("9302");
    imported(id, march("9302"));
    accept(id);
    expect(imported(id, march("9302", "8,99"))).toEqual(["2037-03"]);
    expect(shown(id).acceptance?.stands).toBe(false);
    accept(id);
    expect(imported(id, march("9302", "8,99"))).toEqual([]);
  });

  it("does not cover the statement once a printed figure of it changes", () => {
    const id = card("9303");
    imported(id, march("9303"));
    accept(id);
    const reprinted = march("9303").map((r) => ({ ...r, statement_saldo_anterior: "21,00" }));
    expect(imported(id, reprinted)).toEqual(["2037-03"]);
  });

  it("does not shield a chain that breaks: the successor's import is refused as without it", () => {
    const id = card("9304");
    imported(id, march("9304"));
    accept(id);
    expect(() => imported(id, march("9304"), april("9304", "10,00"))).toThrow(CcStatementImportReconcileError);
    expect(imported(id, march("9304"))).toEqual([]);
  });

  it("does not cover a successor found on file to differ afterwards", () => {
    const id = card("9305");
    imported(id, march("9305"), april("9305", "9,99"));
    const setAprilOpening = (minor: number | null) =>
      db
        .prepare(`UPDATE cc_statement_verifications SET opening_minor = ? WHERE statement_id = (SELECT id FROM cc_statements WHERE account_id = ? AND source_pdf = ?)`)
        .run(minor, id, doc("9305", "2037-04"));
    setAprilOpening(null);
    settleStatementChains(id, new Set());
    accept(id);
    expect(shown(id).acceptance?.stands).toBe(true);
    setAprilOpening(1000);
    settleStatementChains(id, new Set());
    expect(shown(id)).toMatchObject({ kind: "successor_differs", acceptance: { stands: false } });
  });

  it("gives way to a real check: the successor verifies an accepted statement, and accepting the successor verifies nothing", () => {
    const id = card("9306");
    imported(id, march("9306"));
    accept(id);
    const verifiedId = shown(id).statement_id;
    const { basis } = shown(id);
    expect(imported(id, march("9306"), april("9306", "9,99"))).toEqual(["2037-04"]);
    expect(stored(id)).toEqual({ verified_by: "successor_opening", unverified_kind: null });
    expect(() => acceptUnverifiedStatement(id, verifiedId, basis)).toThrow(/nothing to accept/);
    const successor = shown(id, "2037-04");
    acceptUnverifiedStatement(id, successor.statement_id, successor.basis);
    expect(stored(id, "2037-04")).toEqual({ verified_by: null, unverified_kind: "no_printed_total" });
  });

  it("answers the routes: the list, 409 for a statement that changed since it was shown, 404 for another card's, and the undo", async () => {
    const id = card("9307");
    const other = card("9308");
    imported(id, march("9307"));
    const s = shown(id);
    const url = (account: number) => `${base}/api/accounts/${account}/cc-statements/${s.statement_id}/acceptance`;
    const put = (account: number, body: unknown) => fetch(url(account), { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    expect((await put(id, {})).status).toBe(400);
    expect((await put(other, { basis: s.basis })).status).toBe(404);
    const stale = await put(id, { basis: "of-another-reading" });
    expect([stale.status, ((await stale.json()) as { code: string }).code]).toEqual([409, "statement_changed"]);
    expect(((await (await put(id, { basis: s.basis })).json()) as { statements: unknown[] }).statements).toMatchObject([{ acceptance: { stands: true } }]);
    expect(await (await fetch(url(id), { method: "DELETE" })).json()).toMatchObject({ statements: [{ acceptance: null }] });
    expect((await fetch(url(id), { method: "DELETE" })).status).toBe(404);
    expect((await fetch(`${base}/api/accounts/abc/cc-unverified-statements`)).status).toBe(400);
    expect(await (await fetch(`${base}/api/accounts/${id}/cc-unverified-statements`)).json()).toMatchObject({
      statements: [{ printed_opening: 20, parsed_net: -10.01, parsed_lines: 2 }],
    });
  });

  it("takes only the two kinds nothing contradicts: one whose figures disagree is a 409, and is listed as such", async () => {
    const id = card("9310");
    imported(id, march("9310"));
    const put = async () => {
      const { statement_id, basis } = shown(id);
      const res = await fetch(`${base}/api/accounts/${id}/cc-statements/${statement_id}/acceptance`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ basis }),
      });
      return [res.status, ((await res.json()) as { code?: string }).code];
    };
    const setKind = (kind: string) => db.prepare(`UPDATE cc_statement_verifications SET unverified_kind = ? WHERE statement_id = ?`).run(kind, shown(id).statement_id);
    for (const kind of ["figures_not_reproduced", "successor_differs"]) {
      setKind(kind);
      expect(shown(id)).toMatchObject({ kind, can_accept: false });
      expect(await put()).toEqual([409, "statement_not_acceptable"]);
      expect(shown(id).acceptance).toBeNull();
    }
    for (const kind of ["scan_misses_figure", "no_printed_total"]) {
      setKind(kind);
      expect(shown(id)).toMatchObject({ kind, can_accept: true });
      expect(await put()).toEqual([200, undefined]);
      expect(shown(id).acceptance?.stands).toBe(true);
    }
  });

  it("puts the statement on the open condition its notice raised", () => {
    const id = card("9309");
    imported(id, march("9309"));
    const key = ingestNoticeConditionKey("card-statement-unverified", unverifiedStatementNoticeSubject(id, shown(id)));
    keys.push(key);
    raiseConditionOnce(key, "Vitest unverified statement", "vitest");
    const entry = withUnverifiedStatements(appMessagesAttention()).open.find((c) => c.message.condition_key === key);
    expect(entry?.unverified_statements?.map((s) => s.statement_id)).toEqual([shown(id).statement_id]);
  });

  it("ends the statement's open condition at once, as a check does, and the check can raise it again once taken back", () => {
    const id = card("9311");
    imported(id, march("9311"));
    const key = ingestNoticeConditionKey("card-statement-unverified", unverifiedStatementNoticeSubject(id, shown(id)));
    keys.push(key);
    raiseConditionOnce(key, "Vitest unverified statement", "vitest");
    accept(id);
    expect(hasOpenAppMessage(key)).toBe(false);
    expect(db.prepare(`SELECT resolved_by FROM app_messages WHERE condition_key = ?`).pluck().all(key)).toEqual(["check"]);

    withdrawStatementAcceptance(id, shown(id).statement_id);
    expect(hasOpenAppMessage(key)).toBe(false);
    expect(imported(id, march("9311"))).toEqual(["2037-03"]);
    expect(raiseConditionOnce(key, "Vitest unverified statement", "vitest")).toBe(true);
  });

  it("leaves the condition open while another statement of its card, currency and month stands", () => {
    const id = card("9312");
    // The import refuses a second one in a month, so the month is moved on file.
    imported(id, march("9312"), statement("9312", "2037-06", "20,00", [["APP STORE DEMO", "5,00"]]));
    db.prepare(`UPDATE cc_statements SET statement_date = '23/03/2037', period_to = '23/03/2037' WHERE account_id = ? AND source_pdf = ?`).run(id, doc("9312", "2037-06"));
    const [one, two] = unverifiedStatementsOf(id);
    if (one == null || two == null) throw new Error("the card has no two unverified statements");
    const key = ingestNoticeConditionKey("card-statement-unverified", unverifiedStatementNoticeSubject(id, one));
    keys.push(key);
    raiseConditionOnce(key, "Vitest unverified statement", "vitest");
    acceptUnverifiedStatement(id, one.statement_id, one.basis);
    expect(hasOpenAppMessage(key)).toBe(true);
    acceptUnverifiedStatement(id, two.statement_id, two.basis);
    expect(hasOpenAppMessage(key)).toBe(false);
  });
});
