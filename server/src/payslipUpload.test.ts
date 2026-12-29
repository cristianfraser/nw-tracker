import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import type { PayslipUploadAnswer } from "nw-tracker-contracts";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { checkingAccountId } from "./checkingCartolaImport.js";
import { demoWriteAllowedByPolicy } from "./demoWritePolicy.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";
import { deleteMovements, insertMovement } from "./movementWrites.js";
import { registerIncomePayslipRoutes } from "./routes/incomePayslips.js";
import { stateFixtureDocuments } from "./test/dailyListingFacts.js";

/** The ingest service is a fake one here; every figure is invented. */
let app: Server;
let feeder: Server;
let feederUrl = "";
let base = "";
let seen: { route: string; body: unknown }[] = [];
let answer: { status: number; body: unknown } = { status: 500, body: {} };
const deposits: number[] = [];

const listen = (s: Server) => new Promise<string>((r) => s.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)));

beforeAll(async () => {
  feeder = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      seen.push({ route: `${req.method} ${req.url}`, body: text === "" ? null : JSON.parse(text) });
      res.writeHead(answer.status, { "content-type": "application/json" });
      res.end(JSON.stringify(answer.body));
    });
  });
  feederUrl = await listen(feeder);
  const ex = express();
  ex.use(express.json());
  registerIncomePayslipRoutes(ex);
  app = createServer(ex);
  base = await listen(app);
});
beforeEach(() => {
  seen = [];
  vi.stubEnv("INGEST_URL", feederUrl);
});
afterEach(() => {
  vi.unstubAllEnvs();
  deleteMovements(deposits.splice(0));
});
afterAll(async () => {
  for (const s of [app, feeder]) await new Promise((r) => s.close(r));
});

const NET = 7_123_457;
function deposit(day: string): void {
  const note = `import:cartola|${day.slice(0, 7)}|Principal|VITEST PAYSLIP UPLOAD|on:${day}|amt:${NET}|idx:1`;
  deposits.push(insertMovement({ accountId: checkingAccountId(), occurredOn: day, amount: NET, currency: "clp", note, evidence: APP_EVIDENCE }));
  stateFixtureDocuments();
}
const form = {
  period_month: "2011-03", employer_name: "VITEST TALLER", employer_rut: null, kind: "salary", pension_fund: null, health_provider: null,
  taxable_base: null, total_earnings: null, total_deductions: null, net_pay: NET,
  lines: [{ side: "haber", section: null, label: "Sueldo Base", amount: NET, kind: "base_salary" }],
} as const;
const review = { status: "review", draft: { id: "waiting:a.pdf", discardable: true, form, not_counted: [], problems: [{ code: "few_totals", items: [] }], same_month: null } } as unknown as PayslipUploadAnswer;

async function call(path: string, init?: RequestInit) {
  const res = await fetch(`${base}/api/income/payslips${path}`, init);
  const text = await res.text();
  return { status: res.status, json: (text === "" ? null : JSON.parse(text)) as Record<string, unknown> | null };
}
const post = (path: string, body: unknown) => call(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
function upload(password?: string) {
  const data = new FormData();
  data.append("file", new Blob([Buffer.from("%PDF-synthetic")]), "a.pdf");
  if (password !== undefined) data.append("password", password);
  return call("/upload", { method: "POST", body: data });
}

it("sends the PDF and its password to the ingest service, and answers with the one deposit of its net pay", async () => {
  answer = { status: 200, body: review };
  expect(await upload("clave")).toMatchObject({ status: 200, json: { draft: { deposit: null } } });
  expect(seen).toEqual([{ route: "POST /payslips/upload", body: { content_base64: Buffer.from("%PDF-synthetic").toString("base64"), password: "clave" } }]);
  deposit("2011-03-30");
  expect(await upload()).toMatchObject({ json: { draft: { deposit: { movement_id: deposits[0], received_on: "2011-03-30", amount: NET } } } });
  deposit("2011-04-02");
  expect(await upload()).toMatchObject({ json: { draft: { deposit: null } } });
});

it("passes the person's form and holds it to its shape", async () => {
  const booked = { status: "booked", period_month: "2011-03", employer_name: "VITEST TALLER", net_pay: NET, movement_id: null };
  answer = { status: 200, body: booked };
  expect(await post("", { id: null, form })).toEqual({ status: 200, json: booked });
  expect(seen).toEqual([{ route: "POST /payslips", body: { id: null, form } }]);
  expect(await post("", { id: null, form: { ...form, net_pay: 1.5 } })).toMatchObject({ status: 400 });
  expect(await post("", { id: null, form: { ...form, employer_rut: "11.111.111-2" } })).toMatchObject({ status: 400 });
  expect(seen).toHaveLength(1);
});

it("lists the ones that wait, leaves one out, and words a refusal and a service that is down", async () => {
  answer = { status: 200, body: { drafts: [(review as { draft: unknown }).draft] } };
  expect(await call("/waiting")).toMatchObject({ status: 200, json: { drafts: [{ id: "waiting:a.pdf", deposit: null }] } });
  answer = { status: 200, body: { ok: true } };
  expect(await post("/discard", { id: "waiting:a.pdf" })).toEqual({ status: 204, json: null });
  answer = { status: 400, body: { error: "another_person", message: "it is another person's" } };
  expect(await upload()).toEqual({ status: 400, json: { error: "it is another person's", reason: "another_person" } });
  vi.stubEnv("INGEST_URL", "http://127.0.0.1:9");
  expect(await upload()).toMatchObject({ status: 503, json: { reason: "ingest_unavailable" } });
});

it("is never written on the demo, which asks no service either", async () => {
  for (const path of ["", "/upload", "/discard"]) expect(demoWriteAllowedByPolicy("POST", `/api/income/payslips${path}`)).toBe(false);
});
