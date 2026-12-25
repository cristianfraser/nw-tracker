import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { decodesOrThrowsOwnError, mutated } from "../test/jsonMutation.js";
import { metlifeReadAt, metlifeStatementPayload, type MetlifeApiCall, type MetlifeApiName, type MetlifeCalls } from "./statement.js";

// Allowed errors: a plain `Error` naming «MetLife …» (a missing or mistyped field, an unknown
// status, a second credit, a contract refusal). The three answers are recorded captures read from
// disk by `loadMetlifeCaptureDir`, which itself guarantees the record: all three calls present,
// `url` a string naming its answer, `status` 200, `receivedAt` a string. What it passes through
// unchecked is each call's `requestBody` and `responseBody` (any JSON), so those are what the
// properties corrupt. (Deleting a whole call or its `url` is outside the decoder's input domain:
// it dies with a TypeError, reading `status` of undefined, but the loader never produces it.)

const API = "https://latam.apis.metlife.com/external/pip/channel/v1/tenants/api";
const CREDIT = "TEST0000A001";

const CALLS: Record<MetlifeApiName, MetlifeApiCall> = {
  credits: {
    url: `${API}/credits?poliza=${CREDIT}`,
    status: 200,
    requestBody: null,
    receivedAt: "2031-04-01T12:00:01.000Z",
    responseBody: {
      creditInformation: {
        outstandingBalanceUf: 1500.1234,
        totalMortgageNumber: 240,
        lastPaidMortgageNumber: 12,
        originalDebtUf: 1600,
        lastPaidMortgageValuePesos: 395000,
        lastPaymentDate: "2031-03-11",
      },
    },
  },
  pending: {
    url: `${API}/payments/pending?mortgage=true`,
    status: 200,
    requestBody: null,
    receivedAt: "2031-04-01T12:00:02.000Z",
    responseBody: {
      item: [
        {
          idProduct: CREDIT,
          availablePayments: [
            {
              status: "por vencer",
              period: "203104",
              dueDate: "2031-04-10",
              feePesos: 400000,
              feeUf: 10,
              mortgageNumber: 13,
              mortgageInformation: { amortization: 250000, paidInterest: 140000, defaultInterest: 0, collectionFee: 0 },
              minimunFeePesos: 400000,
              minimunFeeUf: 10,
              maximumFeePesos: 480000,
              maximumFeeUf: 12,
            },
          ],
        },
      ],
      metadata: {},
    },
  },
  history: {
    url: `${API}/payments/history`,
    status: 200,
    requestBody: { products: [CREDIT], status: ["PAGADO", "PENDIENTE", "VENCIDO"] },
    receivedAt: "2031-04-01T12:00:03.000Z",
    responseBody: {
      items: [
        {
          mortgageNumber: 13,
          dueDate: "10-04-2031",
          paymentDate: null,
          status: "PENDIENTE",
          amortizationPesos: 250000,
          extAmortizationPesos: 0,
          interestPesos: 140000,
          faultInterestPesos: 0,
          collectionExpenses: 0,
          totalMortgageAmmountPesos: 400000,
          insurances: { fireInsuranceUf: 0.1, lifeInsuranceUf: 0.15, otherInsuranceUf: 0, fireInsurancePesos: null, lifeInsurancePesos: null, otherInsurancePesos: null },
        },
        {
          mortgageNumber: 12,
          dueDate: "10-03-2031",
          paymentDate: "11-03-2031",
          status: "PAGADO",
          amortizationPesos: 240000,
          extAmortizationPesos: 0,
          interestPesos: 145000,
          faultInterestPesos: 0,
          collectionExpenses: 0,
          totalMortgageAmmountPesos: 395000,
          insurances: { fireInsuranceUf: 0.1, lifeInsuranceUf: 0.15, otherInsuranceUf: 0, fireInsurancePesos: 4000, lifeInsurancePesos: 6000, otherInsurancePesos: null },
        },
      ],
      metadata: { limit: 50, offset: 0, totalCount: 2 },
    },
  },
};

/** The valid reading with one answer's body (or the history request) replaced by `body`. */
function withBody(name: MetlifeApiName, field: "requestBody" | "responseBody", body: unknown): Record<MetlifeApiName, MetlifeApiCall> {
  const calls = structuredClone(CALLS);
  calls[name] = { ...calls[name], [field]: body };
  return calls;
}

/** A reading in which exactly one body is corrupted (random corruptions of its valid shape, or any JSON). */
const corruptedReadings: fc.Arbitrary<Record<MetlifeApiName, MetlifeApiCall>> = fc.oneof(
  mutated(CALLS.credits.responseBody).map((b) => withBody("credits", "responseBody", b)),
  mutated(CALLS.pending.responseBody).map((b) => withBody("pending", "responseBody", b)),
  mutated(CALLS.history.responseBody).map((b) => withBody("history", "responseBody", b)),
  mutated(CALLS.history.requestBody).map((b) => withBody("history", "requestBody", b)),
  fc.tuple(fc.constantFrom<MetlifeApiName>("credits", "pending", "history"), fc.jsonValue()).map(([name, b]) => withBody(name, "responseBody", b))
);

const read = (calls: Record<MetlifeApiName, MetlifeApiCall>): MetlifeCalls => ({ ...calls, history: [calls.history] });

describe("MetLife statement decoders", () => {
  it("decode the valid synthetic reading (the properties' starting point)", () => {
    expect(metlifeStatementPayload(read(CALLS), metlifeReadAt(read(CALLS))).history).toHaveLength(2);
  });

  it("metlifeStatementPayload decodes or throws its own error for a reading with corruptions", () => {
    fc.assert(
      fc.property(corruptedReadings, (calls) =>
        decodesOrThrowsOwnError(
          () => metlifeStatementPayload(read(calls), "2031-04-01T12:00:03.000Z"),
          (payload) => {
            expect(payload.credit_number).not.toBe("");
            expect(payload.history.every((h) => Number.isInteger(h.cuota))).toBe(true);
          }
        )
      )
    );
  });

  it("metlifeReadAt answers an ISO instant or throws its own error", () => {
    fc.assert(
      fc.property(fc.tuple(fc.string(), fc.string(), fc.string()), ([a, b, c]) =>
        decodesOrThrowsOwnError(
          () => metlifeReadAt({ credits: { ...CALLS.credits, receivedAt: a }, pending: { ...CALLS.pending, receivedAt: b }, history: [{ ...CALLS.history, receivedAt: c }] }),
          (at) => expect(new Date(at).toISOString()).toBe(at)
        )
      )
    );
  });
});
