import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { IngestRequestError, type IngestResult } from "nw-tracker-contracts";
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import {
  RECEIPT_WAIT_NOTICE_DAYS, receiptsWithoutAccountNotices, receiptsWithoutAccountReport, reportWaitingReceipts, sendPaymentReceipts, waitingReceiptNotices,
} from "./santander/sendPaymentReceipts.js";
import { sendStaged, type SendStagedOutcome } from "./stagedFiles.js";
import { readStepResult, reportStepResult, STEP_RESULT_ENV } from "./stepResult.js";

function result(over: Partial<IngestResult> = {}): IngestResult {
  return { status: "applied", kind: "test.kind", schema_version: 1, retry: false, dry_run: false, ...over };
}

function staging(names: string[]): { dir: string; files: string[] } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-staged-"));
  return { dir, files: names.map((n) => (fs.writeFileSync(path.join(dir, n), n), path.join(dir, n))) };
}

describe("sendStaged", () => {
  it("archives what the server is done with and keeps a retry or a conflict staged", async () => {
    const { dir, files } = staging(["a.json", "b.json", "c.json"]);
    const answers: Record<string, IngestResult> = {
      "a.json": result(),
      "b.json": result({ retry: true }),
      "c.json": result({ status: "conflict", message: "disagrees" }),
    };
    const reported: [string, string | null][] = [];
    const out = await sendStaged(files, {
      path: (f) => f,
      send: async (f) => answers[path.basename(f)]!,
      report: (f, _r, archivedTo) => void reported.push([path.basename(f), archivedTo]),
    });
    expect(out).toEqual({ exitCode: 0, sent: 3, conflicts: 1 });
    expect(fs.readdirSync(dir).sort()).toEqual(["b.json", "c.json", "imported"]);
    expect(reported).toEqual([
      ["a.json", path.join(dir, "imported", "a.json")],
      ["b.json", null],
      ["c.json", null],
    ]);
  });

  it("stops at the first request that fails, leaving the rest staged", async () => {
    const { dir, files } = staging(["a.json", "b.json"]);
    const out = await sendStaged(files, {
      path: (f) => f,
      send: async () => {
        throw new Error("down");
      },
      report: () => undefined,
    });
    expect(out.exitCode).toBe(1);
    expect(fs.readdirSync(dir).sort()).toEqual(["a.json", "b.json"]);
  });
});

describe("a document that names an account not on file yet", () => {
  const notKnown = new IngestRequestError(422, { error: "undeclared_account", message: "no card carries ·0002" }, "");
  async function send(err: Error, waitForAccount: boolean): Promise<{ out: SendStagedOutcome; staged: string[]; reported: ReturnType<typeof readStepResult> }> {
    const { dir, files } = staging(["a.json", "b.json", "c.json"]);
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nw-step-")), "1.json");
    vi.stubEnv(STEP_RESULT_ENV, file);
    try {
      const out = await sendStaged(files, {
        path: (f) => f,
        waitForAccount,
        send: async (f) => {
          if (path.basename(f) === "b.json") throw err;
          return result();
        },
        report: () => undefined,
      });
      return { out, staged: fs.readdirSync(dir).filter((n) => n.endsWith(".json")).sort(), reported: readStepResult(file) };
    } finally {
      vi.unstubAllEnvs();
    }
  }

  it("waits, staged, in a runner's try: the step passes and says so", async () => {
    const { out, staged, reported } = await send(notKnown, true);
    expect(out).toEqual({ exitCode: 0, sent: 1, conflicts: 0, waiting: { doc: expect.stringMatching(/b\.json$/), notKnown: "no card carries ·0002" } });
    expect(staged).toEqual(["b.json", "c.json"]);
    expect(reported).toEqual({ waiting_for_account: true, nothing_to_do: "waits for an account not on file yet: no card carries ·0002" });
  });

  it("fails without the flag, and any other refusal fails with it", async () => {
    for (const [err, wait] of [
      [notKnown, false],
      [new IngestRequestError(422, { error: "invalid_payload", message: "bad" }, ""), true],
      [new IngestRequestError(500, null, "boom"), true],
    ] as const) {
      const { out, staged, reported } = await send(err, wait);
      expect(out.exitCode).toBe(1);
      expect(staged).toEqual(["b.json", "c.json"]);
      expect(reported).toEqual({});
    }
  });
});

describe("sendPaymentReceipts", () => {
  const names = ["a.json", "b.json", "c.json"];
  const details = { status: "synthesized", movement_id: 1, detail: "written" };
  async function send(answers: Record<string, IngestResult | Error>) {
    const { dir, files } = staging(names);
    const reported: string[] = [];
    const out = await sendPaymentReceipts(
      files.map((file) => ({ file })),
      {
        send: async (d) => {
          const answer = answers[path.basename(d.file)]!;
          if (answer instanceof Error) throw answer;
          return answer;
        },
        report: (d) => void reported.push(path.basename(d.file)),
      }
    );
    return { out, reported, staged: fs.readdirSync(dir).filter((n) => n.endsWith(".json")).sort() };
  }
  const refusal = new IngestRequestError(422, { error: "invalid_payload", message: "the receipt names no card" }, "");
  const noAccount = new IngestRequestError(422, { error: "undeclared_account", message: "no account declares ·0002" }, "");

  it("a refused receipt and a conflict are problems of their own; the others are sent", async () => {
    // A receipt applied before with another payload answers a conflict without details.
    const { out, reported, staged } = await send({ "a.json": refusal, "b.json": result({ status: "conflict", message: "applied with another payload" }), "c.json": result({ details }) });
    expect(out).toEqual({ exitCode: 1, problems: [expect.stringMatching(/^a\.json: .*invalid_payload/), "b.json: conflict — applied with another payload"], waiting: [], withoutAccount: [], answeredAll: true });
    expect(reported).toEqual(["c.json"]);
    expect(staged).toEqual(["a.json", "b.json"]);
  });

  it("a server that does not answer stops it", async () => {
    const { out, reported, staged } = await send({ "a.json": result({ details }), "b.json": new Error("down"), "c.json": result({ details }) });
    expect(out).toEqual({ exitCode: 1, problems: [], waiting: [], withoutAccount: [], answeredAll: false });
    expect(reported).toEqual(["a.json"]);
    expect(staged).toEqual(["b.json", "c.json"]);
  });

  it("a receipt whose card or account is not on file stays staged and fails nothing; the others are sent", async () => {
    const { out, reported, staged } = await send({ "a.json": noAccount, "b.json": result({ details }), "c.json": noAccount });
    expect(out).toMatchObject({ exitCode: 0, problems: [], waiting: [], answeredAll: true });
    expect(out.withoutAccount.map((d) => path.basename(d.file))).toEqual(["a.json", "c.json"]);
    expect(reported).toEqual(["b.json"]);
    expect(staged).toEqual(["a.json", "c.json"]);
  });

  it("a receipt waiting for the bank's document stays staged and fails nothing", async () => {
    const waits = result({ retry: true, details: { status: "waiting_for_bank_document", movement_id: null, detail: "waits" } });
    const { out, staged } = await send({ "a.json": result({ details }), "b.json": waits, "c.json": waits });
    expect(out).toMatchObject({ exitCode: 0, problems: [], answeredAll: true });
    expect(out.waiting.map((d) => path.basename(d.file))).toEqual(["b.json", "c.json"]);
    expect(staged).toEqual(["b.json", "c.json"]);
  });
});

describe("the notice of waiting receipts", () => {
  const TODAY = "2026-09-20";
  const receipt = (paid_on: string, name: string) => ({ file: `/staged/${name}.json`, payload: { paid_on, account_number: "0079990011", card_last4: "7093", amount_clp: 11_000 } });

  it("of a receipt whose card is not on file: none in its first days, one while it is recent, then a gap one standing notice lists", () => {
    const waits = [receipt("2026-09-18", "new"), receipt("2026-08-07", "late"), receipt("2025-02-07", "old")];
    const notices = receiptsWithoutAccountNotices(waits, TODAY);
    expect(notices.map((n) => n.subject)).toEqual(["2026-08-account", "old-without-account"]);
    expect(notices[1]!.facts).toEqual(["2025-02-07 11000 clp from account ·0011 to card ·7093"]);
    expect(notices[1]!.text).toContain(notices[1]!.facts![0]);
    expect(notices[0]!.text).toContain("2026-08-07 from account ·0011 to card ·7093 (late.json)");
    expect(receiptsWithoutAccountReport(waits, TODAY)).toEqual([expect.stringMatching(/^2 receipt\(s\) waiting/), expect.stringMatching(/^history gap: 1 old/)]);
    expect(receiptsWithoutAccountReport([], TODAY)).toEqual([]);
  });

  it("is one per payment month, newest first, and leaves out those the bank may still list", () => {
    const notices = waitingReceiptNotices(
      [
        receipt("2026-03-05", "a"),
        receipt("2026-08-07", "b"),
        receipt("2026-03-09", "c"),
        receipt(addDaysIso(TODAY, -RECEIPT_WAIT_NOTICE_DAYS), "recent"),
        receipt(addDaysIso(TODAY, -RECEIPT_WAIT_NOTICE_DAYS - 1), "late"),
      ],
      TODAY
    );
    expect(notices.map((n) => n.subject)).toEqual(["2026-09", "2026-08", "2026-03"]);
    expect(notices[2]!.text).toMatch(/^2 card payment receipt\(s\).*2026-03-05 from account ·0011 \(a\.json\), 2026-03-09/);
    expect(notices[0]!.text).not.toContain("recent");
  });

  it("closes once none waits: the family is judged with no notice", () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nw-step-")), "1.json");
    vi.stubEnv(STEP_RESULT_ENV, file);
    try {
      reportWaitingReceipts({ waiting: [], withoutAccount: [] }, TODAY);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(readStepResult(file)).toEqual({ keyed_notices: { families: ["payment-receipt-waiting"], notices: [] } });
  });
});

describe("step results", () => {
  it("merges reports into the run's file and reads nothing outside a run", () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nw-step-")), "1.json");
    reportStepResult({ staged: 2 }, {});
    expect(readStepResult(file)).toEqual({});
    reportStepResult({ staged: 2 }, { [STEP_RESULT_ENV]: file });
    reportStepResult({ inserted: 1 }, { [STEP_RESULT_ENV]: file });
    expect(readStepResult(file)).toEqual({ staged: 2, inserted: 1 });
  });
});
