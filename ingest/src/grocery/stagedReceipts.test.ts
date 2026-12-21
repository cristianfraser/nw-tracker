import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  IngestConnectionError,
  IngestRequestError,
  storeReceiptBacklogKind,
  storeReceiptKind,
  type IngestResult,
  type StoreReceiptApplyDetails,
} from "nw-tracker-contracts";
import { sendStagedReceipts } from "./sendReceipts.js";
import {
  clearDisplacedStamps,
  hasPendingGroceryReceipts,
  PARSE_ERROR_FILE,
  readParseError,
  listStagedReceipts,
  receiptBacklog,
  receiptPaidWith,
  stampIsCurrent,
  storeReceiptPayload,
  writeStamp,
  type StagingRoot,
} from "./stagedReceipts.js";

function parsed(key: string, over: Record<string, unknown> = {}) {
  return {
    boleta_number: `9${key.replace(/\D/g, "")}01`,
    caja: "0001",
    sucursal: "CALLE FICTICIA #123",
    city: "COMUNA FICTICIA - SANTIAGO",
    purchased_at: "2037-01-04 20:11:22",
    template: "store",
    items: [
      {
        position: 0,
        barcode: "7801234567890",
        description: "LECHE VITEST 1L",
        qty: "2",
        qty_unit: "un",
        unit_price_clp: 1500,
        total_clp: 3000,
        discount_clp: 500,
        discount_labels: ["RF Lleve N x $"],
      },
    ],
    receipt_discounts: [{ label: "RF CANJE PESOS MCL", amount_clp: 100 }],
    payments: [{ method: "efectivo", amount_clp: 2400 }],
    total_printed_clp: 2400,
    articles_declared: 2,
    mi_club_points: 24,
    parser_version: 4,
    ...over,
  };
}

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function root(kind: StagingRoot["kind"]): StagingRoot {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `vitest-receipts-${kind}-`));
  tmpDirs.push(d);
  return { kind, dir: d };
}

function stageEmail(r: StagingRoot, key: string, over: Record<string, unknown> = {}) {
  const d = path.join(r.dir, key);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, "Boleta.pdf"), "");
  fs.writeFileSync(path.join(d, "meta.json"), JSON.stringify({ message_id: `<${key}@vitest>`, subject: "Boleta", date: "2037-01-05T00:22:00Z", body_text: "" }));
  fs.writeFileSync(path.join(d, "parsed.json"), JSON.stringify(parsed(key, over)));
}

function stagePhoto(r: StagingRoot, key: string, meta: Record<string, unknown> = {}, over: Record<string, unknown> = {}) {
  const d = path.join(r.dir, key);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, "meta.json"), JSON.stringify({ source: "photo", source_key: `sha-${key}`, original_file: "receipt.heic", ...meta }));
  fs.writeFileSync(path.join(d, "parsed.json"), JSON.stringify(parsed(key, { chain: "lider", ...over })));
}

function details(over: Partial<StoreReceiptApplyDetails> = {}): StoreReceiptApplyDetails {
  return {
    chain: "lider",
    receipt_key: "lider|901|2037-01-04",
    receipt_id: 7,
    receipt_status: "inserted",
    other_document: null,
    purchased_at: "2037-01-04 20:11:22",
    purchase_date_source: "printed",
    card_paid: 0,
    items: 1,
    items_classified: 0,
    movement: { status: "not_card_paid" },
    final: true,
    ...over,
  };
}

describe("staged grocery receipts", () => {
  it("reads both roots into documents the contract accepts", () => {
    const email = root("lider_email");
    const photos = root("generic");
    stageEmail(email, "vitest-a");
    stagePhoto(photos, "vitest-p", { photo_taken_on: "2037-01-05" }, { purchased_at: null, purchase_date_source: null, boleta_number: null });
    const [a, p] = [...listStagedReceipts([email]), ...listStagedReceipts([photos])];
    expect(a).toMatchObject({ document: "email", key: "<vitest-a@vitest>", chain: "lider", photo_taken_on: null });
    expect(p).toMatchObject({ document: "photo", key: "sha-vitest-p", chain: "lider", photo_taken_on: "2037-01-05" });

    const payload = storeReceiptKind.payload.parse(storeReceiptPayload(a!));
    expect(payload.receipt).toMatchObject({
      chain: "lider",
      number: "901",
      purchase_date_source: "printed",
      receipt_discounts: [{ label: "RF CANJE PESOS MCL", amount: 100 }],
      payments: [{ method: "efectivo", amount: 2400 }],
      loyalty_points: 24,
    });
    expect(payload.receipt.items[0]).toMatchObject({ unit_price: 1500, total: 3000, discount: 500 });
    const undated = storeReceiptKind.payload.parse(storeReceiptPayload(p!));
    expect(undated).toMatchObject({ receipt: { number: null, purchased_at: null, purchase_date_source: null } });
  });

  it("fails fast on an unknown source or a chain-less parse in the generic root", () => {
    const badSource = root("generic");
    stagePhoto(badSource, "vitest-bad-src", { source: "manual_pdf" });
    expect(() => listStagedReceipts([badSource])).toThrow(/source must be one of pdf\/photo/);
    const noChain = root("generic");
    stagePhoto(noChain, "vitest-no-chain", {}, { chain: undefined });
    expect(() => listStagedReceipts([noChain])).toThrow(/without chain/);
  });

  it("a receipt without a parse, or whose parse changed under its stamp, is pending", () => {
    const email = root("lider_email");
    const photos = root("generic");
    expect(hasPendingGroceryReceipts([email, photos])).toBe(false);
    stagePhoto(photos, "vitest-gate");
    expect(hasPendingGroceryReceipts([photos])).toBe(true);
    const [staged] = listStagedReceipts([photos]);
    writeStamp(staged!, details());
    expect(stampIsCurrent(staged!)).toBe(true);
    expect(hasPendingGroceryReceipts([photos])).toBe(false);
    stagePhoto(photos, "vitest-gate", {}, { items: [{ ...parsed("x").items[0], description: "LECHE VITEST NUEVA" }] });
    expect(hasPendingGroceryReceipts([photos])).toBe(true);
    expect(stampIsCurrent(listStagedReceipts([photos])[0]!)).toBe(false);
    const d = path.join(email.dir, "vitest-gate-mail");
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, "Boleta.pdf"), "");
    expect(hasPendingGroceryReceipts([email])).toBe(true);
  });

  it("a receipt whose parse failure stands waits until its text is corrected or it is retried", () => {
    const photos = root("generic");
    const d = path.join(photos.dir, "vitest-unreadable");
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, "meta.json"), JSON.stringify({ source: "photo", source_key: "sha-x", original_file: "receipt.jpg" }));
    expect(hasPendingGroceryReceipts([photos])).toBe(true);
    const errorFile = path.join(d, PARSE_ERROR_FILE);
    fs.writeFileSync(errorFile, JSON.stringify({ parser_version: 4, text_source: "ocr", text_sha256: "x", error: "no issuer RUT" }));
    expect(readParseError(d)?.error).toBe("no issuer RUT");
    expect(hasPendingGroceryReceipts([photos])).toBe(false);
    const corrected = path.join(d, "ocr.corrected.txt");
    fs.writeFileSync(corrected, "text");
    fs.utimesSync(corrected, new Date(), new Date(Date.now() + 60_000));
    expect(hasPendingGroceryReceipts([photos])).toBe(true);
    fs.rmSync(corrected);
    expect(hasPendingGroceryReceipts([photos])).toBe(false);
    fs.rmSync(errorFile);
    expect(hasPendingGroceryReceipts([photos])).toBe(true);
  });

  it("the backlog lists every staged document not done, failed or waiting, and nothing imported", () => {
    const email = root("lider_email");
    const photos = root("generic");
    stageEmail(email, "vitest-imported");
    const [imported] = listStagedReceipts([email]);
    writeStamp(imported!, details());
    stageEmail(email, "vitest-waiting");
    stagePhoto(photos, "vitest-photo-waiting", { ingested_at: "2037-01-06T10:00:00.000Z" });
    const failedDir = path.join(photos.dir, "vitest-photo-failed");
    fs.mkdirSync(failedDir, { recursive: true });
    fs.writeFileSync(path.join(failedDir, "meta.json"), JSON.stringify({ source: "photo", source_key: "sha-f", original_file: "receipt.jpg" }));
    fs.writeFileSync(path.join(failedDir, PARSE_ERROR_FILE), JSON.stringify({ parser_version: 5, text_source: "ocr", text_sha256: "x", error: "x".repeat(5000) }));

    const documents = receiptBacklog([email, photos], new Map([["vitest-waiting", "awaiting_card_line"]]));
    expect(documents.map((d) => `${d.root}/${d.dir}:${d.state}:${d.since}:${d.last_outcome}`)).toEqual([
      "lider_email/vitest-waiting:waiting:2037-01-05T00:22:00Z:awaiting_card_line",
      "generic/vitest-photo-failed:failed:null:null",
      "generic/vitest-photo-waiting:waiting:2037-01-06T10:00:00.000Z:null",
    ]);
    // The contract takes it: a long parser error is cut to its bound.
    expect(storeReceiptBacklogKind.payload.safeParse({ read_at: "2037-01-07T00:00:00.000Z", documents }).success).toBe(true);
  });

  it("the backlog carries a failed document's code and a waiting one's facts", () => {
    const email = root("lider_email");
    const photos = root("generic");
    stageEmail(email, "vitest-card", { payments: [{ method: "tarjeta_lider_bci", amount_clp: 7000 }, { method: "efectivo", amount_clp: 500 }] });
    stagePhoto(photos, "vitest-cash", {}, { purchased_at: null, purchase_date_source: null });
    for (const [dir, record] of [
      ["vitest-coded", { error: "jumbo: no TOTAL line", failure_code: "no_total" }],
      ["vitest-uncoded", { error: "written before the code" }],
    ] as const) {
      const d = path.join(photos.dir, dir);
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, "meta.json"), JSON.stringify({ source: "photo", source_key: `sha-${dir}`, original_file: "receipt.jpg" }));
      fs.writeFileSync(path.join(d, PARSE_ERROR_FILE), JSON.stringify({ parser_version: 5, text_source: "ocr", text_sha256: "x", ...record }));
    }
    const byDir = new Map(receiptBacklog([email, photos], new Map()).map((d) => [d.dir, d]));
    expect(byDir.get("vitest-card")).toMatchObject({ purchased_at: "2037-01-04 20:11:22", chain: "lider", paid_with: "card", paid_amount: 7000 });
    expect(byDir.get("vitest-card")).not.toHaveProperty("failure_code");
    expect(byDir.get("vitest-cash")).toMatchObject({ purchased_at: null, chain: "lider", paid_with: "cash", paid_amount: 2400 });
    expect(byDir.get("vitest-coded")).toMatchObject({ failure_code: "no_total" });
    expect(byDir.get("vitest-coded")).not.toHaveProperty("paid_with");
    expect(byDir.get("vitest-uncoded")).toMatchObject({ failure_code: null });
    const documents = [...byDir.values()];
    expect(storeReceiptBacklogKind.payload.safeParse({ read_at: "2037-01-07T00:00:00.000Z", documents }).success).toBe(true);
  });

  it("a failure code outside the list throws", () => {
    const photos = root("generic");
    const d = path.join(photos.dir, "vitest-bad-code");
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, PARSE_ERROR_FILE), JSON.stringify({ parser_version: 6, text_source: null, text_sha256: null, error: "x", failure_code: "bad_luck" }));
    expect(() => readParseError(d)).toThrow(/failure_code "bad_luck"/);
  });

  it("names the payment leg a receipt prints, never more", () => {
    const leg = (method: string, amount_clp: number) => ({ method, amount_clp });
    expect(receiptPaidWith("lider", [leg("tbk_credito", 5000)])).toEqual({ paid_with: "other_card", paid_amount: 5000 });
    expect(receiptPaidWith("jumbo", [leg("t_credito", 3000), leg("efectivo", 1000)])).toEqual({ paid_with: "card", paid_amount: 3000 });
    expect(receiptPaidWith("jumbo", [leg("t_debito", 4000)])).toEqual({ paid_with: "other_card", paid_amount: 4000 });
    expect(receiptPaidWith("jumbo", [leg("gift_card", 4000)])).toEqual({ paid_with: "unknown", paid_amount: 4000 });
    expect(receiptPaidWith("lider", [leg("efectivo", 900)])).toEqual({ paid_with: "cash", paid_amount: 900 });
  });

  it("a receipt taken over by a higher-ranked document clears the displaced document's stamp", () => {
    const email = root("lider_email");
    const photos = root("generic");
    stagePhoto(photos, "vitest-twin");
    stagePhoto(photos, "vitest-other");
    stageEmail(email, "vitest-twin-mail");
    const all = [...listStagedReceipts([photos]), ...listStagedReceipts([email])];
    const byDir = (dir: string) => all.find((s) => s.dir === dir)!;
    const [photo, other, mail] = [byDir("vitest-twin"), byDir("vitest-other"), byDir("vitest-twin-mail")];
    writeStamp(photo!, details({ receipt_key: "lider|1|2037-01-04" }));
    writeStamp(other!, details({ receipt_key: "lider|2|2037-01-04" }));
    writeStamp(mail!, details({ receipt_key: "lider|1|2037-01-04", receipt_status: "replaced", other_document: "photo" }));
    expect(clearDisplacedStamps(all, mail!, "lider|1|2037-01-04")).toEqual(["vitest-twin"]);
    expect(fs.existsSync(path.join(photos.dir, "vitest-twin", "imported.json"))).toBe(false);
    expect(stampIsCurrent(other!)).toBe(true);
    expect(stampIsCurrent(mail!)).toBe(true);
  });
});

describe("sending the staged receipts", () => {
  /** Three receipts in order a, b, c; `answer` stands in for the server. */
  async function sendThree(answer: (dir: string) => Partial<IngestResult>) {
    const email = root("lider_email");
    for (const key of ["vitest-a", "vitest-b", "vitest-c"]) stageEmail(email, key);
    const staged = listStagedReceipts([email]);
    const asked: string[] = [];
    const out = await sendStagedReceipts(staged, {
      full: false,
      dryRun: false,
      send: async (r) => {
        asked.push(r.dir);
        return { retry: false, details: details(), ...answer(r.dir) } as IngestResult;
      },
      report: () => {},
    });
    const current = listStagedReceipts([email]).filter(stampIsCurrent).map((r) => r.dir);
    return { out, asked, current, backlog: receiptBacklog([email], out.outcomes) };
  }

  it("a refused receipt fails only itself: the ones after it are sent and keep their own outcome", async () => {
    const { out, asked, current, backlog } = await sendThree((dir) => {
      if (dir === "vitest-a") throw new IngestRequestError(400, null, "no such branch");
      return dir === "vitest-b" ? { retry: true, details: details({ movement: { status: "awaiting_card_line" } }) } : {};
    });
    expect(asked).toEqual(["vitest-a", "vitest-b", "vitest-c"]);
    expect(out).toMatchObject({ refused: 1, unreachable: false });
    expect(current).toEqual(["vitest-c"]);
    expect(backlog.map((d) => [d.dir, d.last_outcome])).toEqual([
      ["vitest-a", "refused: ingest 400: no such branch"],
      ["vitest-b", "awaiting_card_line"],
    ]);
  });

  it("stops at a server that does not answer", async () => {
    const { out, asked, current } = await sendThree((dir) => {
      if (dir === "vitest-b") throw new IngestConnectionError("http://vitest", "ECONNREFUSED", 1, 0, null);
      return {};
    });
    expect(asked).toEqual(["vitest-a", "vitest-b"]);
    expect(out).toMatchObject({ refused: 0, unreachable: true });
    expect(current).toEqual(["vitest-a"]);
  });
});
