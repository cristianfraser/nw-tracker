/** The Buda API import, as `fetch:buda` runs it: split from the command so a test can drive it with answers of its own. */
import { createHash } from "node:crypto";
import path from "node:path";
import { compareDecimals, divideDecimals, INGEST_RUN_STEP_LINE_MAX, ingestNoticeSubject, lateIsRecent, type ExchangeAccountHistoryApplyDetails, type ExchangeAccountHistoryPayload } from "nw-tracker-contracts";
import { chileDayOf } from "nw-tracker-contracts/formats/dates";
import type { KeyedNotice } from "../gapNotice.js";
import { readKeychainSecretIfPresent } from "../keychain.js";
import { NotStoredError, pruneReadings, RawReading, storedReadings } from "../rawReadings.js";
import { ClassifiedStepError, stepFailureClassOf } from "../stepFailure.js";
import { BUDA_READING, BudaBrokenListError, budaFile, budaReader, budaSite, redactBuda, type BudaCredentials, type BudaDeps, type BudaReader } from "./apiClient.js";
import { budaApiHistory, readBudaAccount, type BudaAccount, type BudaApiHistory } from "./apiHistory.js";
import type { CurrencyCheck } from "./feeReadings.js";
import { BUDA_KEY_ACCOUNT, BUDA_KEY_COMMAND, BUDA_KEYCHAIN_SERVICE, BUDA_SECRET_ACCOUNT } from "./keychainItems.js";
import { gapNotices, readBudaFiles, sendApiHistory, sendBudaHistory, type BudaImport, type Send } from "./importHistory.js";

/** Not one that starts as the files' own subject does: each route judges the subjects that start with its own. */
export const BUDA_API_GAP_SUBJECT = "api-buda";

/** The key and its secret, or null when neither is stored. */
export function budaCredentials(read: (service: string, account: string) => string | null = readKeychainSecretIfPresent): BudaCredentials | null {
  const [key, secret] = [read(BUDA_KEYCHAIN_SERVICE, BUDA_KEY_ACCOUNT), read(BUDA_KEYCHAIN_SERVICE, BUDA_SECRET_ACCOUNT)];
  if (key === null && secret === null) return null;
  if (key === null || secret === null) {
    throw new ClassifiedStepError({ class: "needs_owner", kind: "not_set_up" }, `Buda's API ${key === null ? "key" : "secret"} is not in the Keychain, and its ${key === null ? "secret" : "key"} is: run ${BUDA_KEY_COMMAND}`);
  }
  return { key, secret };
}

type Gaps = ExchangeAccountHistoryApplyDetails["gaps"];

/** What the files' history leaves open too, its own import already says (`import:buda-history`). */
export function gapsNotInFiles(gaps: Gaps, files: ExchangeAccountHistoryPayload | null): Gaps {
  const said = [...(files?.events ?? [])];
  const isNew = (type: "coin_send" | "coin_receive", day: string, coin: string, amount: string): boolean => {
    const at = said.findIndex((e) => (e.type === "coin_send" || e.type === "coin_receive") && e.type === type && e.day === day && e.coin === coin && compareDecimals(e.units, amount) === 0);
    if (at >= 0) said.splice(at, 1);
    return at < 0;
  };
  return {
    sends_without_fee: gaps.sends_without_fee.filter((g) => isNew("coin_send", g.day, g.coin, g.units)),
    receives_without_cost: gaps.receives_without_cost.filter((g) => isNew("coin_receive", g.day, g.coin, g.units)),
    // Judged by route: a send with its fee stated may be unclear where the files' own is not.
    unclear: gaps.unclear,
    fees_unsettled: gaps.fees_unsettled,
  };
}

function checkLine(c: CurrencyCheck): string {
  const name = c.currency.toUpperCase();
  if (c.moving) return `  ${name}: its balance was moving, so it is not compared`;
  if (c.difference === null) return `  ${name}: the history moves it, and Buda states no balance of it`;
  return c.closes ? `  ${name}: the history makes the balance` : `  ${name}: the history and the balance differ by ${c.difference}`;
}

function report(h: BudaApiHistory, out: (line: string) => void): void {
  const events = h.payload?.events ?? [];
  const byType = new Map<string, number>();
  for (const e of events) byType.set(e.type, (byType.get(e.type) ?? 0) + 1);
  out(`Buda's API: ${events.length} settled event(s)${events.length === 0 ? "" : ` (${[...byType].map(([type, n]) => `${n} ${type}`).join(", ")})`}; ${h.rejected} rejected or cancelled and left out.`);
  for (const [items, what] of [
    [h.pending, "not settled yet, taken by a later run"],
    [h.retained, "retained by Buda, left out"],
    [h.unserved, "list(s) not given by Buda, as for a market or currency never used"],
    [h.held.map((x) => `${x.what} (${x.day ?? "no date"}): ${x.why}`), "held, not sent"],
  ] as const) {
    if (items.length > 0) out(`${items.length} ${what}: ${items.join(", ")}`);
  }
  out("Each currency, its history against its balance:");
  for (const c of h.checks) out(checkLine(c));
}

/** A balance the history does not make, one notice per currency and difference: a new difference is a new one, and an old one that stays is not repeated. */
function balanceNotices(h: BudaApiHistory): KeyedNotice[] {
  return h.checks
    .filter((c) => !c.moving && !c.closes)
    .map((c) => {
      const name = c.currency.toUpperCase();
      const sign = c.difference?.startsWith("-") ? "-" : "";
      // Rounded: each new amount may be off by its last digit.
      const by = c.difference === null ? "no balance" : `${sign}${divideDecimals(c.difference.replace("-", ""), "1", c.currency === "clp" ? 0 : 6)}`; // convention-ok: Buda's pesos have no cents that count
      const unserved = h.unserved.length > 0 ? ` Buda did not give: ${h.unserved.join(", ")}.` : "";
      return {
        subject: ingestNoticeSubject("balance", "buda", c.currency, createHash("sha256").update(by).digest("hex").slice(0, 12)),
        text: (`What Buda's API states of ${name} does not make its balance (${c.difference === null ? "it states none" : `the history makes ${by} more`}): an event is missing there or is read wrong. ` +
          `Compare Buda's list with the account's movements. Closed, it returns only if the difference changes.${unserved}`).slice(0, INGEST_RUN_STEP_LINE_MAX),
        facts: [`${name}: ${by}`],
      };
    });
}

const inShort = (items: readonly string[]) => `${items.slice(0, 5).join("; ")}${items.length > 5 ? "; …" : ""}`;

/** What `read` gives, or null when the file it reads was cut short or holds a list that never held together. */
async function unlessBroken<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (err) {
    if (err instanceof NotStoredError || err instanceof BudaBrokenListError) return null;
    throw err;
  }
}

type KeptAccount = { account: BudaAccount; at: Date; /** The lists Buda refused that reading, each with the older one it is taken from. */ older: Map<string, RawReading> };

/** The newest reading on disk that is whole, or null. A list it was refused is the one the newest older reading was given. */
async function keptAccount(): Promise<KeptAccount | null> {
  const readings = [...storedReadings(BUDA_READING)];
  for (const [i, reading] of readings.entries()) {
    const older: KeptAccount["older"] = new Map();
    const own = budaReader(budaFile(reading));
    const all: BudaReader["all"] = async (endpoint, name, item) => {
      const list = await own.all(endpoint, name, item);
      if (list.unserved === null) return list;
      for (const before of readings.slice(i + 1)) {
        const given = await unlessBroken(() => budaReader(budaFile(before)).all(endpoint, name, item));
        if (given?.unserved !== null) continue;
        older.set(endpoint, before);
        return given;
      }
      return list;
    };
    const account = await unlessBroken(() => readBudaAccount({ one: own.one, all }));
    if (account) return { account, at: reading.at, older };
  }
  return null;
}

/** Drops the older readings, but not one that a kept reading is sent with (`keptAccount`). */
async function pruneBudaReadings(now: Date): Promise<void> {
  const kept = await keptAccount();
  pruneReadings(BUDA_READING, now, new Set([...(kept?.older.values() ?? [])].map((r) => path.basename(r.file))));
}

export async function importBudaApi(o: {
  apply: boolean;
  /** Sends the newest whole reading on disk: no key is read and nothing is asked of the site. */
  stored?: boolean;
  /** Run by the schedule: the server may have it wait for a person's first `--apply`. Never a kept reading: a person or a replay sends it. */
  scheduled?: boolean;
  credentials?: () => BudaCredentials | null;
  deps?: BudaDeps;
  send?: Send;
  files?: () => ExchangeAccountHistoryPayload | null;
  print?: (line: string) => void;
  now?: Date;
}): Promise<BudaImport & { /** The subjects its notices were judged for. */ judged: string[] }> {
  let credentials: BudaCredentials | null = null;
  const clean = (text: string) => (credentials === null ? text : redactBuda(text, credentials));
  const out = (line: string) => (o.print ?? ((l: string) => console.log(l)))(clean(line));
  const now = o.now ?? new Date();
  const nothing = (why: string) => ({ exitCode: 0 as const, result: { nothing_to_do: why }, notices: null, judged: [] });
  try {
    let read: Pick<KeptAccount, "account" | "at">;
    if (o.stored) {
      const kept = await keptAccount();
      if (kept === null) {
        out("No whole reading of Buda's account is kept.");
        return nothing("no reading of Buda's account is kept");
      }
      read = kept;
      out(`Buda's account as read ${kept.at.toISOString()}.`);
      for (const [endpoint, reading] of kept.older) out(`  ${endpoint}: not given then, so as read ${reading.at.toISOString()}.`);
    } else {
      credentials = (o.credentials ?? budaCredentials)();
      if (credentials === null) {
        out(`No Buda API key is stored (${BUDA_KEY_COMMAND}).`);
        return nothing("no Buda API key stored");
      }
      read = { account: await readBudaAccount(budaReader(budaSite(credentials, RawReading.live(BUDA_READING, now), o.deps))), at: now };
    }
    const files = (o.files ?? (() => readBudaFiles()?.payload ?? null))();
    const history = budaApiHistory(read.account);
    report(history, out);
    // An old one is a gap of the history, and stands as a notice; a recent one fails the step until it is settled or old.
    const isRecent = (day: string | null) => day === null || lateIsRecent(day, chileDayOf(now));
    const words = (h: BudaApiHistory["held"][number]) => `${h.day ?? "no date"} ${h.what}: ${h.why}`;
    // The server looks for them on file as it does for the rest: one that is there is not open.
    const sought = history.held.flatMap((h) => (h.facts ? [{ held: h, facts: h.facts }] : []));
    const openHeld = (d?: ExchangeAccountHistoryApplyDetails) => {
      const found = new Set((d?.held_on_file ?? []).map((i) => sought[i]?.held));
      return history.held.filter((h) => !found.has(h));
    };
    const noticesOf = (gaps: Gaps, d?: ExchangeAccountHistoryApplyDetails) => [
      ...gapNotices(gapsNotInFiles(gaps, files), BUDA_API_GAP_SUBJECT, openHeld(d).filter((h) => !isRecent(h.day)).map(words)),
      ...balanceNotices(history),
    ];
    const judged = [BUDA_API_GAP_SUBJECT, ...history.still.map((c) => `balance-buda-${c}-`)];
    const sent: BudaImport =
      history.payload === null
        ? { exitCode: 0, result: { nothing_to_do: "Buda states nothing settled" }, notices: noticesOf({ sends_without_fee: [], receives_without_cost: [], unclear: [], fees_unsettled: [] }) }
        : await sendBudaHistory(
            { ...history.payload, ...(sought.length > 0 ? { held: sought.map((s) => s.facts) } : {}), ...(o.scheduled && !o.stored ? { unattended: true } : {}) },
            { apply: o.apply, send: o.send ?? sendApiHistory(read.at), print: out, noticesOf: (d) => noticesOf(d.gaps, d) }
          );
    // Not after a refusal: an older one may be the last that can be sent. One that waits is whole all the same.
    if (o.apply && !o.stored && sent.exitCode === 0) await pruneBudaReadings(now);
    // Refused, or waiting: nothing of the history was judged.
    if (history.payload !== null && sent.details === undefined) return { ...sent, judged };
    const recent = openHeld(sent.details).filter((h) => isRecent(h.day)).map(words);
    const known = sent.details?.held_on_file?.length ?? 0;
    if (known > 0) out(`${known} of the held event(s) on file already, and left as they are.`);
    const logged = [
      ...(sent.result.logged ?? []),
      ...(history.retained.length > 0 ? [`${history.retained.length} Buda move(s) retained by the exchange, left out`] : []),
      ...(history.unserved.length > 0 ? [`${history.unserved.length} Buda list(s) not given: ${inShort(history.unserved)}`] : []),
    ];
    const result = { ...sent.result, ...(logged.length > 0 ? { logged } : {}) };
    const problems: string[] = [];
    if (recent.length > 0) problems.push(`${recent.length} recent Buda event(s) not sent: ${inShort(recent)}`);
    const unclear = (sent.details?.gaps.unclear ?? []).filter((g) => isRecent(g.day)).map((g) => `${g.day} ${g.type} of ${g.asset.toUpperCase()}`);
    if (unclear.length > 0) problems.push(`${unclear.length} recent Buda event(s) not written, since a row on file may be each: ${inShort(unclear)}. The notice says how to settle them.`);
    if (problems.length === 0) return { ...sent, result, judged };
    for (const p of problems) out(`FAILED — ${p}`);
    return { ...sent, exitCode: 1, judged, result: { ...result, problems: [...(sent.result.problems ?? []), ...problems] } };
  } catch (err) {
    const problem = clean(err instanceof Error ? err.message : String(err));
    out(`FAILED — ${problem}`);
    return { exitCode: 1, result: { problems: [problem], failure_class: stepFailureClassOf(err) ?? "unclassified" }, notices: null, judged: [] };
  }
}
