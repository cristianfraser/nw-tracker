import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "../db.js";
import { CcStatementImportReconcileError } from "../ccStatementImportReconcile.js";
import { ingestNoticeConditionKey, unverifiedStatementNoticeSubject } from "nw-tracker-contracts";
import { openAppMessageKeys, raiseConditionOnce, resolveAppMessages } from "../appMessages.js";
import { applyListing, listing, listingCard } from "../test/cardListingPayloads.js";
import { parsedStatements, type ParsedRecord } from "../test/parsedStatementRecords.js";
import { createTempCardMaster, deleteTempCardMaster } from "../test/tempCardMaster.js";
import { verifyStatementsOnFile } from "../ccParsedStatementsApply.js";
import { importStatementDocuments } from "./statementLinePlanApply.js";
import { acceptUnverifiedStatement, unverifiedStatementsOf } from "./statementAcceptance.js";
import { settleStatementChains, standingUnverifiedStatements } from "./statementVerification.js";

/**
 * The successor check of a statement that prints no total, through the real import: synthetic dollar
 * statements of test-owned cards (a dollar statement of this layout prints no total).
 */

const doc = (tag: string, ym: string) => `vitest-chain-${tag} ${ym}-22 estado de cuenta tarjeta usd.pdf`;

/** One statement closing the 22nd of `ym`: its printed opening balance and its lines [merchant, dollars]. */
function statement(tag: string, ym: string, opening: string | null, lines: readonly [string, string][]): ParsedRecord[] {
  const [y, m] = ym.split("-").map(Number) as [number, number];
  const prev = m === 1 ? `23/12/${y - 1}` : `23/${String(m - 1).padStart(2, "0")}/${y}`;
  return lines.map(([merchant, amount], i) => ({
    card_group: "INTL",
    source_pdf: doc(tag, ym),
    statement_date: `22/${String(m).padStart(2, "0")}/${y}`,
    period_from: prev,
    period_to: `22/${String(m).padStart(2, "0")}/${y}`,
    transaction_date: `${String(5 + i).padStart(2, "0")}/${String(m).padStart(2, "0")}/${y}`,
    merchant,
    amount_usd: amount,
    installment_flag: "false",
    dedupe_key: `vitest-chain-${tag}-${ym}-${i}`,
    row_id: `vitest-chain-${tag}-${ym}-r${i}`,
    currency: "usd",
    parser_layout: "international_usd",
    ...(opening == null ? {} : { statement_saldo_anterior: opening }),
  }));
}

function verification(accountId: number, document: string) {
  return db
    .prepare(
      `SELECT v.verified_by, v.unverified_kind, t.source_pdf AS successor
       FROM cc_statement_verifications v JOIN cc_statements s ON s.id = v.statement_id
       LEFT JOIN cc_statements t ON t.id = v.successor_statement_id
       WHERE s.account_id = ? AND s.source_pdf = ?`
    )
    .get(accountId, document) as { verified_by: string | null; unverified_kind: string | null; successor: string | null } | undefined;
}

describe("a statement with no printed total is verified by its successor's printed opening balance", () => {
  const accounts: number[] = [];
  const card = (key: string) => {
    const id = createTempCardMaster({ issuer: "santander", last4: "4242", key: `vitest-chain-${key}` });
    accounts.push(id);
    return id;
  };
  beforeAll(() => undefined);
  afterAll(() => {
    for (const id of accounts) deleteTempCardMaster(id);
  });

  /** The card feed's listing after March's close, which it states with its billed dollars. */
  const feedClose = (id: number, tag: string) => {
    const contract = `9037${String(id).padStart(8, "0")}`;
    db.prepare(`INSERT INTO card_contracts (issuer, contract_number, account_id, card_last4) VALUES ('santander', ?, ?, '0000')`).run(contract, id);
    applyListing(listing([listingCard(contract, [], { date: "2037-03-22", usd: 9.99 })]), `vitest-${tag}.json`);
  };

  // March opens with 20,00, bills a purchase of 9,99 and a payment of 20,00: April must open with 9,99.
  const march = (tag: string) => statement(tag, "2037-03", "20,00", [["APP STORE DEMO", "9,99"], ["PAGO DEMO", "-20,00"]]);
  const april = (tag: string, opening: string | null) => statement(tag, "2037-04", opening, [["APP STORE DEMO", "5,00"]]);

  it("stays unverified and listed until the successor arrives, then is verified by it", () => {
    const id = card("later");
    importStatementDocuments(id, parsedStatements(march("later")));
    expect(verification(id, doc("later", "2037-03"))).toEqual({ verified_by: null, unverified_kind: "no_printed_total", successor: null });
    expect(standingUnverifiedStatements(id)).toEqual([
      { statement: doc("later", "2037-03"), card_last4: null, currency: "usd", billing_month: "2037-03", reason: "the reading found no printed total" },
    ]);

    importStatementDocuments(id, parsedStatements(april("later", "9,99")));
    expect(verification(id, doc("later", "2037-03"))).toEqual({ verified_by: "successor_opening", unverified_kind: null, successor: doc("later", "2037-04") });
    // April itself has neither a total nor a successor.
    expect(standingUnverifiedStatements(id).map((u) => u.billing_month)).toEqual(["2037-04"]);
  });

  it("verifies a statement imported after its successor", () => {
    const id = card("earlier");
    importStatementDocuments(id, parsedStatements(april("earlier", "9,99")));
    importStatementDocuments(id, parsedStatements(march("earlier")));
    expect(verification(id, doc("earlier", "2037-03"))?.verified_by).toBe("successor_opening");
  });

  it("refuses the import whose statement breaks the chain, in either order, and keeps nothing of it", () => {
    for (const order of ["successor last", "successor first"] as const) {
      const tag = order === "successor last" ? "break-a" : "break-b";
      const id = card(tag);
      const [first, second] = order === "successor last" ? [march(tag), april(tag, "10,00")] : [april(tag, "10,00"), march(tag)];
      importStatementDocuments(id, parsedStatements(first));
      let thrown: unknown;
      try {
        importStatementDocuments(id, parsedStatements(second));
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(CcStatementImportReconcileError);
      expect((thrown as Error).message).toMatch(/opening balance 20 USD plus its lines -10\.01 USD is 9\.99 USD, and the next statement \(.*2037-04.*\) opens with 10 USD/);
      const onFile = db.prepare(`SELECT source_pdf FROM cc_statements WHERE account_id = ?`).all(id) as { source_pdf: string }[];
      expect(onFile.map((r) => r.source_pdf)).toEqual([first[0]!.source_pdf]);
    }
  });

  it("does not take a later statement for the successor when a month is missing between them", () => {
    const id = card("gap");
    importStatementDocuments(id, parsedStatements(march("gap")));
    importStatementDocuments(id, parsedStatements(statement("gap", "2037-05", "1,00", [["APP STORE DEMO", "5,00"]])));
    expect(verification(id, doc("gap", "2037-03"))?.unverified_kind).toBe("no_printed_total");
  });

  it("never holds a national statement to the next one's opening, which is no running balance", () => {
    const id = card("national");
    const national = (ym: string, opening: string, merchant: string): ParsedRecord[] =>
      statement("national", ym, opening, [[merchant, "0"]]).map(({ amount_usd: _usd, ...r }) => ({ ...r, amount_clp: "10000", currency: "clp", parser_layout: "wide_master_simple" }));
    importStatementDocuments(id, parsedStatements(national("2037-03", "5000", "TIENDA UNO")));
    importStatementDocuments(id, parsedStatements(national("2037-04", "7000", "TIENDA DOS")));
    expect(verification(id, doc("national", "2037-03"))).toEqual({ verified_by: null, unverified_kind: "no_printed_total", successor: null });
  });

  it("verifies a statement on file by its printed debt of zero, one recorded before that check included", () => {
    const id = card("zero");
    const paidOff = parsedStatements(statement("zero", "2037-03", "20,00", [["PAGO DEMO", "-20,00"]]).map((r) => ({ ...r, statement_deuda_total: "0,00" })));
    importStatementDocuments(id, paidOff);
    expect(verification(id, doc("zero", "2037-03"))?.verified_by).toBe("printed_total");
    db.prepare(`UPDATE cc_statement_verifications SET verified_by = NULL, unverified_kind = 'no_printed_total', unverified_reason = 'the reading found no printed total'
                WHERE statement_id IN (SELECT id FROM cc_statements WHERE account_id = ?)`).run(id);
    verifyStatementsOnFile(id, paidOff);
    expect(standingUnverifiedStatements(id)).toEqual([]);
  });

  describe("is judged by its lines on file, not by what the reading found", () => {
    /** A scan of March that prints `billed` and TOTAL OPERACIONES of it; the reading found one purchase of 7.000. */
    const scan = (tag: string, billed = "10000"): ParsedRecord[] =>
      statement(tag, "2037-03", null, [["TIENDA UNO", "0"]]).map(({ amount_usd: _usd, ...r }) => ({
        ...r, card_group: "santander", amount_clp: "7000", currency: "clp", parser_layout: "ocr_compact", statement_monto_facturado: billed, pdf_total_operaciones: billed,
      }));
    /** A line a person adds to the statement of March. */
    const addLine = (id: number, tag: string, merchant: string, minor: number, currency = "clp") =>
      db
        .prepare(
          `INSERT INTO cc_statement_lines (statement_id, transaction_date, merchant, amount_minor, currency, parser_row_id, dedupe_key)
           SELECT id, '09/03/2037', ?, ?, ?, ?, ? FROM cc_statements WHERE account_id = ? AND source_pdf = ?`
        )
        .run(merchant, minor, currency, `vitest-hand-${tag}-${merchant}`, `vitest-hand-${tag}-${merchant}`, id, doc(tag, "2037-03"));
    const standing = (id: number) => standingUnverifiedStatements(id).map((u) => u.billing_month);

    it("a scan a person completed ends once its lines reproduce the printed figures, and not before", () => {
      const id = card("scan");
      const read = parsedStatements(scan("scan"));
      importStatementDocuments(id, read);
      verifyStatementsOnFile(id, read);
      expect(verification(id, doc("scan", "2037-03"))?.unverified_kind).toBe("scan_misses_figure");

      addLine(id, "scan", "TIENDA DOS", 2000);
      verifyStatementsOnFile(id, read);
      expect(standing(id)).toEqual(["2037-03"]);
      expect(standingUnverifiedStatements(id)[0]?.reason).toMatch(/operaciones_lines printed 10000 vs parsed 9000/);

      addLine(id, "scan", "TIENDA TRES", 1000);
      verifyStatementsOnFile(id, read);
      expect(verification(id, doc("scan", "2037-03"))?.verified_by).toBe("printed_total");
      expect(standing(id)).toEqual([]);
    });

    it("an acceptance outlives the check of a scan whose lines still miss a figure", () => {
      const id = card("scan-accepted");
      const read = parsedStatements(scan("scan-accepted"));
      importStatementDocuments(id, read);
      addLine(id, "scan-accepted", "TIENDA DOS", 2000);
      const shown = unverifiedStatementsOf(id)[0]!;
      expect(shown).toMatchObject({ parsed_net: 9000, parsed_lines: 2, can_accept: true });
      acceptUnverifiedStatement(id, shown.statement_id, shown.basis);
      verifyStatementsOnFile(id, read);
      expect(standing(id)).toEqual([]);
      expect(verification(id, doc("scan-accepted", "2037-03"))?.verified_by).toBeNull();
    });

    it("a dollar statement a line was missing from is verified by its successor, whose import it does not refuse", () => {
      const id = card("chain-hand");
      const read = parsedStatements(statement("chain-hand", "2037-03", "20,00", [["PAGO DEMO", "-20,00"]]));
      importStatementDocuments(id, read);
      addLine(id, "chain-hand", "APP STORE DEMO", 999, "usd");
      importStatementDocuments(id, parsedStatements(april("chain-hand", "9,99")));
      expect(verification(id, doc("chain-hand", "2037-03"))).toEqual({ verified_by: "successor_opening", unverified_kind: null, successor: doc("chain-hand", "2037-04") });
    });

    it("is not offered for acceptance while its own figures show the reading left lines out", () => {
      const id = card("partial");
      const read = parsedStatements(march("partial").map((r) => ({ ...r, statement_deuda_total: "0,00" })));
      importStatementDocuments(id, read);
      verifyStatementsOnFile(id, read);
      const shown = () => unverifiedStatementsOf(id)[0]!;
      expect(shown()).toMatchObject({ kind: "no_printed_total", can_accept: false, reading_incomplete: true });
      expect(() => acceptUnverifiedStatement(id, shown().statement_id, shown().basis)).toThrow(/reading/);

      // Its lines on file changed, by a person or because another statement holds one, and still miss the printed zero.
      addLine(id, "partial", "NOTA DEMO", -500, "usd");
      verifyStatementsOnFile(id, read);
      expect(shown()).toMatchObject({ can_accept: false, reading_incomplete: true });
      addLine(id, "partial", "OTRA NOTA DEMO", -499, "usd");
      verifyStatementsOnFile(id, read);
      expect(verification(id, doc("partial", "2037-03"))?.verified_by).toBe("printed_total");
    });
  });

  it("leaves a statement unverified when its successor prints no opening balance", () => {
    const id = card("no-opening");
    importStatementDocuments(id, parsedStatements(march("no-opening")));
    importStatementDocuments(id, parsedStatements(april("no-opening", null)));
    expect(verification(id, doc("no-opening", "2037-03"))?.verified_by).toBeNull();
  });

  it("sends a statement back to unverified when its successor is restated with another opening balance already on file", () => {
    const id = card("standing");
    importStatementDocuments(id, parsedStatements(march("standing")));
    importStatementDocuments(id, parsedStatements(april("standing", "9,99")));
    // Two statements on file that no import is writing: the difference is recorded, not thrown.
    db.prepare(
      `UPDATE cc_statement_verifications SET opening_minor = 1000
       WHERE statement_id = (SELECT id FROM cc_statements WHERE account_id = ? AND source_pdf = ?)`
    ).run(id, doc("standing", "2037-04"));
    settleStatementChains(id, new Set());
    expect(verification(id, doc("standing", "2037-03"))).toEqual({ verified_by: null, unverified_kind: "successor_differs", successor: doc("standing", "2037-04") });
    expect(standingUnverifiedStatements(id).find((u) => u.billing_month === "2037-03")?.reason).toMatch(/opens with 10 USD/);
  });

  it("records a printed total that held as the check that verified the statement", () => {
    const id = card("printed");
    const records: ParsedRecord[] = [
      {
        card_group: "santander",
        source_pdf: "vitest-chain-printed 2037-03-22 estado de cuenta tarjeta.pdf",
        statement_date: "22/03/2037",
        period_from: "23/02/2037",
        period_to: "22/03/2037",
        transaction_date: "05/03/2037",
        merchant: "TIENDA UNO",
        amount_clp: "10000",
        installment_flag: "false",
        dedupe_key: "vitest-chain-printed-0",
        row_id: "vitest-chain-printed-r0",
        currency: "clp",
        parser_layout: "wide_master_simple",
        statement_monto_facturado: "10000",
        pdf_total_operaciones: "10000",
        statement_monto_pagado_anterior: "0",
        statement_saldo_anterior: "0",
      },
    ];
    importStatementDocuments(id, parsedStatements(records));
    expect(verification(id, "vitest-chain-printed 2037-03-22 estado de cuenta tarjeta.pdf")).toEqual({ verified_by: "printed_total", unverified_kind: null, successor: null });
    expect(standingUnverifiedStatements(id)).toEqual([]);
  });

  /** March with the payment as the bank words it: what its lines bill leaves it out, as the feed's figure does. */
  const billedMarch = (tag: string) => statement(tag, "2037-03", "20,00", [["APP STORE DEMO", "9,99"], ["ABONO DE DIVISAS", "-20,00"]]);

  it("is verified by the close the card feed saw, whichever of statement, successor and close arrives last", () => {
    const orders = { fsn: "feed first", sfn: "feed between", snf: "feed last", nsf: "successor first, feed last", nfs: "statement last" };
    const ends = Object.keys(orders).map((order) => {
      const tag = `feed-${order}`;
      const id = card(tag);
      const steps = {
        f: () => feedClose(id, tag),
        s: () => importStatementDocuments(id, parsedStatements(billedMarch(tag))),
        n: () => importStatementDocuments(id, parsedStatements(april(tag, "9,99"))),
      };
      for (const step of order) steps[step as keyof typeof steps]();
      return verification(id, doc(tag, "2037-03"));
    });
    expect(ends).toEqual(ends.map(() => ({ verified_by: "feed_close", unverified_kind: null, successor: null })));
  });

  it("ends the notice of the statement the feed's close verifies, and leaves a statement of another close alone", () => {
    const id = card("feed-notice");
    importStatementDocuments(id, parsedStatements(billedMarch("feed-notice")));
    importStatementDocuments(id, parsedStatements(april("feed-notice", null)));
    const key = (ym: string) => ingestNoticeConditionKey("card-statement-unverified", unverifiedStatementNoticeSubject(id, { card_last4: null, currency: "usd", billing_month: ym }));
    for (const ym of ["2037-03", "2037-04"]) raiseConditionOnce(key(ym), "Vitest", ym);
    feedClose(id, "feed-notice");
    expect(openAppMessageKeys(`ingest-notice:card-statement-unverified:account${id}-`)).toEqual([key("2037-04")]);
    resolveAppMessages(key("2037-04"));
  });
});
