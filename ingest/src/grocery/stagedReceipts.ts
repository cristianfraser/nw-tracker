/**
 * The staged grocery receipt corpus and its import stamps. Two staging roots, nothing inferred
 * from file names:
 *  - `cfraser/lider-boletas/staged/<date>-<msgid>/` — the Lider «Boleta Digital» e-mail fetcher's
 *    output (Boleta.pdf + the mail's meta.json + parsed.json). Document kind `email`, chain
 *    `lider` by construction (only that fetcher writes there), key = the mail's message id.
 *  - `cfraser/grocery-receipts/staged/<date>-<source>-<key>/` — the chain-agnostic root (photos of
 *    paper receipts, hand-saved PDFs; see `inbox.ts`): meta.json carries `{source, source_key}`
 *    and parsed.json the parser's `chain` slug; a missing or unknown value throws.
 *
 * Each receipt goes to the server as one `store.receipt`. A final outcome is STAMPED in the dir
 * (`imported.json`: stamp version + sha256 of the parsed.json it sent + the receipt it landed on),
 * and a dir whose stamp is current is not sent again — the staged dirs are the permanent corpus.
 * An outcome that can still change (a receipt waiting for its card line) is not stamped, so it is
 * sent every run until it settles. `--full` ignores stamps (after a wiped database).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  GROCERY_RECEIPT_FAILURE_CODES,
  parsedGroceryReceiptSchema,
  type GroceryReceiptFailureCode,
  type GroceryReceiptPaidWith,
  type ParsedGroceryReceiptContract,
  type StoreReceiptApplyDetails,
  type StoreReceiptBacklogPayload,
  type StoreReceiptDocumentKind,
  type StoreReceiptPayload,
} from "nw-tracker-contracts";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { resolveCfraserDir } from "../paths.js";

export const GROCERY_CHAIN_LIDER = "lider";

/** The generic root's meta.json `source` values (the e-mail root is always `email`). */
export const GENERIC_STAGED_SOURCES = ["pdf", "photo"] as const;
export type GenericStagedSource = (typeof GENERIC_STAGED_SOURCES)[number];

export function liderBoletasStagedDir(cfraserDir = resolveCfraserDir()): string {
  return path.join(cfraserDir, "lider-boletas", "staged");
}

export function groceryReceiptsStagedDir(cfraserDir = resolveCfraserDir()): string {
  return path.join(cfraserDir, "grocery-receipts", "staged");
}

/** `lider_email`: the e-mail fetcher's layout. `generic`: meta.json names the source, parsed.json the chain. */
export type StagingRoot = { kind: "lider_email" | "generic"; dir: string };

export function defaultStagingRoots(cfraserDir = resolveCfraserDir()): StagingRoot[] {
  return [
    { kind: "lider_email", dir: liderBoletasStagedDir(cfraserDir) },
    { kind: "generic", dir: groceryReceiptsStagedDir(cfraserDir) },
  ];
}

/** meta.json of the generic root — written by `inbox.ts`, never inferred. */
export type GenericStagedMeta = {
  source: GenericStagedSource;
  source_key: string;
  original_file?: string;
  original_name?: string;
  ingested_at?: string;
  /** `YYYY-MM-DD` from a photo named `YYYY:MM:DD.<ext>` (`photoTakenOnFromName`). */
  photo_taken_on?: string;
};

/**
 * parsed.json as `parse-grocery-receipts.py` writes it (`grocery_receipt_model.py`). `chain` is the
 * parser's chain slug — required in the generic root (the e-mail root is Lider by construction).
 */
export type ParsedReceipt = ParsedGroceryReceiptContract;

/** Bump to send every staged receipt again (a change to what is sent). */
export const IMPORT_STAMP_VERSION = 1;

export type ImportStamp = {
  import_version: number;
  parsed_sha256: string;
  receipt_key: string;
  receipt_id: number;
  receipt_status: string;
  movement_status: string;
  imported_at: string;
};

export type StagedReceipt = {
  root: StagingRoot["kind"];
  /** The staged dir's name (what the log prints). */
  dir: string;
  /** Absolute path of the staged dir (stamps are written here). */
  path: string;
  document: StoreReceiptDocumentKind;
  key: string;
  chain: string;
  parsed: ParsedReceipt;
  parsed_sha256: string;
  stamp: ImportStamp | null;
  photo_taken_on: string | null;
};

function sha256(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function readStamp(dir: string): ImportStamp | null {
  const file = path.join(dir, "imported.json");
  if (!fs.existsSync(file)) return null;
  try {
    // json-ok: this module wrote the stamp (imported.json, below); an unreadable one is no stamp
    return JSON.parse(fs.readFileSync(file, "utf8")) as ImportStamp;
  } catch {
    return null; // an unreadable stamp is no stamp: the receipt is simply sent again
  }
}

function isGenericSource(v: unknown): v is GenericStagedSource {
  return typeof v === "string" && (GENERIC_STAGED_SOURCES as readonly string[]).includes(v);
}

/** The file that marks a staged dir as holding a receipt document (the parser has not necessarily run). */
function stagedDocumentPresent(root: StagingRoot, dir: string): boolean {
  return root.kind === "lider_email" ? fs.existsSync(path.join(dir, "Boleta.pdf")) : fs.existsSync(path.join(dir, "meta.json"));
}

export function stampIsCurrent(staged: StagedReceipt): boolean {
  const s = staged.stamp;
  return s != null && s.import_version === IMPORT_STAMP_VERSION && s.parsed_sha256 === staged.parsed_sha256;
}

/**
 * Why the parser could not read a staged receipt (`parse-grocery-receipts.py` writes it beside the
 * document and removes it once the receipt parses). Deleting it is a retry.
 */
export const PARSE_ERROR_FILE = "parse-error.json";

export type ParseErrorRecord = {
  parser_version: number;
  text_source: string | null;
  text_sha256: string | null;
  error: string;
  /** Why it failed, from the closed list; null for a record written before the parser named it. */
  failure_code: GroceryReceiptFailureCode | null;
};

export function readParseError(dir: string): ParseErrorRecord | null {
  const file = path.join(dir, PARSE_ERROR_FILE);
  if (!fs.existsSync(file)) return null;
  // json-ok: written by our own parse-grocery-receipts.py; the one field read as a code is checked below
  const record = JSON.parse(fs.readFileSync(file, "utf8")) as Omit<ParseErrorRecord, "failure_code"> & { failure_code?: unknown };
  const code = record.failure_code ?? null;
  if (code !== null && !(GROCERY_RECEIPT_FAILURE_CODES as readonly unknown[]).includes(code)) {
    throw new Error(`${file}: failure_code ${JSON.stringify(code)} is none of ${GROCERY_RECEIPT_FAILURE_CODES.join("/")}`);
  }
  return { ...record, failure_code: code as GroceryReceiptFailureCode | null };
}

/**
 * A recorded parse failure still describes the receipt: nothing to do until a person corrects the
 * text (an `ocr.corrected.txt` written after the failure) or asks for a retry (the record deleted).
 * A parser version bump is read again by `--reparse`, which the parser change runs.
 */
function parseFailureStands(dir: string): boolean {
  const errorFile = path.join(dir, PARSE_ERROR_FILE);
  if (!fs.existsSync(errorFile)) return false;
  const corrected = path.join(dir, "ocr.corrected.txt");
  return !fs.existsSync(corrected) || fs.statSync(corrected).mtimeMs <= fs.statSync(errorFile).mtimeMs;
}

/**
 * Anything still to do: a staged document with no parse yet (unless its parse failure stands), or
 * a parse without a current stamp.
 */
export function hasPendingGroceryReceipts(roots = defaultStagingRoots()): boolean {
  return roots.some((root) => {
    if (!fs.existsSync(root.dir)) return false;
    return fs.readdirSync(root.dir).some((name) => {
      const dir = path.join(root.dir, name);
      if (!stagedDocumentPresent(root, dir)) return false;
      const parsedFile = path.join(dir, "parsed.json");
      if (!fs.existsSync(parsedFile)) return !parseFailureStands(dir);
      const stamp = readStamp(dir);
      return !(stamp && stamp.import_version === IMPORT_STAMP_VERSION && stamp.parsed_sha256 === sha256(fs.readFileSync(parsedFile)));
    });
  });
}

/** Staged dirs that have BOTH meta.json and parsed.json (run the parser first), across all roots. */
export function listStagedReceipts(roots = defaultStagingRoots()): StagedReceipt[] {
  const out: StagedReceipt[] = [];
  for (const root of roots) {
    if (!fs.existsSync(root.dir)) continue;
    for (const name of fs.readdirSync(root.dir).sort()) {
      const dir = path.join(root.dir, name);
      const metaFile = path.join(dir, "meta.json");
      const parsedFile = path.join(dir, "parsed.json");
      if (!fs.existsSync(metaFile) || !fs.existsSync(parsedFile)) continue;
      const parsedBytes = fs.readFileSync(parsedFile);
      const parsed: ParsedReceipt = parseJsonWith(parsedGroceryReceiptSchema, parsedBytes.toString("utf8"), parsedFile);
      // json-ok: meta.json is staged by this repo's fetchers; the keys read are checked below, else it throws
      const meta = JSON.parse(fs.readFileSync(metaFile, "utf8")) as Record<string, unknown>;
      const common = { root: root.kind, dir: name, path: dir, parsed, parsed_sha256: sha256(parsedBytes), stamp: readStamp(dir) };
      if (root.kind === "lider_email") {
        if (typeof meta.message_id !== "string" || !meta.message_id) throw new Error(`${dir}: lider_email meta.json without message_id`);
        if (parsed.chain != null && parsed.chain !== GROCERY_CHAIN_LIDER) {
          throw new Error(`${dir}: the Lider e-mail root holds a receipt the parser attributes to chain ${JSON.stringify(parsed.chain)}`);
        }
        out.push({ ...common, document: "email", key: meta.message_id, chain: GROCERY_CHAIN_LIDER, photo_taken_on: null });
      } else {
        if (!isGenericSource(meta.source)) {
          throw new Error(`${dir}: meta.json source must be one of ${GENERIC_STAGED_SOURCES.join("/")}, got ${JSON.stringify(meta.source)}`);
        }
        if (typeof meta.source_key !== "string" || !meta.source_key) throw new Error(`${dir}: meta.json without source_key`);
        if (!parsed.chain) throw new Error(`${dir}: parsed.json without chain — the generic root requires the parser's chain slug`);
        out.push({
          ...common,
          document: meta.source,
          key: meta.source_key,
          chain: parsed.chain,
          photo_taken_on: typeof meta.photo_taken_on === "string" ? meta.photo_taken_on : null,
        });
      }
    }
  }
  return out;
}

/** The `store.receipt` payload for one staged receipt. */
export function storeReceiptPayload(staged: StagedReceipt): StoreReceiptPayload {
  const p = staged.parsed;
  return {
    document: { kind: staged.document, key: staged.key, photo_taken_on: staged.photo_taken_on },
    receipt: {
      chain: staged.chain,
      number: p.boleta_number,
      branch: p.sucursal,
      city: p.city,
      purchased_at: p.purchased_at,
      purchase_date_source: p.purchased_at == null ? null : (p.purchase_date_source ?? "printed"),
      items: p.items.map((i) => ({
        position: i.position,
        barcode: i.barcode,
        description: i.description,
        qty: i.qty,
        qty_unit: i.qty_unit,
        unit_price: i.unit_price_clp,
        total: i.total_clp,
        discount: i.discount_clp,
        discount_labels: i.discount_labels,
      })),
      receipt_discounts: (p.receipt_discounts ?? []).map((d) => ({ label: d.label, amount: d.amount_clp })),
      payments: p.payments.map((x) => ({ method: x.method, amount: x.amount_clp })),
      loyalty_points: p.mi_club_points,
    },
  };
}

export function writeStamp(staged: StagedReceipt, details: StoreReceiptApplyDetails, now = new Date()): void {
  const stamp: ImportStamp = {
    import_version: IMPORT_STAMP_VERSION,
    parsed_sha256: staged.parsed_sha256,
    receipt_key: details.receipt_key,
    receipt_id: details.receipt_id,
    receipt_status: details.receipt_status,
    movement_status: details.movement.status,
    imported_at: now.toISOString(),
  };
  fs.writeFileSync(path.join(staged.path, "imported.json"), JSON.stringify(stamp, null, 1) + "\n");
  staged.stamp = stamp;
}

/**
 * Remove the stamps of OTHER staged documents of a receipt a higher-ranked document just took
 * over: their stamp says they own it, so they are sent once more and stamped `skipped_duplicate`.
 * Returns the dirs whose stamp was removed.
 */
export function clearDisplacedStamps(all: readonly StagedReceipt[], winner: StagedReceipt, receiptKey: string): string[] {
  const cleared: string[] = [];
  for (const s of all) {
    if (s.path === winner.path || s.stamp?.receipt_key !== receiptKey || s.stamp.receipt_status === "skipped_duplicate") continue;
    fs.rmSync(path.join(s.path, "imported.json"), { force: true });
    s.stamp = null;
    cleared.push(s.dir);
  }
  return cleared;
}

/**
 * Payment methods the parsers print, by what they are for the chain. `card` is the chain's own
 * card (the legs the server's card rules read: `storeReceiptApply.ts` `CHAIN_CARD_RULES` /
 * `CHAIN_MATCH_RULES`); `other_card` a card of another issuer; `efectivo` is cash. Any other
 * method (a gift card, points, a method a parser has not printed before) reads as `unknown`.
 */
const PAYMENT_METHODS_BY_CHAIN: Readonly<Record<string, { card: readonly string[]; other_card: readonly string[] }>> = {
  lider: { card: ["tarjeta_lider_bci"], other_card: [] },
  jumbo: { card: ["t_credito", "cencopay"], other_card: ["t_debito"] },
  easy: { card: ["t_credito", "cencopay"], other_card: ["t_debito"] },
};

/** The payment leg a parsed receipt names and the pesos it carries (see the contract's `paid_amount`). */
export function receiptPaidWith(chain: string, payments: readonly { method: string; amount_clp: number }[]): { paid_with: GroceryReceiptPaidWith; paid_amount: number } {
  const methods = PAYMENT_METHODS_BY_CHAIN[chain] ?? { card: [], other_card: [] };
  const sum = (legs: readonly { amount_clp: number }[]) => legs.reduce((total, p) => total + p.amount_clp, 0);
  const cardLegs = payments.filter((p) => methods.card.includes(p.method));
  if (cardLegs.length > 0) return { paid_with: "card", paid_amount: sum(cardLegs) };
  const total = sum(payments);
  // `tbk_*` is a Transbank card voucher on a Lider receipt: a card, not the chain's.
  if (payments.some((p) => methods.other_card.includes(p.method) || p.method.startsWith("tbk_"))) return { paid_with: "other_card", paid_amount: total };
  if (payments.length > 0 && payments.every((p) => p.method === "efectivo")) return { paid_with: "cash", paid_amount: total };
  return { paid_with: "unknown", paid_amount: total };
}

/** The longest parser error a backlog entry carries (the contract's bound). */
const BACKLOG_ERROR_MAX = 2000;

/**
 * Every staged receipt document that is not done, for `store.receipt_backlog`: `failed` while its
 * parse error stands beside it, `waiting` while it has no current import stamp. `outcomes` is what
 * the server answered this run per staged dir (`awaiting_card_line`, a refusal). Read after the
 * run's parse and sends, so the list is what the next run starts from.
 */
export function receiptBacklog(
  roots: StagingRoot[],
  outcomes: ReadonlyMap<string, string>
): StoreReceiptBacklogPayload["documents"] {
  const out: StoreReceiptBacklogPayload["documents"] = [];
  for (const root of roots) {
    if (!fs.existsSync(root.dir)) continue;
    for (const name of fs.readdirSync(root.dir).sort()) {
      const dir = path.join(root.dir, name);
      if (!stagedDocumentPresent(root, dir)) continue;
      const parseError = readParseError(dir);
      const parsedFile = path.join(dir, "parsed.json");
      const stamp = readStamp(dir);
      const current =
        parseError == null &&
        fs.existsSync(parsedFile) &&
        stamp != null &&
        stamp.import_version === IMPORT_STAMP_VERSION &&
        stamp.parsed_sha256 === sha256(fs.readFileSync(parsedFile));
      if (current) continue;
      // json-ok: meta.json is staged by this repo's fetchers (lider: the mail's `date`; generic: `ingested_at`)
      const meta = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8")) as Record<string, unknown>;
      const stagedAt = root.kind === "lider_email" ? meta.date : meta.ingested_at;
      if (root.kind === "lider_email" && typeof stagedAt !== "string") throw new Error(`${dir}: lider_email meta.json without date`);
      const entry: StoreReceiptBacklogPayload["documents"][number] = {
        root: root.kind,
        dir: name,
        state: parseError ? "failed" : "waiting",
        since: typeof stagedAt === "string" ? stagedAt : null,
        error: parseError ? parseError.error.slice(0, BACKLOG_ERROR_MAX) : null,
        last_outcome: outcomes.get(name)?.slice(0, 200) ?? null,
      };
      if (parseError) entry.failure_code = parseError.failure_code;
      else if (fs.existsSync(parsedFile)) {
        const parsed: ParsedReceipt = parseJsonWith(parsedGroceryReceiptSchema, fs.readFileSync(parsedFile, "utf8"), parsedFile);
        const chain = root.kind === "lider_email" ? GROCERY_CHAIN_LIDER : parsed.chain;
        if (!chain) throw new Error(`${dir}: parsed.json without chain — the generic root requires the parser's chain slug`);
        entry.purchased_at = parsed.purchased_at;
        entry.chain = chain;
        Object.assign(entry, receiptPaidWith(chain, parsed.payments));
      }
      out.push(entry);
    }
  }
  return out;
}
