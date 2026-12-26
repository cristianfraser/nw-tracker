/**
 * How good the matcher of transfers between own accounts is (`movementMirrorPairs.ts`), measured
 * against the pairs a person settled. Prints counts only, and when each batch of
 * conversions was made: no amount, name, account number or movement date.
 *
 *   npx tsx scripts/benchmark-mirror-pairs.ts <database> [--truth=<database>]      (from `server/`)
 *
 * With one database: every pair a person converted goes back to its two legs, everything a person
 * said of the legs is forgotten (rejections, income marks, categories, pieces: an import meets rows
 * nobody has filed yet), the matcher runs, and its proposals are held to what the database said before.
 * With `--truth`, the matcher runs on the first database as it is and is held to the second one, the
 * same person's: movements are the same when their bank account (by its number), amount and bank day are.
 *
 * Both files are only read: the matcher works on a temporary copy, deleted at the end. Give a snapshot
 * (`npm run db:snapshot`), never a database a server has open: a file with a pending `-wal` is refused.
 *
 * Then the pairs that convert by themselves (`automaticMirrorSettle.ts`) are made on the copy and held to the
 * same truth, by rule and route: **a rejected, other or filed pair among them ends the run with an error**, and so
 * does a second settle that changes anything. A pair of equal rows (accounts, amount and both days) is the one a person made
 * even when they joined the rows the other way round.
 *
 * Verdicts: «confirmed» a person converted the same pair; «document» the truth holds the same transfer,
 * written from a document; «rejected» a person refused the pair; «other pair» the truth holds a leg in another transfer; «filed» a person filed
 * a leg as spending or income; «undecided» the truth holds both legs unpaired and nobody judged them;
 * «unknown» the truth does not hold the legs. Rejected, other pair and filed are false positives. A
 * confirmation made in a batch from the matcher's own list says less than one made alone: the batches are
 * printed.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";

const args = process.argv.slice(2);
const dbArg = args.find((a) => !a.startsWith("--"));
const truthArg = args.find((a) => a.startsWith("--truth="))?.slice("--truth=".length) ?? null;
if (dbArg == null) {
  console.error("usage: benchmark-mirror-pairs.ts <database> [--truth=<database>]");
  process.exit(2);
}
for (const f of [dbArg, truthArg]) {
  if (f == null) continue;
  if (!fs.existsSync(f)) throw new Error(`${f}: no such file`);
  if (fs.existsSync(`${f}-wal`) && fs.statSync(`${f}-wal`).size > 0) throw new Error(`${f}: has a pending -wal, give a snapshot`);
}
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), "mirror-benchmark-"));
process.on("exit", () => fs.rmSync(scratchDir, { recursive: true, force: true }));
const copyOf = (file: string, name: string) => {
  const to = path.join(scratchDir, name);
  fs.copyFileSync(file, to);
  return to;
};

/** Categories that do not say an outflow was spent (`NON_SPENDING_CATEGORY_SLUGS`, `movementMirrorPairs.ts`). */
const NOT_SPENT = "('unclassified', 'deposits', 'checking_internal_transfer', 'no_cuenta')";

type Truth = {
  confirmed: Map<string, number>;
  documents: Map<string, number>;
  rejected: Set<string>;
  /** Sides inside a transfer, sides a person filed, sides of single rows. */
  paired: Set<string>;
  filed: Set<string>;
  single: Set<string>;
  batches: Map<string, number>;
};

const count = (m: Map<string, number>, k: string, n = 1) => m.set(k, (m.get(k) ?? 0) + n);

/** What names a bank account in both databases: the bank's number. */
function accountLabels(d: Database.Database): Map<number, string> {
  const rows = d.prepare(`SELECT account_id AS id, issuer || ':' || ltrim(number, '0') AS label FROM bank_account_numbers`).all() as { id: number; label: string }[];
  return new Map(rows.map((r) => [r.id, r.label]));
}

/** `byId`: the matcher runs on a copy of this database, so a leg is its movement id; else its account, amount and bank day. */
function readTruth(file: string, byId: boolean): Truth {
  const d = new Database(file, { readonly: true });
  const label = accountLabels(d);
  const side = (account: number, minor: number, currency: string, day: string) => {
    const l = label.get(account);
    return l == null ? null : `${l}|${currency}|${minor}|${day}`;
  };
  const t: Truth = { confirmed: new Map(), documents: new Map(), rejected: new Set(), paired: new Set(), filed: new Set(), single: new Set(), batches: new Map() };
  const automatic = (d.prepare(`SELECT 1 FROM pragma_table_info('movement_mirror_merges') WHERE name = 'automatic'`).get() != null)
    ? "g.automatic" : "0";
  const transfers = d.prepare(
    `SELECT m.from_account_id AS f, m.to_account_id AS t, m.amount_minor AS a, m.currency AS c,
            COALESCE(pf.posted_on, m.occurred_on) AS fd, COALESCE(pt.posted_on, m.occurred_on) AS td,
            g.in_movement_id IS NOT NULL AS merged, COALESCE(${automatic}, 0) AS automatic, substr(g.created_at, 1, 16) AS batch
     FROM movements m
     LEFT JOIN movement_mirror_merges g ON g.transfer_movement_id = m.id
     LEFT JOIN movement_bank_postings pf ON pf.movement_id = m.id AND pf.account_id = m.from_account_id
     LEFT JOIN movement_bank_postings pt ON pt.movement_id = m.id AND pt.account_id = m.to_account_id
     WHERE m.from_account_id IS NOT NULL AND m.counter_currency IS NULL`
  ).all() as { f: number; t: number; a: number; c: string; fd: string; td: string; merged: number; automatic: number; batch: string | null }[];
  for (const m of transfers) {
    if (m.merged && !m.automatic) count(t.batches, m.batch!);
    // On the copy a converted pair gets its legs back under new ids: the undo names them.
    if (byId) continue;
    const out = side(m.f, -m.a, m.c, m.fd);
    const inn = side(m.t, m.a, m.c, m.td);
    if (out != null) t.paired.add(out);
    if (inn != null) t.paired.add(inn);
    if (out == null || inn == null || m.automatic) continue;
    count(m.merged ? t.confirmed : t.documents, `${out}>${inn}`);
  }
  const legs = d.prepare(
    `SELECT m.id, m.account_id AS acc, CASE WHEN m.flow_kind = 'withdrawal' THEN -abs(m.amount_minor) ELSE m.amount_minor END AS a,
            m.currency AS c, COALESCE(p.posted_on, m.occurred_on) AS day,
            EXISTS (SELECT 1 FROM flow_income_overrides o WHERE o.flow_id = m.flow_id AND o.is_excluded = 0 AND (o.income_kind IS NOT NULL OR o.force_include = 1))
              OR EXISTS (SELECT 1 FROM flow_categories x JOIN cc_expense_categories k ON k.id = x.category_id WHERE x.flow_id = m.flow_id AND k.slug NOT IN ${NOT_SPENT}) AS filed
     FROM movements m LEFT JOIN movement_bank_postings p ON p.movement_id = m.id AND p.account_id = m.account_id
     WHERE m.account_id IS NOT NULL`
  ).all() as { id: number; acc: number; a: number; c: string; day: string; filed: number }[];
  const legSide = new Map<number, string>();
  for (const l of legs) {
    const s = byId ? `#${l.id}` : side(l.acc, l.a, l.c, l.day);
    if (s == null) continue;
    legSide.set(l.id, s);
    t.single.add(s);
    if (l.filed) t.filed.add(s);
  }
  const rejections = d.prepare(`SELECT out_movement_id AS o, in_movement_id AS i FROM movement_mirror_pair_rejections`).all() as { o: number; i: number }[];
  for (const r of rejections) if (legSide.has(r.o) && legSide.has(r.i)) t.rejected.add(`${legSide.get(r.o)}>${legSide.get(r.i)}`);
  d.close();
  return t;
}

const cross = truthArg != null;
const truth = readTruth(copyOf(truthArg ?? dbArg, "truth.db"), !cross);

// Imported only once the copy is chosen: importing db.ts opens and migrates the database it finds there.
process.env.NW_TRACKER_TEST_DB = copyOf(dbArg, "run.db");
process.env.BACKGROUND_JOBS_ENABLED = "0";
const { db } = await import("../src/db.js");
const { listMirrorPairCandidates } = await import("../src/movementMirrorPairs.js");
const { undoMirrorConversion } = await import("../src/movementMirrorConvert.js");
const { registerExpenseLinkSync } = await import("../src/expenseLinkSync.js");
const { settleAutomaticMirrorPairs } = await import("../src/automaticMirrorSettle.js");
const { settleBankTransferNotices } = await import("../src/bankTransferNotices.js");
const { bankPostedOn } = await import("../src/movementBankPostings.js");
const { bankRowText } = await import("../src/bankRowFacts.js");
const { minorAmountSql } = await import("../src/moneySql.js");
const { toMinorIn } = await import("../src/displayUnits.js");
const { accountKindSlugForAccountId } = await import("../src/accountBucket.js");
const { daysBetweenIso } = await import("nw-tracker-contracts");

// No deposit links are rebuilt here: an import settles before they are, and with a pair that funded a dollar account
// undone, the dollars spent since have no origin and the rebuild refuses.
registerExpenseLinkSync(() => {});

const label = accountLabels(db);
type Leg = { movement_id: number; account_id: number; amount: number; currency: string; kind_slug: string | null };
const sideOf = (l: Leg, day?: string) => {
  if (!cross) return `#${l.movement_id}`;
  const a = label.get(l.account_id);
  return a == null ? null : `${a}|${l.currency}|${toMinorIn(l.amount, l.currency)}|${day ?? bankPostedOn(l.movement_id, l.account_id)}`;
};

/** The legs each confirmed pair went back to. */
const restored: { out: number; inn: number }[] = [];
if (!cross) {
  const merges = db.prepare(`SELECT transfer_movement_id AS id FROM movement_mirror_merges WHERE in_movement_id IS NOT NULL`).all() as { id: number }[];
  for (const m of merges) {
    const u = undoMirrorConversion(m.id);
    restored.push({ out: u.restored_out_id, inn: u.restored_in_id });
    count(truth.confirmed, `#${u.restored_out_id}>#${u.restored_in_id}`);
    truth.paired.add(`#${u.restored_out_id}`).add(`#${u.restored_in_id}`);
  }
  for (const table of ["movement_mirror_pair_rejections", "flow_income_overrides", "flow_parts", "flow_categories"]) db.prepare(`DELETE FROM ${table}`).run();
  // Each mail meets the rows as an import would. A day before every mail: none is old enough to write a row of its own.
  settleBankTransferNotices("1900-01-01");
}

const VERDICTS = ["confirmed", "document", "rejected", "other pair", "filed", "undecided", "unknown"] as const;
type Verdict = (typeof VERDICTS)[number];
const left = { confirmed: new Map(truth.confirmed), documents: new Map(truth.documents) };
const take = (m: Map<string, number>, k: string) => {
  const n = m.get(k) ?? 0;
  if (n === 0) return false;
  m.set(k, n - 1);
  return true;
};
function verdictOf(out: string, inn: string): Verdict {
  const key = `${out}>${inn}`;
  if (take(left.confirmed, key)) return "confirmed";
  if (take(left.documents, key)) return "document";
  if (truth.rejected.has(key)) return "rejected";
  if (truth.filed.has(out) || truth.filed.has(inn)) return "filed";
  if (truth.single.has(out) && truth.single.has(inn)) return "undecided";
  // A single row of the same account, amount and day may be the leg: then the truth only lacks the other one.
  if ([out, inn].some((side) => truth.paired.has(side) && !truth.single.has(side))) return "other pair";
  return "unknown";
}

const candidates = listMirrorPairCandidates();
/** What the bank prints as an own traspaso, apart from the rest of "high". */
const levelOf = (c: (typeof candidates)[number]) => (c.own_traspaso ? "printed" : c.confidence);
const table = new Map<string, Map<Verdict, number>>();
const levels = new Map<string, Map<Verdict, number>>();
const add = (t: typeof table, row: string, v: Verdict) => {
  const r = t.get(row) ?? new Map<Verdict, number>();
  r.set(v, (r.get(v) ?? 0) + 1);
  t.set(row, r);
};
let notComparable = 0;
for (const c of candidates) {
  const out = sideOf(c.out);
  const inn = sideOf(c.in);
  if (out == null || inn == null) {
    notComparable++;
    continue;
  }
  const v = verdictOf(out, inn);
  add(levels, levelOf(c), v);
  add(table, `${levelOf(c).padEnd(9)} ${c.out.kind_slug} > ${c.in.kind_slug}`, v);
}

const width = Math.max(...[...table.keys()].map((k) => k.length), 20);
const line = (name: string, r: Map<Verdict, number>) => console.log(name.padEnd(width), ...VERDICTS.map((v) => String(r.get(v) ?? 0).padStart(10)));
console.log(`proposals ${candidates.length}${notComparable > 0 ? `, ${notComparable} of them on accounts with no bank number (not compared)` : ""}`);
console.log("".padEnd(width), ...VERDICTS.map((v) => v.padStart(10)));
for (const [k, r] of [...levels].sort()) line(k, r);
console.log("by route");
for (const [k, r] of [...table].sort()) line(k, r);

const total = (m: Map<string, number>) => [...m.values()].reduce((a, b) => a + b, 0);
console.log(`\na person settled: ${total(truth.confirmed)} converted, ${truth.rejected.size} rejected${cross ? `; ${total(truth.documents)} transfers written from documents` : ""}`);
console.log(`conversions by batch: ${[...truth.batches].sort().map(([b, n]) => `${b} ${n}`).join(", ")}`);

if (!cross) {
  const proposed = new Map(candidates.map((c) => [c.out.movement_id, c]));
  const misses = new Map<string, number>();
  const leg = db.prepare(`SELECT id, account_id, amount_minor AS a, occurred_on AS d FROM movements WHERE id = ?`);
  type Row = { id: number; account_id: number; a: number; d: string };
  let found = 0;
  for (const p of restored) {
    if (proposed.get(p.out)?.in.movement_id === p.inn) {
      found++;
      continue;
    }
    const o = leg.get(p.out) as Row;
    const i = leg.get(p.inn) as Row;
    const gap = daysBetweenIso(o.d, i.d);
    const offered = candidates.some(
      (c) =>
        (c.out.movement_id === p.out && c.in_alternatives.some((x) => x.leg.movement_id === p.inn)) ||
        (c.in.movement_id === p.inn && c.out_alternatives.some((x) => x.leg.movement_id === p.out))
    );
    const why = offered
      ? "several equal candidates, offered as the alternative"
      : Math.abs(o.a) !== Math.abs(i.a)
        ? "amount differs"
        : i.d < o.d
          ? "date: the arrival is before the departure"
          : gap > 5
            ? "date: more than 5 days apart"
            : "a leg is not eligible or another pair took it";
    const texts = bankRowText(p.out).description && bankRowText(p.inn).description ? "" : ", a leg with no bank text";
    count(misses, `${why}${texts} (${accountKindSlugForAccountId(o.account_id)} > ${accountKindSlugForAccountId(i.account_id)})`);
  }
  console.log(`\nconfirmed pairs proposed as such: ${found} of ${restored.length}; missed:`);
  for (const [k, n] of [...misses].sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(4)}  ${k}`);
}

// The settle itself, on the copy.
type LegRow = { id: number; account_id: number; amount: number; currency: string; day: string };
const legRows = new Map(
  (
    db
      .prepare(
        `SELECT m.id, m.account_id, ${minorAmountSql("m.amount_minor", "m.currency")} AS amount, m.currency, COALESCE(p.posted_on, m.occurred_on) AS day
         FROM movements m LEFT JOIN movement_bank_postings p ON p.movement_id = m.id AND p.account_id = m.account_id WHERE m.account_id IS NOT NULL`
      )
      .all() as LegRow[]
  ).map((r) => [r.id, r])
);
const legRow = (id: number) => {
  const r = legRows.get(id);
  if (r == null) throw new Error(`movement ${id}: no single row before the settle`);
  return r;
};
const equalKey = (out: number, inn: number) => [legRow(out), legRow(inn)].map((l) => `${l.account_id}|${l.currency}|${l.amount}|${l.day}`).join(">");
const routeOf = (out: number, inn: number) => [out, inn].map((id) => accountKindSlugForAccountId(legRow(id).account_id)).join(" > ");
const equalConfirmed = new Map<string, number>();
for (const p of restored) count(equalConfirmed, equalKey(p.out, p.inn));
const settledByRoute = new Map<string, number>();
for (const p of restored) count(settledByRoute, routeOf(p.out, p.inn));
const linked = new Map(candidates.map((c) => [`${c.out.movement_id}>${c.in.movement_id}`, c.linked_by_hand]));

left.confirmed = new Map(truth.confirmed);
left.documents = new Map(truth.documents);
/** The settle, without the lines it logs: they name movements and days. */
const settleQuietly = () => {
  const log = console.log;
  console.log = () => {};
  try {
    return settleAutomaticMirrorPairs();
  } finally {
    console.log = log;
  }
};
const { converted } = settleQuietly();
const ruleOf = db.prepare(`SELECT rule FROM automatic_mirror_rules WHERE transfer_movement_id = ?`).pluck();
const automatic = new Map<string, Map<Verdict, number>>();
const reproduced = new Map<string, number>();
let wrong = 0;
let unlabelled = 0;
for (const c of converted) {
  const [o, i] = [c.out_movement_id, c.in_movement_id];
  const [out, inn] = [o, i].map((id) => sideOf({ ...legRow(id), movement_id: id, kind_slug: null }, legRow(id).day));
  if (out == null || inn == null) {
    unlabelled++;
    continue;
  }
  const verdict = !cross && take(equalConfirmed, equalKey(o, i)) ? "confirmed" : verdictOf(out, inn);
  if (verdict === "rejected" || verdict === "other pair" || verdict === "filed") wrong++;
  if (verdict === "confirmed") count(reproduced, routeOf(o, i));
  add(automatic, `${String(ruleOf.get(c.transfer_movement_id))}${linked.get(`${o}>${i}`) ? " (linked)" : ""}: ${routeOf(o, i)}`, verdict);
}
console.log(`\nconverted by themselves: ${converted.length}${unlabelled > 0 ? `, ${unlabelled} on accounts with no bank number (not compared)` : ""}`);
for (const [k, r] of [...automatic].sort()) console.log(`  ${k}: ${[...r].map(([v, n]) => `${n} ${v}`).join(", ")}`);
if (!cross) {
  console.log("a person's pairs reproduced, by route:");
  for (const [k, n] of [...settledByRoute].sort()) console.log(`  ${k}: ${reproduced.get(k) ?? 0} of ${n}, ${n - (reproduced.get(k) ?? 0)} left`);
}
// The mails again too: each must stay on the transfer its line became.
settleBankTransferNotices("1900-01-01");
const again = settleQuietly();
console.log(`wrong: ${wrong}; a second settle converts ${again.converted.length} and withdraws ${again.withdrawn}`);
if (wrong > 0 || again.converted.length > 0 || again.withdrawn > 0) process.exitCode = 1;
