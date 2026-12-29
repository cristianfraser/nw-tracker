/** The whole command (`import:fintual-wallet --stored`), in a process of its own over invented readings and a made-up server. */
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { resolveRepoRoot } from "../paths.js";

let root: string;
let server: http.Server;
let sent: string[];
/** The kind the server fails to take. */
let refused: string | null;
const usd = (amount: number) => ({ amount, currency: "USD" });

const AT = "2097-11-01T12:00:00.000Z";
/** Keeps one reading: its answers, by request. */
function reading(kind: string, answers: Record<string, { variables?: object; body: unknown }>): void {
  const lines = [{ source: "fintual", kind, fetched_at: AT }, ...Object.entries(answers).map(([request, { variables = {}, body }]) => ({ request, variables, body }))];
  fs.writeFileSync(path.join(root, "fintual-readings", `${kind}-${AT.replace(/[:.]/g, "-")}.jsonl`), lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
}

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "nw-fintual-wallet-"));
  fs.mkdirSync(path.join(root, "fintual-readings"));
  const wallet = { NwTrackerStocksWallet: { body: { stocksWallet: { id: "1", balance: usd(40), pendingAssetBuysAmount: 0, updatedAt: "2097-11-01T10:00:00Z" } } } };
  const empty = ["stocksWalletCashInterests", "stocksWalletDividends", "stocksWalletWithdrawals", "stocksWalletAssetRedemptionInstructions", "stocksWalletCashMergers", "stocksWalletPartialCalls", "stocksWalletCompensations", "stocksPendingDomesticBankWithdrawals", "stocksPendingDivestments", "stocksUsdPaymentsPendingPayments"];
  const lists = {
    ...Object.fromEntries(empty.map((f) => [f, []])),
    stocksDomesticBankDeposits: [{ id: "3", capital: { amount: 95000, currency: "CLP" }, forexOrder: { id: "30", executedAt: "2097-10-02T02:30:00Z", foreignCapital: usd(100) } }],
    stocksWalletAssetSubscriptionInstructions: [{ id: "6", assetOrder: { id: "60", capital: usd(60), asset: { symbol: "ZZWL" }, fulfilledAt: "2097-10-02T02:30:00Z", shares: 1.5, state: "fulfilled" } }],
    stocksWalletReturnOfCapitals: { returnOfCapitals: [] },
    stocksWalletAcatCashActivities: { cashInbounds: [], cashOutbounds: [], fees: [] },
    stocksWalletWarrantExerciseCashActivities: { fees: [], costs: [] },
  };
  reading("cash-interests", { NwTrackerWalletCashInterests: { variables: { limit: 50, offset: 0 }, body: { stocksWalletCashInterests: [] } } });
  reading("wallet-balance", wallet);
  reading("wallet-list", { NwTrackerWalletMovements: { variables: { limit: 100, offset: 0 }, body: lists }, ...wallet });
  sent = [];
  refused = null;
  server = http.createServer((req, res) => {
    let text = "";
    req.on("data", (c: Buffer) => (text += c.toString("utf8")));
    req.on("end", () => {
      const kind = (req.url ?? "").split("/").at(-1)!;
      // json-ok: an envelope of the command's own client
      const e = JSON.parse(text) as { dry_run?: boolean; schema_version: number; payload: { wallet_balance?: unknown } };
      sent.push(e.payload.wallet_balance == null ? kind : "the list to compare");
      if (kind === refused) return void res.writeHead(500).end("down");
      const details: Record<string, unknown> = {
        "broker.movements": { movements: [], problems: [], inserted: 0, duplicates: 0 },
        "broker.balances": { verdicts: [{ status: "mismatch", list_compared: false, line: "differs" }] },
        "broker.listed_trades": { broker: "fintual", trades: 1, new_trades: 1 },
      };
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ status: "applied", kind, schema_version: e.schema_version, retry: false, dry_run: e.dry_run === true, details: details[kind] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});
afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(root, { recursive: true, force: true });
});

async function run(): Promise<{ code: number | null; out: string }> {
  const child = spawn(path.join(resolveRepoRoot(), "node_modules", ".bin", "tsx"), ["src/fintual/importWalletMain.ts", "--stored", "--apply"], {
    cwd: path.join(resolveRepoRoot(), "ingest"),
    env: { PATH: process.env.PATH ?? "", CFRASER_CSV_DIR: root, NW_TRACKER_ROOT_DOTENV: "0", SERVER_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` },
  });
  let out = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (c: Buffer) => (out += c.toString("utf8")));
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  return { code, out };
}

const wantedFile = () => path.join(root, ".fintual-listed-trades-wanted");

it("compares the list with the ledger also when its trades could not be sent, and leaves them wanted", async () => {
  fs.writeFileSync(wantedFile(), "");
  refused = "broker.listed_trades";
  const { code, out } = await run();
  expect(code, out).toBe(1);
  expect(sent.slice(-2)).toEqual(["broker.listed_trades", "the list to compare"]);
  expect(out).toContain("adding up to the stated balance");
  expect(fs.existsSync(wantedFile())).toBe(true);
}, 60_000);

it("wants the list no more once its trades are sent: only the next import of the mails may", async () => {
  fs.writeFileSync(wantedFile(), "");
  const { code, out } = await run();
  expect(code, out).toBe(0);
  expect(sent.slice(-2)).toEqual(["broker.listed_trades", "the list to compare"]);
  expect(fs.existsSync(wantedFile())).toBe(false);
}, 60_000);
