/**
 * The documents another installation kept, put back where its fetchers first left them.
 *
 * An importer moves, stamps or records what it has taken, all outside the database, so a finished
 * `cfraser/` handed to an empty database imports little. `DOCUMENT_RULES` names, per kind of
 * document, where the raw copy ends up and where the fetch put it. What no rule and no
 * `NOT_DOCUMENTS` entry names is listed as left out: a new source has to be added here.
 *
 * Never carried: the ledgers, cursors, stamps, parse caches and archives (all of them say «already
 * done»), browser profiles, traces and screenshots.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ccCardRegistrySchema, SOURCE_IDS, type SourceId } from "nw-tracker-contracts";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { chileDayOf } from "nw-tracker-contracts/formats/dates";
import { BUDA_DIR, BUDA_HISTORY_FILE, BUDA_TRADE_DETAILS_FILE } from "../buda/importHistory.js";
import { AFC_CERTIFICATE } from "../afc/home.js";
import { certificateRead, otherFiles } from "../afpUno/account.js";
import { FINTUAL_CERTIFICADO_CANONICAL_NAME } from "../fintual/certificadoInbox.js";
import { recognisePairs } from "../pensionCertificates/certificatePairs.js";
import { pdfLayoutText } from "../pensionCertificates/certificates.js";
import { ATOMS, type Atom } from "../runner/atoms.js";
import { ensureDir } from "../paths.js";
import { readingInstant } from "../rawReadings.js";

type AtomKey = keyof typeof ATOMS;

export type CapturedDocument = {
  /** The kind of document (a rule's), and whose fetch would have brought it. */
  kind: string;
  fetchedBy: AtomKey | null;
  /** The document's own day, or its month's or year's last; null when it states none in its name. */
  day: string | null;
  /** Relative to the capture and to the replay's `cfraser/`: a file or a folder. */
  from: string;
  to: string;
  /** One mail of a broker scan, which holds many: only the chosen ones are written. */
  scanMail?: string;
  /** Documents of one name are in the same arrival: their import takes them only together. */
  together?: string;
};

type Found = Omit<CapturedDocument, "kind" | "fetchedBy">;
/** `afpByText`: the AFP's certificates whose name says nothing of their read (`certificatePairs.ts`), relative to the root. */
type RuleContext = { root: string; liderCards: ReadonlySet<string>; afpByText: () => ReadonlyMap<string, { day: string | null; wholeLife: boolean }> };
type DocumentRule = { kind: string; fetchedBy: AtomKey | null; find: (ctx: RuleContext) => Found[] };

/** The day a name states: `YYYY-MM-DD`, else the last day of its `YYYY-MM` or its leading `YYYY`. */
export function dayOfName(name: string): string | null {
  const day = /(?<!\d)(20\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(?!\d)/.exec(name);
  if (day) return day[0];
  const month = /(?<!\d)(20\d{2})-(0[1-9]|1[0-2])(?!\d)/.exec(name);
  if (month) return new Date(Date.UTC(Number(month[1]), Number(month[2]), 0)).toISOString().slice(0, 10);
  const year = /^(20\d{2})(?!\d)/.exec(name);
  return year ? `${year[1]}-12-31` : null;
}

function entries(root: string, dir: string): fs.Dirent[] {
  const abs = path.join(root, dir);
  if (!fs.existsSync(abs)) return [];
  return fs
    .readdirSync(abs, { withFileTypes: true })
    .filter((e) => !e.name.startsWith("."))
    // By code unit: a seed's draw follows the order, which must not depend on the machine's language.
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

const filesIn = (root: string, dir: string) => entries(root, dir).filter((e) => e.isFile()).map((e) => e.name);
const foldersIn = (root: string, dir: string) => entries(root, dir).filter((e) => e.isDirectory()).map((e) => e.name);

function filesUnder(root: string, dir: string): string[] {
  return [...filesIn(root, dir).map((f) => path.join(dir, f)), ...foldersIn(root, dir).flatMap((d) => filesUnder(root, path.join(dir, d)))];
}

/** The files of `from`'s folders, all put in `to` under their own names. */
const files =
  (from: readonly string[], to: string, only: RegExp = /./) =>
  ({ root }: RuleContext): Found[] =>
    from.flatMap((dir) =>
      filesIn(root, dir)
        .filter((name) => only.test(name))
        .map((name) => ({ day: dayOfName(name), from: path.join(dir, name), to: path.join(to, name) }))
    );

/** A site's stored answers (`rawReadings.ts`), by the Chile day they were read, like the documents of that read. */
const readings =
  (dir: string, only: RegExp = /./) =>
  ({ root }: RuleContext): Found[] =>
    filesIn(root, dir).flatMap((name) => {
      const at = readingInstant(name);
      return at !== null && only.test(name) ? [{ day: chileDayOf(at), from: path.join(dir, name), to: path.join(dir, name) }] : [];
    });

const inPlace =
  (dir: string) =>
  ({ root }: RuleContext): Found[] =>
    filesUnder(root, dir).map((rel) => ({ day: dayOfName(path.basename(rel)), from: rel, to: rel }));

function jsonFile(file: string): unknown {
  // json-ok: a capture's file; each reader checks the fields it takes
  return JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
}

function textField(value: unknown, key: string, file: string): string {
  const v = (value as Record<string, unknown> | null)?.[key];
  if (typeof v !== "string") throw new Error(`${file}: no «${key}»`);
  return v;
}

const PDF = /\.pdf$/i;

const AFP_CERTIFICATES = "afp-uno-certs";

/** With a whole history kept, all of the AFP's documents: the server does not take one that states where the money came from after a year's certificates opened the ledger. */
function afpArrival({ root, afpByText }: RuleContext, day: string | null): string {
  const whole = filesIn(root, AFP_CERTIFICATES).some((n) => certificateRead(n)?.scope === "whole") || [...afpByText().values()].some((f) => f.wholeLife);
  return whole ? "afp-uno" : `afp-uno ${day}`;
}

function afpCertificatesByText(root: string, textOf: (file: string) => string): ReturnType<RuleContext["afpByText"]> {
  const others = otherFiles(path.join(root, AFP_CERTIFICATES));
  const { pairs } = recognisePairs(others, textOf);
  const pairOf = (file: string) => pairs.find((p) => p.contributions === file || p.movements === file);
  return new Map(others.map((file) => {
    const pair = pairOf(file);
    return [path.relative(root, file), { day: pair ? chileDayOf(pair.at) : null, wholeLife: pair?.wholeLife ?? false }];
  }));
}

function ruleContext(root: string, liderCards: ReadonlySet<string>, textOf: (pdf: string) => string = (file) => pdfLayoutText(fs.readFileSync(file))): RuleContext {
  let afp: ReturnType<RuleContext["afpByText"]> | undefined;
  return { root, liderCards, afpByText: () => (afp ??= afpCertificatesByText(root, textOf)) };
}

const afpFilesByText = (wholeLife: boolean) => (ctx: RuleContext): Found[] =>
  [...ctx.afpByText()].filter(([, f]) => f.wholeLife === wholeLife).map(([rel, { day }]) => ({ day, from: rel, to: rel, together: afpArrival(ctx, day) }));
const JSON_FILE = /\.json$/;

const PAYSLIP_READINGS = "payroll-parsing-output/per-pdf";

/** The captured payslips, each its own arrival with its reading. */
const payslips = (ctx: RuleContext): Found[] => inPlace("liquidaciones")(ctx).map((d) => ({ ...d, together: d.from }));

/**
 * The stored readings of payslips: of the older layouts the parser no longer reads, the only ones. A reading's name is
 * the SHA-256 of the PDF it read, so it is taken only with a captured payslip of those bytes, at the path it names
 * (the parser reads any other again).
 */
function payslipReadings(ctx: RuleContext): { taken: Found[]; orphans: string[] } {
  const taken: Found[] = [];
  const orphans: string[] = [];
  const names = filesIn(ctx.root, PAYSLIP_READINGS).filter((n) => JSON_FILE.test(n));
  if (names.length === 0) return { taken, orphans };
  const bytesOf = new Map(payslips(ctx).map((d) => [d.from, { ...d, sha: createHash("sha256").update(fs.readFileSync(path.join(ctx.root, d.from))).digest("hex") }]));
  for (const name of names) {
    const rel = path.join(PAYSLIP_READINGS, name);
    const said = jsonFile(path.join(ctx.root, rel));
    const sha = textField(said, "pdf_sha256", rel);
    if (name !== `${sha}.json`) throw new Error(`${rel}: this payslip reading names another PDF than its file name does`);
    const payslip = bytesOf.get(textField(said, "source_pdf", rel));
    if (payslip?.sha === sha) taken.push({ day: payslip.day, from: rel, to: rel, together: payslip.from });
    else orphans.push(rel);
  }
  return { taken, orphans };
}

export const DOCUMENT_RULES: readonly DocumentRule[] = [
  // Bank PDFs go back to the inbox: placing them is the organizer's work, and part of what a replay tests.
  {
    kind: "card-statement",
    fetchedBy: "santanderDocs",
    find: ({ root, liderCards }) =>
      foldersIn(root, "credit-card-statements").flatMap((last4) =>
        filesUnder(root, path.join("credit-card-statements", last4)).map((from) => {
          const name = path.basename(from);
          const day = dayOfName(name);
          if (!liderCards.has(last4)) return { day, from, to: path.join("inbox", name) };
          // The organizer reads the issuer from the name the Lider mail fetcher gives.
          if (day === null) throw new Error(`${from}: a filed statement without its date`);
          return { day, from, to: path.join("inbox", `lider-${day} ${name.replace(day, "").trim()}`) };
        })
      ),
  },
  ...(
    [
      ["checking-cartola", "cartolas-cuenta-corriente"],
      ["foreign-checking-cartola", "cartolas-cuenta-corriente-me"],
      ["cuenta-vista-cartola", "cartolas-cuenta-vista"],
      ["credit-line-cartola", "cartolas-linea-credito"],
      ["other-account-cartola", "cartolas-otras-cuentas"],
      ["deposit-certificate", "certificados-depositos-a-plazo"],
    ] as const
  ).map(([kind, dir]): DocumentRule => ({
    kind,
    fetchedBy: "santanderDocs",
    find: ({ root }) => filesUnder(root, dir).filter((f) => PDF.test(f)).map((from) => ({ day: dayOfName(path.basename(from)), from, to: path.join("inbox", path.basename(from)) })),
  })),
  {
    kind: "non-statement-pdf",
    fetchedBy: "santanderDocs",
    // Two folders can hold one name: the folder keeps them apart in the inbox.
    find: ({ root }) => filesUnder(root, "documents").map((from) => ({ day: dayOfName(path.basename(from)), from, to: path.join("inbox", `${path.basename(path.dirname(from))} ${path.basename(from)}`) })),
  },
  { kind: "unplaced-inbox-file", fetchedBy: "santanderDocs", find: files(["inbox"], "inbox") },
  { kind: "card-payment-receipt", fetchedBy: "santanderDocs", find: (ctx) => files(["santander-payment-receipts", "santander-payment-receipts/imported"], "santander-payment-receipts", JSON_FILE)(ctx).map((d) => ({ ...d, day: textField(jsonFile(path.join(ctx.root, d.from)), "date", d.from).slice(0, 10) })) },

  // The bank session's captures.
  { kind: "santander-card-feed", fetchedBy: "santanderSession", find: files(["santander-movements", "santander-movements/imported"], "santander-movements", /^card-movements-.*\.json$/) },
  {
    kind: "santander-usd-capture",
    fetchedBy: "santanderSession",
    find: ({ root }) => ["santander-captures", "santander-captures/imported", "santander-captures/unnamed"].flatMap((dir) => foldersIn(root, dir).filter((d) => d.endsWith("-usd")).map((d) => ({ day: dayOfName(d), from: path.join(dir, d), to: path.join("santander-captures", d) }))),
  },
  { kind: "santander-statement-json", fetchedBy: "santanderSession", find: files(["santander-statement-json", "santander-statement-json/archive"], "santander-statement-json", JSON_FILE) },
  {
    kind: "checking-listing-xlsx",
    fetchedBy: "santanderSession",
    // The archive's copies carry the fetch day before the bank's one name: the day goes behind it, where the importer still knows the file.
    find: ({ root }) =>
      filesIn(root, "checking-ultimos-movimientos/imported").map((name) => {
        const from = path.join("checking-ultimos-movimientos/imported", name);
        const [, day, base, ext] = /^(\d{4}-\d{2}-\d{2}) (.+)(\.xlsx)$/i.exec(name) ?? [];
        if (day === undefined) throw new Error("checking-ultimos-movimientos/imported: a listing without its fetch day");
        // The file's time is when the bank listed it: the importer orders and dates the listings by it.
        const written = fs.statSync(path.join(root, from)).mtime.toISOString().slice(0, 10);
        if (written !== day) throw new Error(`the checking listing of ${day} has the time of ${written}: the capture was copied without the files' times. Copy it again with them (cp -p, scp -p, rsync -a, or a backup's own tar -xf)`);
        return { day, from, to: path.join("inbox", `${base} ${day}${ext}`) };
      }),
  },
  { kind: "lider-card-feed", fetchedBy: "liderSession", find: files(["lider-card-feed", "lider-card-feed/imported"], "lider-card-feed", JSON_FILE) },
  { kind: "racional-read", fetchedBy: "racionalFetch", find: files(["racional-movements", "racional-movements/imported"], "racional-movements", JSON_FILE) },

  // Mail documents.
  ...(
    [
      ["lider-receipt", "liderBoletas", "lider-boletas/staged"],
      ["grocery-receipt", null, "grocery-receipts/staged"],
    ] as const
  ).map(([kind, fetchedBy, dir]): DocumentRule => ({
    kind,
    fetchedBy,
    find: ({ root }) => foldersIn(root, dir).map((d) => ({ day: dayOfName(d), from: path.join(dir, d), to: path.join(dir, d) })),
  })),
  { kind: "fintual-document", fetchedBy: "fintualDocs", find: inPlace("fintual-acciones") },
  { kind: "apple-mail", fetchedBy: "appleMailFetch", find: files(["apple-mail", "apple-mail/imported"], "apple-mail", JSON_FILE) },
  {
    kind: "broker-mail",
    fetchedBy: "brokerFetch",
    find: ({ root }) =>
      filesIn(root, "broker-emails")
        .filter((n) => /^scan-.*\.json$/.test(n))
        .flatMap((name) => {
          const rel = path.join("broker-emails", name);
          const mails = jsonFile(path.join(root, rel));
          if (!Array.isArray(mails)) throw new Error(`${rel}: not a list of mails`);
          return mails.map((m) => ({ day: textField(m, "date", rel).slice(0, 10), from: rel, to: rel, scanMail: textField(m, "message_id", rel) }));
        }),
  },
  {
    kind: "stream-mail",
    // The commands that send these mails read them themselves (`readMailStream`): no fetch stages them.
    fetchedBy: null,
    find: ({ root }) =>
      foldersIn(root, "mail-cache").flatMap((dir) =>
        filesIn(root, path.join("mail-cache", dir)).map((name) => {
          const rel = path.join("mail-cache", dir, name);
          return { day: textField((jsonFile(path.join(root, rel)) as { mail?: unknown }).mail, "sent_at_chile", rel).slice(0, 10), from: rel, to: rel };
        })
      ),
  },
  { kind: "afc-document", fetchedBy: "afcCartolas", find: files(["afc-certs/cartolas"], "afc-certs/cartolas", PDF) },
  // The site's one certificate, always of the whole history: it has no day of its own.
  { kind: "afc-document", fetchedBy: "afc", find: ({ root }) => filesIn(root, "afc-certs").filter((n) => n === AFC_CERTIFICATE).map((n) => ({ day: null, from: path.join("afc-certs", n), to: path.join("afc-certs", n) })) },

  // The sites' stored answers, sent again with `--stored`.
  { kind: "afc-reading", fetchedBy: "afc", find: readings("afc-readings") },
  // One kind and one arrival for a day's account and its certificates, which are sent together.
  { kind: "afp-uno-reading", fetchedBy: "afpUno", find: (ctx) => readings("afp-uno-readings")(ctx).map((d) => ({ ...d, together: afpArrival(ctx, d.day) })) },
  {
    kind: "afp-uno-reading",
    // Nothing without an account: they do not say that the source was read.
    fetchedBy: null,
    find: (ctx) =>
      files([AFP_CERTIFICATES], AFP_CERTIFICATES, PDF)(ctx).flatMap((d) => {
        const name = path.basename(d.from);
        const read = certificateRead(name);
        if (read === null && !/^\d{4}-\d{2}-\d{2}-(?:cotizaciones|movimientos)\.pdf$/.test(name)) return [];
        const day = read === null ? d.day : chileDayOf(read.at);
        return [{ ...d, day, together: afpArrival(ctx, day) }];
      }),
  },
  // A pair of the whole life is enough to build the account, with no reading of it.
  { kind: "afp-uno-reading", fetchedBy: "afpUno", find: afpFilesByText(true) },
  { kind: "afp-uno-reading", fetchedBy: null, find: afpFilesByText(false) },
  {
    kind: "metlife-reading",
    fetchedBy: "metlifeRead",
    // The older ones are among the captures a person made, which are left.
    find: ({ root }) => ["metlife-captures", "metlife-readings"].flatMap((dir) => foldersIn(root, dir).filter((d) => d.startsWith("read-")).map((d) => ({ day: dayOfName(d), from: path.join(dir, d), to: path.join("metlife-readings", d) }))),
  },
  { kind: "fintual-reading", fetchedBy: "fintualPositions", find: readings("fintual-readings", /^positions-/) },
  { kind: "fintual-goals-reading", fetchedBy: "fintualGoals", find: readings("fintual-readings", /^goals-/) },
  { kind: "fintual-wallet-list", fetchedBy: "fintualWallet", find: readings("fintual-readings", /^wallet-list-/) },
  { kind: "fintual-reading", fetchedBy: "fintualWallet", find: readings("fintual-readings", /^(?!positions-|goals-|catalog-|wallet-list-)/) },
  { kind: "fintual-catalog", fetchedBy: "fintualCatalog", find: readings("fintual-readings", /^catalog-/) },
  // Beside the files put by hand (below): the server knows one event stated by both, whichever arrives first.
  { kind: "exchange-reading", fetchedBy: "budaApi", find: readings("buda-readings") },
  { kind: "fund-name-lookup", fetchedBy: null, find: readings("fund-name-readings") },
  {
    kind: "exchange-history",
    // Put there by hand. The list's trades are read with their details, so one arrival brings them all.
    fetchedBy: null,
    find: (ctx) =>
      files([BUDA_DIR], BUDA_DIR)(ctx)
        .filter(({ to }) => to === `${BUDA_DIR}/${BUDA_HISTORY_FILE}` || BUDA_TRADE_DETAILS_FILE.test(path.basename(to)))
        .map((d) => ({ ...d, together: BUDA_DIR })),
  },
  {
    kind: "fintual-transactions-certificate",
    // Mailed or dropped by a person, it is installed under one name; the inbox installs it again.
    fetchedBy: null,
    find: ({ root }) => filesIn(root, ".").filter((n) => n === FINTUAL_CERTIFICADO_CANONICAL_NAME).map((from) => ({ day: null, from, to: path.join("inbox", "certificado_de_transacciones.csv") })),
  },
  { kind: "payslip", fetchedBy: "bukPayslipMails", find: payslips },
  // Handed in and not answered yet: they wait again.
  { kind: "payslip", fetchedBy: null, find: inPlace("payslips-waiting") },
  // Of its payslip's kind, so that a gap in one is a gap in the other.
  { kind: "payslip", fetchedBy: null, find: (ctx) => payslipReadings(ctx).taken },
  { kind: "payroll-parameters", fetchedBy: null, find: files(["previred-indicadores"], "previred-indicadores", PDF) },
];

/** Whether a replay's `cfraser/` holds anything that this atom's fetch brought. */
export function holdsDocumentOf(atom: AtomKey, cfraser: string): boolean {
  const ctx = ruleContext(cfraser, new Set());
  return DOCUMENT_RULES.some((rule) => rule.fetchedBy === atom && rule.find(ctx).length > 0);
}

/** Never dropped by a selection: public facts, not a person's document. */
const PUBLIC_KINDS: ReadonlySet<string> = new Set(["payroll-parameters", "fintual-catalog", "fund-name-lookup"]);

/** What the setup wizard or a person wrote: carried whole. None holds a secret (those are in the Keychain). */
const SETTINGS = /^(setup|[a-z-]+-fetch|organize-identifiers|payslip-answers|hoa-mail|inbox-not-statements)\.json$/;

/** Top-level names that hold no raw document: state, caches, derived files, or what a sign-in left. */
const NOT_DOCUMENTS = [
  /^\./, /\.log(\.\d+)?$/, /-traces$/, /^mail-(cursor|pending|first-read)$/, /^mail-pending-released\.jsonl$/, /^payment-receipt-mails$/,
  /^cc-statements-/, /-from-pdf\.json$/, /^inbox-organize-manifest\.json$/, /^scraper-diagnostics$/, /^racional-captures$/,
  // Every row of the mailed certificates is in the installed one.
  /^cmf-ffm-cartera$/, /^cc-cards\.json$/, /^fintual-certificado$/,
];

/** The top-level folders the rules read. In a list of its own, so that a name in the summary is one the program writes. */
export const RULE_FOLDERS: ReadonlySet<string> = new Set([
  "credit-card-statements", "cartolas-cuenta-corriente", "cartolas-cuenta-corriente-me", "cartolas-cuenta-vista", "cartolas-linea-credito", "cartolas-otras-cuentas",
  "certificados-depositos-a-plazo", "documents", "inbox", "santander-payment-receipts", "santander-movements", "santander-captures", "santander-statement-json",
  "checking-ultimos-movimientos", "lider-card-feed", "racional-movements", "lider-boletas", "grocery-receipts", "fintual-acciones", "apple-mail", "broker-emails", "mail-cache",
  "afc-certs", "afc-readings", "afp-uno-readings", "afp-uno-certs", "metlife-captures", "metlife-readings", "fintual-readings", "fund-name-readings", "buda", "buda-readings", "liquidaciones", "payslips-waiting", "payroll-parsing-output", "previred-indicadores",
]);

export type Capture = { root: string; settings: string[]; documents: CapturedDocument[]; leftOut: string[] };

function readCardRegistry(root: string) {
  const file = path.join(root, "cc-cards.json");
  return parseJsonWith(ccCardRegistrySchema, fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "{}", file);
}

export function readCapture(root: string, textOf?: (pdf: string) => string): Capture {
  const ctx = ruleContext(root, new Set(readCardRegistry(root).lider_filename_last4s), textOf);
  const documents = DOCUMENT_RULES.flatMap((rule) =>
    rule.find(ctx).map((d): CapturedDocument => ({ kind: rule.kind, fetchedBy: rule.kind === "card-statement" && path.basename(d.to).startsWith("lider-") ? "liderStatements" : rule.fetchedBy, ...d }))
  );
  const places = new Map<string, string>();
  for (const d of documents) {
    const taken = places.get(d.to);
    if (taken !== undefined && taken !== d.from) throw new Error(`the capture's ${taken} and ${d.from} would both be ${d.to}`);
    places.set(d.to, d.from);
  }
  const used = new Set(documents.map((d) => d.from.split(path.sep)[0]!));
  const top = fs.readdirSync(root).sort();
  const settings = top.filter((n) => SETTINGS.test(n));
  // A known folder with nothing to replay (MetLife's supervised captures alone) is left out by name too.
  const leftOut = top.filter((n) => !used.has(n) && !settings.includes(n) && !NOT_DOCUMENTS.some((re) => re.test(n)));
  // The parser's index is written again by each run.
  const { orphans } = payslipReadings(ctx);
  return { root, settings, documents, leftOut: [...leftOut.filter((n) => n !== "payroll-parsing-output"), ...orphans] };
}

/** Every source's switch in the capture's own `setup.json`, one it does not name being off; null where there is no such file. */
export function capturedSwitches(capture: Capture): Map<SourceId, boolean> | null {
  if (!capture.settings.includes("setup.json")) return null;
  const { sources } = jsonFile(path.join(capture.root, "setup.json")) as { sources: Partial<Record<SourceId, { enabled: boolean }>> };
  return new Map(SOURCE_IDS.map((s) => [s, sources[s]?.enabled === true]));
}

/** The wizard's answers and what a person declared by hand, as they stood before the first run. */
export function stageSettings(capture: Capture, cfraser: string, now: Date): void {
  ensureDir(cfraser);
  for (const name of capture.settings) fs.copyFileSync(path.join(capture.root, name), path.join(cfraser, name));
  const setupFile = path.join(cfraser, "setup.json");
  if (fs.existsSync(setupFile)) {
    // A source whose documents were kept was on when they were read, whatever its switch says now; so was the mail.
    const setup = jsonFile(setupFile) as { sources: Record<string, { enabled: boolean }> };
    for (const d of capture.documents) {
      const source = d.fetchedBy === null ? undefined : (ATOMS[d.fetchedBy] as Atom).source;
      if (source) setup.sources[source] = { ...setup.sources[source], enabled: true };
      if (isFromMail(d)) setup.sources.mail = { ...setup.sources.mail, enabled: true };
    }
    fs.writeFileSync(setupFile, `${JSON.stringify(setup, null, 2)}\n`);
  }
  // The organizer learns the Lider cards from their first statement: a new installation knows none.
  const { lider_filename_last4s: _learned, ...declared } = readCardRegistry(capture.root);
  fs.writeFileSync(path.join(cfraser, "cc-cards.json"), `${JSON.stringify(declared, null, 2)}\n`);
  // The month's check of the holidays against a web page: marked as made, a replay reaches no site.
  fs.writeFileSync(path.join(cfraser, ".holiday-calendars-state.json"), `${JSON.stringify({ last_check_month: chileDayOf(now).slice(0, 7) })}\n`);
}

/** Whether the mailbox is where `d` came from. */
export function isFromMail(d: CapturedDocument): boolean {
  return d.kind === "stream-mail" || (d.fetchedBy !== null && (ATOMS[d.fetchedBy] as Atom).resource === "gmail");
}

/** Files of a staged folder that an import wrote beside the document. */
const IMPORT_STAMPS = new Set(["imported.json", "parsed.json", "slide.png"]);

function copyKeepingTimes(from: string, to: string): void {
  fs.cpSync(from, to, { recursive: true, preserveTimestamps: true, filter: (src) => !IMPORT_STAMPS.has(path.basename(src)) });
}

/** A cached mail names its attachments by the capturing installation's paths: copied, and named by the replay's. */
function stageCachedMail(capture: Capture, d: CapturedDocument, cfraser: string): void {
  const entry = jsonFile(path.join(capture.root, d.from)) as { mail: { attachments?: { file: string }[] } };
  for (const a of entry.mail.attachments ?? []) {
    const rel = a.file.split("/").slice(-3).join("/");
    const to = path.join(cfraser, rel);
    ensureDir(path.dirname(to));
    copyKeepingTimes(path.join(capture.root, rel), to);
    a.file = to;
  }
  fs.writeFileSync(path.join(cfraser, d.to), JSON.stringify(entry));
}

/** Put `documents` where their fetch leaves them, and count them per atom that would have brought them. */
export function stageDocuments(capture: Capture, documents: readonly CapturedDocument[], cfraser: string): Map<AtomKey, number> {
  const scans = new Map<string, Set<string>>();
  const staged = new Map<AtomKey, number>();
  for (const d of documents) {
    if (d.fetchedBy) staged.set(d.fetchedBy, (staged.get(d.fetchedBy) ?? 0) + 1);
    const to = path.join(cfraser, d.to);
    ensureDir(path.dirname(to));
    if (d.scanMail !== undefined) scans.set(d.from, (scans.get(d.from) ?? new Set()).add(d.scanMail));
    else if (d.kind === "stream-mail") stageCachedMail(capture, d, cfraser);
    else copyKeepingTimes(path.join(capture.root, d.from), to);
  }
  for (const [rel, ids] of scans) {
    const chosen = (jsonFile(path.join(capture.root, rel)) as { message_id: string }[]).filter((m) => ids.has(m.message_id));
    const to = path.join(cfraser, rel);
    // A scan split over two batches is one file again once both are in.
    const before = fs.existsSync(to) ? (jsonFile(to) as { message_id: string }[]) : [];
    fs.writeFileSync(to, JSON.stringify([...before, ...chosen]));
  }
  return staged;
}

export const isPublicDocument = (d: CapturedDocument): boolean => PUBLIC_KINDS.has(d.kind);
