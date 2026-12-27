import { afterEach, describe, expect, it } from "vitest";
import type { BrokerDividendStatementPayload } from "nw-tracker-contracts";
import { applyBrokerDividendStatement } from "../brokerDividendStatementApply.js";
import { accountWithRoleOptional } from "../accountRoles.js";
import { db } from "../db.js";
import { wholeYearWindow } from "../dateWindow.js";
import { toMinorIn } from "../displayUnits.js";
import { availableF22TaxYears, buildF22Payload } from "../f22/payload.js";
import { missingDividends } from "./missingDividends.js";

const TICKER = "VTGAPT";
/** A year every fixture return drafts; the dividend is old on OLD. */
const YEAR = Math.min(...availableF22TaxYears()) - 1;
const OLD = `${YEAR + 2}-06-01`;

const statement = (name = "vitest-gap.pdf"): BrokerDividendStatementPayload => ({
  broker: "fintual",
  document: { kind: "monthly_statement", name, label: `${YEAR}-04` },
  dividends: [
    { date: `${YEAR}-04-30`, symbol: TICKER, gross: 3.2, withholding: 0.48, net: 2.72, per_share: null, position_qty: null, record_date: null, withholding_rate_pct: null, withholding_jurisdiction: null, tax_country: null },
  ],
  interest: [],
});

function account(name: string, columns: { equity_ticker?: string; cash_currency?: string }): number {
  const group = db.prepare(`SELECT asset_group_id AS id FROM accounts WHERE equity_ticker IS NOT NULL ORDER BY id LIMIT 1`).get() as { id: number };
  return Number(
    db
      .prepare(`INSERT INTO accounts (asset_group_id, name, import_key, equity_ticker, cash_currency) VALUES (?, ?, ?, ?, ?)`)
      .run(group.id, name, `vitest-gap:${name}`, columns.equity_ticker ?? null, columns.cash_currency ?? null).lastInsertRowid
  );
}

/** The payout, booked late, from the ticker's position into the broker's dollars. */
function bookPayout(): void {
  const holder = account("position", { equity_ticker: TICKER });
  const wallet = accountWithRoleOptional("broker_cash", "fintual|usd") ?? account("wallet", { cash_currency: "usd" });
  db.prepare(`INSERT OR IGNORE INTO account_roles (account_id, role, param) VALUES (?, 'broker_cash', 'fintual|usd')`).run(wallet);
  db.prepare(
    `INSERT INTO movements (from_account_id, to_account_id, amount_minor, currency, occurred_on, note, flow_kind) VALUES (?, ?, ?, 'usd', ?, 'vitest-gap', 'dividend_payout')`
  ).run(holder, wallet, toMinorIn(2.72, "usd"), `${YEAR}-05-02`);
}

const stored = () => (db.prepare(`SELECT COUNT(*) AS n FROM broker_dividend_gaps WHERE symbol = ?`).get(TICKER) as { n: number }).n;

afterEach(() => {
  db.prepare(`DELETE FROM broker_dividend_gaps WHERE symbol = ?`).run(TICKER);
  db.prepare(`DELETE FROM movements WHERE note = 'vitest-gap'`).run();
  db.prepare(`DELETE FROM accounts WHERE import_key LIKE 'vitest-gap:%'`).run();
});

describe("dividends missing from a tax year", () => {
  it("names an old one the ledger lacks in the year it was paid, once, until its payout is booked", () => {
    applyBrokerDividendStatement(statement(), OLD);
    applyBrokerDividendStatement(statement("vitest-gap-certificate.pdf"), OLD);
    expect(missingDividends(wholeYearWindow(YEAR))).toEqual([{ date: `${YEAR}-04-30`, ticker: TICKER, net: 2.72, currency: "usd" }]);
    expect(missingDividends(wholeYearWindow(YEAR + 1))).toEqual([]);

    // In the figures as soon as it is booked; the document's next send ends the row.
    bookPayout();
    expect(missingDividends(wholeYearWindow(YEAR))).toEqual([]);
    expect(stored()).toBe(1);
    applyBrokerDividendStatement(statement(), OLD);
    expect(stored()).toBe(0);
  });

  it("marks the Chilean return without moving a figure", () => {
    const before = buildF22Payload(YEAR + 1);
    expect(before.missing_dividends).toEqual([]);
    applyBrokerDividendStatement(statement(), OLD);
    expect(buildF22Payload(YEAR + 1)).toEqual({ ...before, missing_dividends: [{ date: `${YEAR}-04-30`, ticker: TICKER, net: 2.72, currency: "usd" }] });
  });
});
