import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PAYMENT_PROCESSORS } from "../payments/paymentReceiptMails.js";
import { SHIPMENT_MAIL_SOURCES } from "../shipments/shipmentMails.js";
import { TRANSFER_MAIL_SOURCES } from "../transfers/transferMailSources.js";
import { utilityProviders, utilityStreamName } from "../utilities/utilityProviders.js";
import { INCOMING_WIRE_SOURCES } from "../wires/incomingWiresStep.js";
import { MAIL_POLL_ROUTES, type MailPollAtomId } from "./routes.js";

let dir = "";
let prevDir: string | undefined;

beforeAll(() => {
  prevDir = process.env.CFRASER_CSV_DIR;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "mail-poll-routes-"));
  fs.writeFileSync(
    path.join(dir, "hoa-mail.json"),
    JSON.stringify({ senders: [{ from: "admin@hoa-one.test", provider: "hoa_one" }, { from: "admin@hoa-two.test", provider: "hoa_one" }] })
  );
  process.env.CFRASER_CSV_DIR = dir;
});

afterAll(() => {
  if (prevDir === undefined) delete process.env.CFRASER_CSV_DIR;
  else process.env.CFRASER_CSV_DIR = prevDir;
  fs.rmSync(dir, { recursive: true, force: true });
});

const ids = Object.keys(MAIL_POLL_ROUTES) as MailPollAtomId[];
const allRoutes = () => ids.flatMap((id) => MAIL_POLL_ROUTES[id]());

describe("mail poll routes", () => {
  it("every command has a route", () => {
    for (const id of ids) expect(MAIL_POLL_ROUTES[id]().length, id).toBeGreaterThan(0);
  });

  it("every route searches by exactly one of from / gmraw", () => {
    for (const r of allRoutes()) expect(Object.keys(r.query).filter((k) => k === "from" || k === "gmraw"), JSON.stringify(r)).toHaveLength(1);
  });

  it("streams are unique across commands and never the unread reporter", () => {
    const streams = allRoutes().flatMap((r) => (r.stream ? [r.stream] : []));
    expect(new Set(streams).size).toBe(streams.length);
    expect(streams).not.toContain("shipment-mails/unread");
  });

  it("each stream command's routes are the streams its Main reads", () => {
    const streamsOf = (id: MailPollAtomId) => MAIL_POLL_ROUTES[id]().map((r) => r.stream);
    expect(streamsOf("transfer-mails")).toEqual([
      ...TRANSFER_MAIL_SOURCES.map((s) => `transfer-mails/${s.issuer}`),
      ...INCOMING_WIRE_SOURCES.map((s) => `incoming-wires/${s.slug}`),
    ]);
    expect(streamsOf("payment-receipt-mails")).toEqual(PAYMENT_PROCESSORS.map((p) => `payment-receipts/${p.slug}`));
    expect(streamsOf("utility-bills")).toEqual(utilityProviders().map(utilityStreamName));
    expect(streamsOf("utility-bills")).toContain("utility-bills/hoa_one/admin@hoa-two.test");
    expect(streamsOf("metlife-receipts")).toEqual(["metlife-receipts"]);
    expect(streamsOf("mortgage-simulations")).toEqual(["mortgage-simulations/metlife-service", "mortgage-simulations/metlife-notices"]);
    expect(streamsOf("term-deposit-mails")).toEqual(["term-deposits/santander"]);
    expect(streamsOf("shipment-mails")).toEqual(SHIPMENT_MAIL_SOURCES.map((s) => `shipment-mails/${s.slug}`));
  });

  it("document fetchers and broker mail have no pending stream", () => {
    for (const id of ["santander-docs", "lider-statements", "lider-boletas", "fintual-docs", "apple-mail-fetch", "broker-fetch"] as const) {
      for (const r of MAIL_POLL_ROUTES[id]()) expect(r.stream, id).toBeNull();
    }
  });
});
