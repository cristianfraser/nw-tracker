import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bankAccountMovementsKind, createIngestClient } from "nw-tracker-contracts";
import type { LoanCuotaCandidateLine, LoanCuotaLinksResponse, LoanCuotaMatcherResult, PropertyCreateResponse } from "nw-tracker-contracts/dto";
import { loanTerms } from "./loanTerms.js";
import { deptoPropertyIdOfAccount, propertyLoanPairs } from "./accountRoles.js";
import { openAppMessageKeys } from "./appMessages.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { db } from "./db.js";
import { deptoAccountMarkClpAtYmd, loadDeptoLedgerForProperty } from "./deptoLedgerFromMovements.js";
import { syncExpenseLinksInPieces, syncExpenseLinksNow } from "./expenseAssignmentWrites.js";
import { registerExpenseLinkSync } from "./expenseLinkSync.js";
import { cachedFlowsExpenseLines } from "./flowsMortgageCarrying.js";
import { syncLoanPaymentFlowParts } from "./flows/loanPaymentParts.js";
import { INGEST_HANDLERS } from "./ingestHandlers.js";
import { mortgageCuotaAmbiguousConditionKey } from "./mortgageCuotaConditions.js";
import { checkMortgageCardMatches, mortgageCardMatches } from "./mortgagePaymentCardMatch.js";
import { registerAccountsRoutes } from "./routes/accounts.js";
import { registerDashboardRoutes } from "./routes/dashboard.js";
import { registerFlowsRoutes } from "./routes/flows.js";
import { registerIngestRoutes } from "./routes/ingest.js";
import { registerMortgageRoutes } from "./routes/mortgage.js";
import { terminalErrorHandler } from "./terminalErrorHandler.js";

/**
 * A person whose mortgage is at «another bank»: the cuotas are already debits of the checking
 * account when the property and the loan are added by hand through the routes. Declaring how the
 * cuota shows at the bank ties the past debits and the ones imported later; the tie is stored, so
 * untying one holds through every later sync. Far in the past, synthetic, cleaned up.
 */
const UF = 30_000;
const UF_DAYS = ["1994-01-10", "1994-02-10", "1994-03-10", "1994-04-11", "1994-05-10", "1994-06-10", "1994-06-17"];
const RATES_DAY = "1994-01-10";
const DOLLAR_MOVES_DAY = "1994-03-01";
const PESO_LOAN_TEXT = "CARGO CREDITO OTROBANCO VITESTLCL";
const CUOTA_TEXT = "PAGO DIVIDENDO BANCO VITESTLCL";
const OTHER_TEXT = "FERRETERIA VITESTLCL";

describe("a mortgage at any lender, added by hand", () => {
  let server: Server;
  let base = "";
  let skip = false;
  let propertyId = 0;
  let loanId = 0;
  let secondPropertyId = 0;
  let secondLoanId = 0;
  let bareProperty = 0;
  let dollarPropertyId = 0;
  let dollarLoanId = 0;
  const insertedUf: string[] = [];

  const call = async <T>(method: string, path: string, body?: unknown): Promise<{ status: number; json: T }> => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, json: JSON.parse(text) as T }; // json-ok: the test server's own answer
  };

  const importDebits = async (ref: string, fetchedOn: string, rows: { date: string; text: string; amount: number }[]) => {
    const client = createIngestClient({ baseUrl: base, feederId: "vitest", connectionRetryDelaysMs: [] });
    const result = await client.send(
      bankAccountMovementsKind,
      {
        account: { issuer: "santander", product: "checking", currency: "clp" },
        movements: rows.map((r) => ({
          date: r.date,
          description: r.text,
          currency: "clp",
          amount: -r.amount,
          document_no: null,
          wire_reference: null,
        })),
        rejected_rows: [],
      },
      { channel: "file", ref, fetched_at: `${fetchedOn}T15:00:00-03:00` }
    );
    expect(result.status).toBe("applied");
    clearAggregationCache();
  };

  const links = async () => (await call<LoanCuotaLinksResponse>("GET", `/api/accounts/${loanId}/loan-cuota-links`)).json;
  const linkRows = () =>
    db
      .prepare(`SELECT flow_id, status, link_source FROM loan_cuota_links WHERE loan_account_id = ? ORDER BY flow_id`)
      .all(loanId) as { flow_id: number; status: string; link_source: string }[];

  /** Every stored cuota ↔ bank line pair, as the Expenses page reads it. */
  const pairRows = () =>
    db
      .prepare(
        `SELECT flow_id, portion, piece_seq, counterpart_flow_id, account_id, payment_clp, amortization_clp, depto_cuota, depto_occurred_on, link_source
         FROM flow_links WHERE kind = 'funded_deposit' ORDER BY flow_id, portion, piece_seq, counterpart_flow_id`
      )
      .all();
  const toPick = () => openAppMessageKeys("mortgage-cuota-ambiguous:");
  const cuotaStatus = (loan: number, cuota: string) => {
    clearAggregationCache();
    const p = mortgageCardMatches(loan).payments.find((x) => x.cuota === cuota);
    return [p?.status, p?.line?.date ?? null];
  };

  beforeAll(async () => {
    skip = propertyLoanPairs().length > 0;
    // The setup file turns the link sync off for every test; this one is about it.
    registerExpenseLinkSync(syncExpenseLinksNow, syncExpenseLinksInPieces);
    const app = express();
    app.use(express.json());
    registerAccountsRoutes(app);
    registerDashboardRoutes(app);
    registerFlowsRoutes(app);
    registerMortgageRoutes(app);
    registerIngestRoutes(app, {
      kinds: [bankAccountMovementsKind],
      handlers: { "bank_account.movements": INGEST_HANDLERS["bank_account.movements"] },
      auth: { token: null, allowRemote: false, demoMode: false },
    });
    app.use(terminalErrorHandler);
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    if (skip) return;
    for (const d of UF_DAYS) {
      if (!db.prepare(`SELECT 1 FROM uf_daily WHERE date = ?`).get(d)) {
        db.prepare(`INSERT INTO uf_daily (date, clp_per_uf) VALUES (?, ?)`).run(d, UF);
        insertedUf.push(d);
      }
    }
    // A flow is read in every display unit: the opening day needs a rate for each.
    db.prepare(`INSERT INTO fx_daily (date, clp_per_usd) VALUES (?, 400)`).run(RATES_DAY);
    db.prepare(`INSERT INTO eur_daily (date, clp_per_eur) VALUES (?, 440)`).run(RATES_DAY);
    // A dollar flow read in euros goes through the pair itself.
    db.prepare(`INSERT INTO fx_rates (base, quote, date, mid, source) VALUES ('eur', 'usd', ?, 1.1, 'vitest')`).run(RATES_DAY);
    // The cuotas the bank already shows, before the app knows of any property.
    await importDebits("vitest-lcl-1.xlsx", "1994-03-15", [
      { date: "1994-02-10", text: `${CUOTA_TEXT} 000101`, amount: 700_000 },
      { date: "1994-03-10", text: `${CUOTA_TEXT} 000102`, amount: 705_000 },
      { date: "1994-03-11", text: OTHER_TEXT, amount: 45_000 },
    ]);
  });

  afterAll(async () => {
    registerExpenseLinkSync(() => undefined);
    // Idle keep-alive connections would hold `close` open past the hook's time.
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (skip) return;
    for (const id of [propertyId, loanId, secondPropertyId, secondLoanId, bareProperty, dollarPropertyId, dollarLoanId].filter((x) => x > 0)) {
      db.prepare(`DELETE FROM movements WHERE account_id = ?`).run(id);
      db.prepare(`DELETE FROM valuations WHERE account_id = ?`).run(id);
      db.prepare(`DELETE FROM accounts WHERE id = ?`).run(id);
    }
    db.prepare(`DELETE FROM movements WHERE note LIKE '%VITESTLCL%'`).run();
    for (const d of insertedUf) db.prepare(`DELETE FROM uf_daily WHERE date = ?`).run(d);
    db.prepare(`DELETE FROM fx_daily WHERE date IN (?, ?)`).run(RATES_DAY, DOLLAR_MOVES_DAY);
    db.prepare(`DELETE FROM eur_daily WHERE date = ?`).run(RATES_DAY);
    db.prepare(`DELETE FROM fx_rates WHERE date = ? AND source = 'vitest'`).run(RATES_DAY);
    clearAggregationCache();
  });

  it("refuses a start day no rate reaches", async () => {
    if (skip) return;
    const early = await call<{ error: string }>("POST", "/api/real-estate/properties", {
      name: "Vitest LCL Antes",
      opened_on: "1993-12-01",
      appraisal_currency: "uf",
      appraisal: 100,
    });
    expect(early.status).toBe(400);
    // A loan can be stated in UF, but no payment is charged in it.
    const paidInUf = await call<{ error: string }>("POST", "/api/real-estate/properties", {
      name: "Vitest LCL Antes",
      opened_on: "1994-01-10",
      appraisal_currency: "uf",
      appraisal: 100,
      loan: { name: "Vitest LCL Banco", currency: "uf", payment_currency: "uf", balance_loan: 80, equity_paid_pay: 20, payment_terms: { payment_type: "variable", cuota_day: 11 }, grace_cuotas: 0, charged_outside_balance_loan: 0 },
    });
    // How the cuota is set comes whole, and only what its type has.
    const loan = { name: "Vitest LCL Banco", currency: "uf", payment_currency: "clp", balance_loan: 80, equity_paid_pay: 20 };
    const variable = { payment_type: "variable", cuota_day: 11 };
    const stated = { grace_cuotas: 0, charged_outside_balance_loan: 0 };
    for (const terms of [
      stated,
      { ...stated, payment_terms: { ...variable, agreed_payment_loan: 2 } },
      { payment_terms: variable, grace_cuotas: 0 },
      { payment_terms: variable, charged_outside_balance_loan: 0 },
    ]) {
      const refused = await call<{ error: string }>("POST", "/api/real-estate/properties", { name: "Vitest LCL Antes", opened_on: "1994-01-10", appraisal_currency: "uf", appraisal: 100, loan: { ...loan, ...terms } });
      expect(refused.status).toBe(400);
    }
    expect([paidInUf.status, paidInUf.json.error]).toEqual([400, expect.stringContaining("charged in uf")]);
    expect(propertyLoanPairs()).toEqual([]);
  });

  it("adds the property and its loan through the route", async () => {
    if (skip) return;
    const made = await call<PropertyCreateResponse>("POST", "/api/real-estate/properties", {
      name: "Vitest LCL Casa",
      opened_on: "1994-01-10",
      appraisal_currency: "uf",
      appraisal: 5000,
      loan: { name: "Banco Vitest LCL", currency: "uf", payment_currency: "clp", balance_loan: 4000, equity_paid_pay: 30_000_000, payment_terms: { payment_type: "variable", cuota_day: 11 }, grace_cuotas: 0, charged_outside_balance_loan: 0 },
    });
    expect(made.status, JSON.stringify(made.json)).toBe(201);
    propertyId = made.json.property_account_id;
    loanId = made.json.loan_account_id ?? 0;
    expect(deptoPropertyIdOfAccount(loanId)).toBe(propertyId);
    expect(loanTerms(loanId)).toMatchObject({ payment_type: "variable", cuota_day: 11, grace_cuotas: 0, charged_outside_balance: 0, agreed_payment: null });
    clearAggregationCache();
    expect(loadDeptoLedgerForProperty(propertyId).map((r) => [r.cuota, r.credito_restante_uf])).toEqual([["pie", 4000]]);
    expect(deptoAccountMarkClpAtYmd(loanId, "1994-01-10")?.value_clp).toBe(4000 * UF);
    expect(deptoAccountMarkClpAtYmd(propertyId, "1994-01-10")?.value_clp).toBe(1000 * UF);
  });

  it("refuses a property with a figure missing, and a matcher on an account that is no loan", async () => {
    if (skip) return;
    const bad = await call<{ error: string }>("POST", "/api/real-estate/properties", { name: "Vitest LCL X", opened_on: "1994-01-10" });
    expect(bad.status).toBe(400);
    const notLoan = await call<{ error: string }>("GET", `/api/accounts/${propertyId}/loan-cuota-links`);
    expect(notLoan.status).toBe(400);
  });

  it("proposes the bank's own movements and previews what a matcher would tie", async () => {
    if (skip) return;
    const found = await call<{ lines: LoanCuotaCandidateLine[] }>("GET", `/api/accounts/${loanId}/loan-cuota-candidates?q=vitestlcl`);
    expect(found.status).toBe(200);
    expect(found.json.lines.map((l) => l.amount.value).sort()).toEqual([45_000, 700_000, 705_000]);
    const picked = found.json.lines.find((l) => l.amount.value === 700_000)!;
    expect(picked.source).toBe("account");
    // The document number the bank prints changes every month: it is no part of the matcher.
    expect(picked.suggested_pattern).toBe(CUOTA_TEXT);
    const preview = await call<LoanCuotaMatcherResult>("POST", `/api/accounts/${loanId}/loan-cuota-matchers/preview`, {
      purchase_key: picked.purchase_key,
    });
    expect(preview.json.lines.map((l) => l.amount.value).sort()).toEqual([700_000, 705_000]);
    expect(linkRows()).toEqual([]);
  });

  it("declaring the matcher ties the past cuotas, and only those", async () => {
    if (skip) return;
    const found = await call<{ lines: LoanCuotaCandidateLine[] }>("GET", `/api/accounts/${loanId}/loan-cuota-candidates?q=dividendo vitestlcl`);
    const picked = found.json.lines[0]!;
    const made = await call<LoanCuotaMatcherResult>("POST", `/api/accounts/${loanId}/loan-cuota-matchers`, { purchase_key: picked.purchase_key });
    expect(made.status).toBe(201);
    const state = await links();
    expect(state.matchers.map((m) => m.pattern)).toEqual([CUOTA_TEXT]);
    expect(state.linked.map((l) => [l.date, l.amount.value, l.cuota, l.link_source])).toEqual([
      ["1994-03-10", 705_000, null, "auto"],
      ["1994-02-10", 700_000, null, "auto"],
    ]);
    // Tied lines are no longer proposed; the other debit still is.
    const left = await call<{ lines: LoanCuotaCandidateLine[] }>("GET", `/api/accounts/${loanId}/loan-cuota-candidates?q=vitestlcl`);
    expect(left.json.lines.map((l) => l.amount.value)).toEqual([45_000]);
  });

  it("a cuota logged with the lender's figures pairs with its bank debit, and the ledger follows", async () => {
    if (skip) return;
    const logged = await call<unknown>("POST", `/api/accounts/${loanId}/mortgage-payments`, {
      occurred_on: "1994-02-10",
      pago_pay: 700_000,
      interes_pay: 380_000,
      incendio_pay: 12_000,
      desgravamen_pay: 8_000,
      cuota: "1",
      min_loan: 20,
      max_loan: 60,
      credito_restante_loan: 3990,
    });
    expect(logged.status, JSON.stringify(logged.json)).toBe(201);
    clearAggregationCache();
    const state = await links();
    expect(state.linked.map((l) => [l.date, l.cuota])).toEqual([
      ["1994-03-10", null],
      ["1994-02-10", "1"],
    ]);
    const matches = mortgageCardMatches(loanId);
    const cuota1 = matches.payments.find((p) => p.cuota === "1")!;
    expect(cuota1.line?.source).toBe("account");
    expect(cuota1.line?.amount_clp).toBe(700_000);
    // The debit of March waits for its cuota's detail.
    expect(matches.unmatched_lines.map((l) => l.amount_clp)).toEqual([705_000]);
    expect(deptoAccountMarkClpAtYmd(loanId, "1994-02-10")?.value_clp).toBe(3990 * UF);
    expect(deptoAccountMarkClpAtYmd(propertyId, "1994-02-10")?.value_clp).toBe(1010 * UF);
    // The expense line of the cuota counts its carrying cost only: the capital is saving.
    const line = cachedFlowsExpenseLines().find((l) => (l.merchant ?? "").includes(`${CUOTA_TEXT} 000101`))!;
    expect(line.expense_deposit_links?.map((d) => [d.depto_cuota, d.amortization_clp, d.carrying_clp])).toEqual([["1", 300_000, 400_000]]);
  });

  it("a cuota imported later is tied at import", async () => {
    if (skip) return;
    await importDebits("vitest-lcl-2.xlsx", "1994-04-15", [{ date: "1994-04-11", text: `${CUOTA_TEXT} 000103`, amount: 710_000 }]);
    const state = await links();
    expect(state.linked.map((l) => l.amount.value)).toEqual([710_000, 705_000, 700_000]);
  });

  it("an untied movement stays untied, and running again changes nothing", async () => {
    if (skip) return;
    const state = await links();
    const march = state.linked.find((l) => l.amount.value === 705_000)!;
    const untied = await call<{ ok: boolean }>("PUT", `/api/accounts/${loanId}/loan-cuota-links`, { purchase_key: march.purchase_key, status: "refused" });
    expect(untied.status).toBe(200);
    clearAggregationCache();
    expect((await links()).linked.map((l) => l.amount.value)).toEqual([710_000, 700_000]);
    const before = linkRows();
    expect(before.map((r) => r.status).sort()).toEqual(["linked", "linked", "refused"]);
    clearAggregationCache();
    cachedFlowsExpenseLines();
    await importDebits("vitest-lcl-2.xlsx", "1994-04-15", [{ date: "1994-04-11", text: `${CUOTA_TEXT} 000103`, amount: 710_000 }]);
    expect(linkRows()).toEqual(before);
    // Tied back by hand: a person's tie, which a matcher's removal leaves alone.
    await call("PUT", `/api/accounts/${loanId}/loan-cuota-links`, { purchase_key: march.purchase_key, status: "linked" });
    const matcherId = (await links()).matchers[0]!.id;
    const removed = await call<{ ok: boolean }>("DELETE", `/api/accounts/${loanId}/loan-cuota-matchers/${matcherId}`);
    expect(removed.status).toBe(200);
    clearAggregationCache();
    const after = await links();
    expect(after.matchers).toEqual([]);
    expect(after.linked.map((l) => [l.amount.value, l.link_source])).toEqual([[705_000, "manual"]]);
  });

  it("a second loan takes its own movements, and a property with no loan is listed without one", async () => {
    if (skip) return;
    const second = await call<PropertyCreateResponse>("POST", "/api/real-estate/properties", {
      name: "Vitest LCL Casa",
      opened_on: "1994-01-10",
      // Valued in dollars, with a loan stated in pesos: neither currency is the UF.
      appraisal_currency: "usd",
      appraisal: 100_000,
      loan: { name: "Otro Banco Vitest LCL", currency: "clp", payment_currency: "clp", balance_loan: 30_000_000, equity_paid_pay: 10_000_000, payment_terms: { payment_type: "variable", cuota_day: 11 }, grace_cuotas: 0, charged_outside_balance_loan: 0 },
    });
    expect(second.status, JSON.stringify(second.json)).toBe(201);
    secondPropertyId = second.json.property_account_id;
    secondLoanId = second.json.loan_account_id ?? 0;
    clearAggregationCache();
    // The dollar appraisal reads in the loan's pesos at the day's rate (400 a dollar).
    expect(loadDeptoLedgerForProperty(secondPropertyId).map((r) => [r.loan_currency, r.credito_restante_uf, r.valor_vivienda_uf])).toEqual([
      ["clp", 30_000_000, 40_000_000],
    ]);
    expect(deptoAccountMarkClpAtYmd(secondLoanId, "1994-01-10")?.value_clp).toBe(30_000_000);
    expect(deptoAccountMarkClpAtYmd(secondPropertyId, "1994-01-10")?.value_clp).toBe(10_000_000);
    // A dearer dollar raises the property's value; what is owed in pesos stays.
    db.prepare(`INSERT INTO fx_daily (date, clp_per_usd) VALUES (?, 420)`).run(DOLLAR_MOVES_DAY);
    clearAggregationCache();
    expect(deptoAccountMarkClpAtYmd(secondPropertyId, DOLLAR_MOVES_DAY)?.value_clp).toBe(12_000_000);
    expect(deptoAccountMarkClpAtYmd(secondLoanId, DOLLAR_MOVES_DAY)?.value_clp).toBe(30_000_000);
    const bare = await call<PropertyCreateResponse>("POST", "/api/real-estate/properties", {
      name: "Vitest LCL Terreno",
      opened_on: "1994-01-10",
      appraisal_currency: "uf",
      appraisal: 900,
    });
    expect(bare.status).toBe(201);
    bareProperty = bare.json.property_account_id;
    expect(bare.json.loan_account_id).toBeNull();
    clearAggregationCache();
    expect(propertyLoanPairs()).toEqual([
      { propertyAccountId: propertyId, loanAccountId: loanId },
      { propertyAccountId: secondPropertyId, loanAccountId: secondLoanId },
      { propertyAccountId: bareProperty, loanAccountId: null },
    ]);
    // The March debit is the first loan's: the second cannot take it until it is untied there.
    const march = (await links()).linked[0]!;
    const taken = await call<{ error: string }>("PUT", `/api/accounts/${secondLoanId}/loan-cuota-links`, { purchase_key: march.purchase_key, status: "linked" });
    expect(taken.status).toBe(400);
    for (const path of [
      "/api/flows/expenses/real-estate",
      "/api/portfolio-groups/real_estate/real-estate-glance",
      "/api/portfolio-groups/liabilities_mortgage/mortgage-glance",
      `/api/accounts/${secondLoanId}/loan-cuota-links`,
      // A loan and a property with nothing but their opening figures, and a property with no loan.
      `/api/accounts/${secondLoanId}/detail-bundle`,
      `/api/accounts/${secondPropertyId}/detail-bundle`,
      `/api/accounts/${bareProperty}/detail-bundle`,
      `/api/accounts/${loanId}/detail-bundle`,
      `/api/accounts/${propertyId}/detail-bundle`,
      "/api/dashboard/page-bundle",
      "/api/dashboard/nav-snapshot",
      "/api/flows/overview",
      "/api/reminders/mortgage-uf",
      "/api/upcoming-payments/recurring",
      "/api/portfolio-groups/liabilities/liabilities-glance",
      "/api/groups/real_estate/consolidated-tables",
      "/api/groups/liabilities/consolidated-tables",
    ]) {
      const res = await fetch(`${base}${path}`);
      expect(res.status, `${path}: ${(await res.text()).slice(0, 300)}`).toBe(200);
    }
    // Twelve page builds from a cold cache, beside the other files of the fork.
  }, 60_000);

  it("two tied lines fit one cuota: nothing fails, the cuota waits for a pick, and the pick pairs it for good", async () => {
    if (skip) return;
    await importDebits("vitest-lcl-3.xlsx", "1994-05-12", [
      { date: "1994-05-10", text: `${CUOTA_TEXT} 000104`, amount: 715_000 },
      { date: "1994-05-10", text: `${CUOTA_TEXT} 000105`, amount: 715_000 },
    ]);
    const found = await call<{ lines: LoanCuotaCandidateLine[] }>("GET", `/api/accounts/${loanId}/loan-cuota-candidates?q=dividendo vitestlcl`);
    const [one, other] = found.json.lines.filter((l) => l.amount.value === 715_000);
    const tie = (line: LoanCuotaCandidateLine, status: "linked" | "refused") =>
      call<{ error?: string }>("PUT", `/api/accounts/${loanId}/loan-cuota-links`, { purchase_key: line.purchase_key, status });
    expect((await tie(one!, "linked")).status).toBe(200);
    expect((await tie(other!, "linked")).status).toBe(200);
    const pairsBefore = pairRows();
    const saved = await call<unknown>("POST", `/api/accounts/${loanId}/mortgage-payments`, {
      occurred_on: "1994-05-10",
      pago_pay: 715_000,
      interes_pay: 380_000,
      incendio_pay: 12_000,
      desgravamen_pay: 8_000,
      cuota: "2",
      min_loan: 20,
      max_loan: 60,
      credito_restante_loan: 3979.5,
    });
    // Two tied debits fit the cuota: it is stored and left unpaired, and the pairs on file are untouched.
    expect(saved.status, JSON.stringify(saved.json)).toBe(201);
    clearAggregationCache();
    expect(loadDeptoLedgerForProperty(propertyId).map((r) => r.cuota)).toContain("2");
    expect(pairRows()).toEqual(pairsBefore);
    expect(toPick()).toEqual([mortgageCuotaAmbiguousConditionKey(loanId, "2")]);
    expect(cuotaStatus(loanId, "2")).toEqual(["ambiguous", null]);
    // The nightly check sees it and does not fail for it: the condition asks for the pick.
    const nightly = checkMortgageCardMatches("1994-05-30");
    expect(nightly.ok).toBe(true);
    expect(nightly.notices?.some((n) => n.includes("cuota 2"))).toBe(true);
    // An ingest write goes through beside it, and every page builds.
    await importDebits("vitest-lcl-3b.xlsx", "1994-05-13", [{ date: "1994-05-12", text: OTHER_TEXT, amount: 9_990 }]);
    expect(toPick()).toHaveLength(1);
    for (const path of [`/api/accounts/${loanId}/detail-bundle`, "/api/flows/expenses/real-estate", "/api/dashboard/page-bundle"]) {
      expect((await fetch(`${base}${path}`)).status, path).toBe(200);
    }
    // The loan's page lists the cuota with the lines that fit it.
    const page = await links();
    expect(page.to_pick.map((p) => [p.cuota, p.paid_on, p.amount, p.lines.map((l) => l.purchase_key).sort()])).toEqual([
      ["2", "1994-05-10", { value: 715_000, currency: "clp" }, [one!.purchase_key, other!.purchase_key].sort()],
    ]);
    // A line that is not a candidate is refused; the pick ties one and sets the other aside.
    const wrong = await call<{ error?: string }>("POST", `/api/accounts/${loanId}/loan-cuota-picks`, { cuota: "2", purchase_key: "checking-mv:0" });
    expect(wrong.status).toBe(400);
    const picked = await call<unknown>("POST", `/api/accounts/${loanId}/loan-cuota-picks`, { cuota: "2", purchase_key: one!.purchase_key });
    expect(picked.status, JSON.stringify(picked.json)).toBe(200);
    expect(toPick()).toEqual([]);
    expect(cuotaStatus(loanId, "2")).toEqual(["matched", "1994-05-10"]);
    expect((await links()).to_pick).toEqual([]);
    expect((await links()).linked.find((l) => l.purchase_key === one!.purchase_key)?.cuota).toBe("2");
    // Tied back, the other debit takes nothing from the pair on file: it waits for a cuota of its own.
    const paired = pairRows();
    expect((await tie(other!, "linked")).status).toBe(200);
    expect(pairRows()).toEqual(paired);
    expect(toPick()).toEqual([]);
    expect((await links()).linked.find((l) => l.purchase_key === other!.purchase_key)?.cuota).toBeNull();
    expect((await tie(other!, "refused")).status).toBe(200);
    expect(pairRows()).toEqual(paired);
  }, 60_000);

  it("a loan known only by its bank payments: tied and waiting, the ledger unmoved until a cuota's detail is entered", async () => {
    if (skip) return;
    // No lender mail and no portal: the peso loan's cuotas reach the app as checking debits only.
    await importDebits("vitest-lcl-4.xlsx", "1994-05-15", [
      { date: "1994-04-11", text: `${PESO_LOAN_TEXT} 0007`, amount: 400_000 },
      { date: "1994-05-10", text: `${PESO_LOAN_TEXT} 0008`, amount: 400_000 },
    ]);
    const path = `/api/accounts/${secondLoanId}`;
    const found = await call<{ lines: LoanCuotaCandidateLine[] }>("GET", `${path}/loan-cuota-candidates?q=otrobanco`);
    const made = await call<LoanCuotaMatcherResult>("POST", `${path}/loan-cuota-matchers`, { purchase_key: found.json.lines[0]!.purchase_key });
    expect(made.status).toBe(201);
    clearAggregationCache();
    const tied = (await call<LoanCuotaLinksResponse>("GET", `${path}/loan-cuota-links`)).json;
    expect(tied.linked.map((l) => [l.date, l.amount.value, l.cuota])).toEqual([
      ["1994-05-10", 400_000, null],
      ["1994-04-11", 400_000, null],
    ]);
    // Who was paid is known; the split is not, so nothing is derived: the balance and the equity stay.
    expect(loadDeptoLedgerForProperty(secondPropertyId).map((r) => r.cuota)).toEqual(["pie"]);
    expect(deptoAccountMarkClpAtYmd(secondLoanId, "1994-05-10")?.value_clp).toBe(30_000_000);
    // Each debit is a whole expense meanwhile: no part of it is set aside as saving.
    const debits = cachedFlowsExpenseLines().filter((l) => (l.merchant ?? "").includes(PESO_LOAN_TEXT));
    expect(debits.map((l) => l.expense_deposit_links ?? [])).toEqual([[], []]);
    const waiting = mortgageCardMatches(secondLoanId);
    expect(waiting.payments).toEqual([]);
    expect(waiting.unmatched_lines.map((l) => [l.date, l.amount_clp])).toEqual([
      ["1994-04-11", 400_000],
      ["1994-05-10", 400_000],
    ]);
    // Nobody imports this loan's cuotas, so a debit past its deadline is a notice of the nightly
    // check, never a failure (April's is already older than the days the check looks back).
    const nightly = checkMortgageCardMatches("1994-05-30");
    expect(nightly.ok).toBe(true);
    expect((nightly.notices ?? []).filter((line) => line.includes(PESO_LOAN_TEXT)).length).toBe(1);

    // The detail of April's cuota, typed from the lender's statement, in the loan's own pesos.
    const logged = await call<unknown>("POST", `${path}/mortgage-payments`, {
      occurred_on: "1994-04-11",
      pago_pay: 400_000,
      interes_pay: 150_000,
      incendio_pay: 5_000,
      desgravamen_pay: 5_000,
      cuota: "1",
      min_loan: 400_000,
      credito_restante_loan: 29_760_000,
    });
    expect(logged.status, JSON.stringify(logged.json)).toBe(201);
    clearAggregationCache();
    expect(deptoAccountMarkClpAtYmd(secondLoanId, "1994-05-10")?.value_clp).toBe(29_760_000);
    const after = mortgageCardMatches(secondLoanId);
    expect(after.payments.map((p) => [p.cuota, p.status, p.line?.amount_clp])).toEqual([["1", "matched", 400_000]]);
    expect(after.unmatched_lines.map((l) => l.date)).toEqual(["1994-05-10"]);
  }, 60_000);

  it("a dollar loan paid in dollars: every figure in its own currency, valued in pesos at each day's rate", async () => {
    if (skip) return;
    const made = await call<PropertyCreateResponse>("POST", "/api/real-estate/properties", {
      name: "Vitest LCL Condo",
      opened_on: "1994-01-10",
      appraisal_currency: "usd",
      appraisal: 200_000,
      loan: { name: "Vitest LCL Bank", currency: "usd", payment_currency: "usd", balance_loan: 150_000, equity_paid_pay: 50_000, payment_terms: { payment_type: "fixed", cuota_day: 11, agreed_payment_loan: 1200.5 }, grace_cuotas: 0, charged_outside_balance_loan: 0 },
    });
    expect(made.status, JSON.stringify(made.json)).toBe(201);
    dollarPropertyId = made.json.property_account_id;
    dollarLoanId = made.json.loan_account_id ?? 0;
    expect(loanTerms(dollarLoanId)).toMatchObject({ payment_type: "fixed", cuota_day: 11, agreed_payment: 1200.5 });
    clearAggregationCache();
    expect(
      loadDeptoLedgerForProperty(dollarPropertyId).map((r) => [r.loan_currency, r.payment_currency, r.pago_clp, r.restante_clp, r.uf_clp_day])
    ).toEqual([["usd", "usd", 50_000, 150_000, 1]]);
    // 400 pesos a dollar on the opening day.
    expect(deptoAccountMarkClpAtYmd(dollarLoanId, "1994-01-10")?.value_clp).toBe(60_000_000);
    expect(deptoAccountMarkClpAtYmd(dollarPropertyId, "1994-01-10")?.value_clp).toBe(20_000_000);

    // A cuota with cents, as a dollar lender states it.
    const logged = await call<unknown>("POST", `/api/accounts/${dollarLoanId}/mortgage-payments`, {
      occurred_on: "1994-03-10",
      pago_pay: 1200.5,
      interes_pay: 700.25,
      incendio_pay: 10,
      desgravamen_pay: 5.25,
      cuota: "1",
      credito_restante_loan: 149_515,
    });
    expect(logged.status, JSON.stringify(logged.json)).toBe(201);
    // Parts that miss the payment by more than a cent are refused, as by more than a peso on a peso loan.
    const leg = db.prepare(`SELECT movement_id, interest_minor FROM loan_payments WHERE loan_account_id = ? AND cuota = '1' AND leg = 'property'`).get(dollarLoanId) as { movement_id: number; interest_minor: number };
    const setInterest = db.prepare(`UPDATE loan_payments SET interest_minor = ? WHERE movement_id = ?`);
    setInterest.run(leg.interest_minor + 50, leg.movement_id);
    expect(() => syncLoanPaymentFlowParts([])).toThrow(/parts adding up/);
    setInterest.run(leg.interest_minor, leg.movement_id);
    syncLoanPaymentFlowParts([]);
    clearAggregationCache();
    const cuota = loadDeptoLedgerForProperty(dollarPropertyId).find((r) => r.cuota === "1")!;
    expect([cuota.pago_clp, cuota.interes_clp, cuota.amortizacion_clp, cuota.credito_restante_uf]).toEqual([1200.5, 700.25, 485, 149_515]);
    const stored = db
      .prepare(`SELECT m.currency, m.amount_minor, p.principal_minor, p.interest_minor FROM loan_payments p JOIN movements m ON m.id = p.movement_id WHERE p.loan_account_id = ? AND p.cuota = '1' AND p.leg = 'loan'`)
      .get(dollarLoanId) as { currency: string; amount_minor: number; principal_minor: number; interest_minor: number };
    expect(stored).toEqual({ currency: "usd", amount_minor: 120_050, principal_minor: 48_500, interest_minor: 70_025 });
    // 420 pesos a dollar from March on.
    expect(deptoAccountMarkClpAtYmd(dollarLoanId, "1994-03-10")?.value_clp).toBe(149_515 * 420);
    for (const path of [
      `/api/accounts/${dollarLoanId}/detail-bundle`,
      `/api/accounts/${dollarPropertyId}/detail-bundle`,
      `/api/accounts/${dollarLoanId}/detail-bundle?unit=usd`,
      "/api/flows/expenses/real-estate",
      "/api/portfolio-groups/real_estate/real-estate-glance",
      "/api/portfolio-groups/liabilities_mortgage/mortgage-glance",
      "/api/dashboard/page-bundle",
      "/api/flows/overview",
    ]) {
      const res = await fetch(`${base}${path}`);
      expect(res.status, `${path}: ${(await res.text()).slice(0, 300)}`).toBe(200);
    }
    // A loan kept by hand never fails the nightly check, whatever it is paid in.
    expect(checkMortgageCardMatches("1994-03-20").ok).toBe(true);
  }, 60_000);

  it("two equal cuotas and two equal bank lines pair one to one, in date order", async () => {
    if (skip) return;
    await importDebits("vitest-lcl-5.xlsx", "1994-06-20", [
      { date: "1994-06-10", text: `${CUOTA_TEXT} 000106`, amount: 720_000 },
      { date: "1994-06-17", text: `${CUOTA_TEXT} 000107`, amount: 720_000 },
    ]);
    const found = await call<{ lines: LoanCuotaCandidateLine[] }>("GET", `/api/accounts/${loanId}/loan-cuota-candidates?q=dividendo vitestlcl`);
    for (const line of found.json.lines.filter((l) => l.amount.value === 720_000)) {
      const tied = await call<unknown>("PUT", `/api/accounts/${loanId}/loan-cuota-links`, { purchase_key: line.purchase_key, status: "linked" });
      expect(tied.status).toBe(200);
    }
    const pay = (cuota: string, day: string, restante: number) =>
      call<unknown>("POST", `/api/accounts/${loanId}/mortgage-payments`, {
        occurred_on: day,
        pago_pay: 720_000,
        interes_pay: 385_000,
        incendio_pay: 12_000,
        desgravamen_pay: 8_000,
        cuota,
        min_loan: 20,
        max_loan: 60,
        credito_restante_loan: restante,
      });
    // One cuota and two lines that fit it: nothing says which, yet.
    const first = await pay("3", "1994-06-10", 3969);
    expect(first.status, JSON.stringify(first.json)).toBe(201);
    expect(toPick()).toEqual([mortgageCuotaAmbiguousConditionKey(loanId, "3")]);
    // The second cuota makes it two and two: each takes its line by date, and the condition ends.
    const second = await pay("4", "1994-06-17", 3958.5);
    expect(second.status, JSON.stringify(second.json)).toBe(201);
    expect(toPick()).toEqual([]);
    expect(cuotaStatus(loanId, "3")).toEqual(["matched", "1994-06-10"]);
    expect(cuotaStatus(loanId, "4")).toEqual(["matched", "1994-06-17"]);
    // A sync over pairs already on file writes nothing.
    const before = pairRows();
    syncExpenseLinksNow();
    expect(pairRows()).toEqual(before);
  }, 60_000);

  it("a line only a later cuota can take leaves the earlier cuota one candidate: both pair in the same sync", async () => {
    if (skip) return;
    await importDebits("vitest-lcl-6.xlsx", "1994-07-25", [
      { date: "1994-07-01", text: `${CUOTA_TEXT} 000108`, amount: 730_000 },
      { date: "1994-07-10", text: `${CUOTA_TEXT} 000109`, amount: 730_000 },
    ]);
    const found = await call<{ lines: LoanCuotaCandidateLine[] }>("GET", `/api/accounts/${loanId}/loan-cuota-candidates?q=dividendo vitestlcl`);
    for (const line of found.json.lines.filter((l) => l.amount.value === 730_000)) {
      expect((await call<unknown>("PUT", `/api/accounts/${loanId}/loan-cuota-links`, { purchase_key: line.purchase_key, status: "linked" })).status).toBe(200);
    }
    // Cuota 5 fits both lines; cuota 6, nineteen days after the first line, only the second.
    for (const [cuota, day, restante] of [["5", "1994-07-01", 3948], ["6", "1994-07-20", 3937.5]] as const) {
      const saved = await call<unknown>("POST", `/api/accounts/${loanId}/mortgage-payments`, {
        occurred_on: day,
        pago_pay: 730_000,
        interes_pay: 395_000,
        incendio_pay: 12_000,
        desgravamen_pay: 8_000,
        cuota,
        min_loan: 20,
        max_loan: 60,
        credito_restante_loan: restante,
      });
      expect(saved.status, JSON.stringify(saved.json)).toBe(201);
    }
    expect(toPick()).toEqual([]);
    expect(cuotaStatus(loanId, "5")).toEqual(["matched", "1994-07-01"]);
    expect(cuotaStatus(loanId, "6")).toEqual(["matched", "1994-07-10"]);
  }, 60_000);

  it("the group's mortgage ledger with several loans and none named is the caller's error, not a server fault", async () => {
    if (skip) return;
    const none = await call<{ error: string }>("GET", "/api/portfolio-groups/liabilities_mortgage/mortgage-ledger");
    expect(none.status).toBe(400);
    expect(none.json.error).toContain("account_id is required");
    const one = await call<unknown>("GET", `/api/portfolio-groups/liabilities_mortgage/mortgage-ledger?account_id=${loanId}`);
    expect(one.status).toBe(200);
  });
});
