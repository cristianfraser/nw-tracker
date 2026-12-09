import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { decodesOrThrowsOwnError, mutated } from "../test/jsonMutation.js";
import { requestNamesUsdAccount, transactionsRequestAccount, transactionsRouteOf } from "./checkingUsd.js";

// Allowed errors: none — transactionsRequestAccount answers a request description or null for any
// URL text and any body (JSON text, a parsed object or anything else); it never throws.

const APIGEE_URL = "https://openbanking.santander.cl/account_balances_transactions_and_withholdings_retail/v1/current-accounts/transactions";
const APIGEE_BODY = { accountId: "009900112233", currency: "USD", limit: 50 };
const TIBCO_BODY = { INPUT: { NumeroCuenta: "009900112233", Divisa: "USD" } };

describe("transactionsRequestAccount", () => {
  it("reads the valid synthetic requests (the property's starting point)", () => {
    expect(transactionsRequestAccount(APIGEE_URL, APIGEE_BODY)?.account).toBe("009900112233");
    expect(transactionsRequestAccount(APIGEE_URL, JSON.stringify(APIGEE_BODY))?.currency).toBe("USD");
  });

  it("answers a request description or null, never throws, for any url and body", () => {
    const bodies = fc.oneof(fc.jsonValue(), fc.string(), mutated(APIGEE_BODY), mutated(TIBCO_BODY), mutated(APIGEE_BODY).map((b) => JSON.stringify(b)));
    const urls = fc.oneof(fc.string(), fc.constant(APIGEE_URL), fc.constant(`${APIGEE_URL}?x=1`));
    fc.assert(
      fc.property(urls, bodies, fc.string(), (url, body, number) => {
        decodesOrThrowsOwnError(
          () => transactionsRequestAccount(url, body),
          (request) => {
            if (request === null) return;
            expect(transactionsRouteOf(url)).toBe(request.route);
            expect(typeof request.account).toBe("string");
            expect(request.currency === null || typeof request.currency === "string").toBe(true);
            expect(typeof requestNamesUsdAccount(request, number)).toBe("boolean");
          }
        );
      })
    );
  });
});
