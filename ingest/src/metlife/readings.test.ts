import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadMetlifeCaptureDir, metlifeReadingEnvelope } from "./read.js";
import { isWholeMetlifeReading, keepMetlifeAnswer, keptMetlifeReadings, metlifeReadingDir, newMetlifeReadingDir } from "./readings.js";
import { metlifeStatementPayload, type MetlifeApiCall } from "./statement.js";

const API = "https://latam.apis.metlife.com/external/pip/channel/v1/tenants/api";
const CREDIT = "TEST0000A001";
const receivedAt = "2031-04-01T12:00:00.000Z";
const range = { from: "2030-10-01", to: "2031-04-01" };

const calls: { credits: MetlifeApiCall; pending: MetlifeApiCall; history: MetlifeApiCall } = {
  credits: {
    url: `${API}/credits?poliza=${CREDIT}&session=not-to-be-kept`,
    status: 200,
    requestBody: null,
    receivedAt,
    responseBody: { creditInformation: { outstandingBalanceUf: 1500.1234, totalMortgageNumber: 240, lastPaidMortgageNumber: 12, originalDebtUf: 1600, lastPaidMortgageValuePesos: 395000, lastPaymentDate: "2031-03-11", creditGrantingDate: "2030-03-01" } },
  },
  // Right after a payment nothing is due.
  pending: { url: `${API}/payments/pending?mortgage=true`, status: 200, requestBody: null, receivedAt, responseBody: { item: [] } },
  history: {
    url: `${API}/payments/history`,
    status: 200,
    requestBody: { products: [CREDIT], dateRange: range, token: "not-to-be-kept" },
    receivedAt,
    responseBody: {
      refreshToken: "not-to-be-kept",
      items: [
        {
          mortgageNumber: 12, dueDate: "10-03-2031", paymentDate: "11-03-2031", status: "PAGADO", amortizationPesos: 240000, extAmortizationPesos: 0, interestPesos: 145000,
          faultInterestPesos: 0, collectionExpenses: 0, totalMortgageAmmountPesos: 395000,
          insurances: { fireInsurancePesos: 5000, lifeInsurancePesos: 5000, otherInsurancePesos: 0, fireInsuranceUf: 0.125, lifeInsuranceUf: 0.125, otherInsuranceUf: 0 },
        },
      ],
    },
  },
};

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "nw-metlife-readings-"));
  vi.stubEnv("CFRASER_CSV_DIR", root);
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

it("states from the kept answers what the live ones state, and keeps of a request only what it was about", () => {
  const dir = metlifeReadingDir("2031-04-01T12-00-00");
  for (const [name, call] of Object.entries(calls)) {
    expect(isWholeMetlifeReading(dir)).toBe(false);
    keepMetlifeAnswer(dir, name, call);
  }
  expect(isWholeMetlifeReading(dir)).toBe(true);
  expect(() => keepMetlifeAnswer(dir, "credits", calls.credits)).toThrow(/credits\.json could not be written/);
  const { payload, source } = metlifeReadingEnvelope(dir);
  expect(payload).toEqual(metlifeStatementPayload({ ...calls, history: [calls.history] }, receivedAt));
  expect(source.ref).toBe("metlife-read-2031-04-01T12-00-00");
  expect(loadMetlifeCaptureDir(dir).history[0]?.requestBody).toEqual({ products: [CREDIT], dateRange: range });
  for (const file of fs.readdirSync(dir)) expect(fs.readFileSync(path.join(dir, file), "utf8")).not.toContain("not-to-be-kept");
});

it("gives a second reading of one instant a folder of its own, listed after the first", () => {
  const stamp = "2031-04-01T12-00-00-000Z";
  const dirs = [1, 2].map(() => {
    const dir = newMetlifeReadingDir(stamp);
    keepMetlifeAnswer(dir, "credits", calls.credits);
    return dir;
  });
  expect(dirs.map((d) => path.basename(d))).toEqual([`read-${stamp}`, `read-${stamp}_002`]);
  expect(keptMetlifeReadings()).toEqual(dirs);
});

it("lists the readings of both folders by when they were read, and no supervised capture", () => {
  for (const rel of ["metlife-captures/2031-01-01T00-00-00", "metlife-captures/read-2031-02-01T00-00-00", "metlife-readings/read-2031-01-15T00-00-00"]) fs.mkdirSync(path.join(root, rel), { recursive: true });
  expect(keptMetlifeReadings().map((d) => path.basename(d))).toEqual(["read-2031-01-15T00-00-00", "read-2031-02-01T00-00-00"]);
});
