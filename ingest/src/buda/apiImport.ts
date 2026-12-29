/** The Buda API import, as `fetch:buda` runs it: split from the command so a test can drive it with answers of its own. */
import { compareDecimals, type ExchangeAccountHistoryApplyDetails, type ExchangeAccountHistoryPayload } from "nw-tracker-contracts";
import { readKeychainSecretIfPresent } from "../keychain.js";
import { ClassifiedStepError, stepFailureClassOf } from "../stepFailure.js";
import { budaReader, redactBuda, type BudaCredentials, type BudaDeps } from "./apiClient.js";
import { budaApiHistory, readBudaAccount, type BudaApiHistory } from "./apiHistory.js";
import type { CurrencyCheck } from "./feeReadings.js";
import { BUDA_KEY_ACCOUNT, BUDA_KEYCHAIN_SERVICE, BUDA_SECRET_ACCOUNT } from "./keychainItems.js";
import { gapNotices, readBudaFiles, sendApiHistory, sendBudaHistory, type BudaImport, type Send } from "./importHistory.js";

/** Not one that starts as the files' own subject does: each route judges the subjects that start with its own. */
export const BUDA_API_GAP_SUBJECT = "api-buda";

/** The key and its secret, or null when neither is stored. */
export function budaCredentials(read: (service: string, account: string) => string | null = readKeychainSecretIfPresent): BudaCredentials | null {
  const [key, secret] = [read(BUDA_KEYCHAIN_SERVICE, BUDA_KEY_ACCOUNT), read(BUDA_KEYCHAIN_SERVICE, BUDA_SECRET_ACCOUNT)];
  if (key === null && secret === null) return null;
  if (key === null || secret === null) {
    throw new ClassifiedStepError({ class: "needs_owner", kind: "not_set_up" }, `Buda's API ${key === null ? "key" : "secret"} is not in the Keychain, and its ${key === null ? "secret" : "key"} is: run npm run setup, step «Buda»`);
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
  };
}

function checkLine(c: CurrencyCheck): string {
  const name = c.currency.toUpperCase();
  if (c.moving) return `  ${name}: its balance was moving, so it is not compared`;
  const [only, ...others] = c.closes;
  const ways = (w: CurrencyCheck["closes"][number]) => Object.entries(w).map(([q, r]) => `${q} fee ${r === "on_top" ? "on top of the amount" : "inside the amount"}`).join(", ");
  if (only === undefined) return `  ${name}: the history and the balance differ by ${c.difference} (every open fee read inside its amount), under every reading`;
  if (others.length > 0) return `  ${name}: the balance fits more than one reading of its fees`;
  return `  ${name}: the history makes the balance${ways(only) === "" ? "" : `, with ${ways(only)}`}`;
}

function report(h: BudaApiHistory, out: (line: string) => void): void {
  const events = h.payload?.events ?? [];
  const byType = new Map<string, number>();
  for (const e of events) byType.set(e.type, (byType.get(e.type) ?? 0) + 1);
  out(`Buda's API: ${events.length} settled event(s)${events.length === 0 ? "" : ` (${[...byType].map(([type, n]) => `${n} ${type}`).join(", ")})`}; ${h.rejected} rejected or cancelled and left out.`);
  for (const [items, what] of [
    [h.pending, "not settled yet, taken by a later run"],
    [h.retained, "retained by Buda, left out"],
  ] as const) {
    if (items.length > 0) out(`${items.length} ${what}: ${items.join(", ")}`);
  }
  out("Each currency, its history against its balance:");
  for (const c of h.fees.checks) out(checkLine(c));
}

export async function importBudaApi(o: {
  apply: boolean;
  credentials?: () => BudaCredentials | null;
  deps?: BudaDeps;
  send?: Send;
  files?: () => ExchangeAccountHistoryPayload | null;
  print?: (line: string) => void;
}): Promise<BudaImport> {
  let credentials: BudaCredentials | null = null;
  const clean = (text: string) => (credentials === null ? text : redactBuda(text, credentials));
  const out = (line: string) => (o.print ?? ((l: string) => console.log(l)))(clean(line));
  try {
    credentials = (o.credentials ?? budaCredentials)();
    if (credentials === null) {
      out("No Buda API key is stored (npm run setup, step «Buda»).");
      return { exitCode: 0, result: { nothing_to_do: "no Buda API key stored" }, notices: null };
    }
    const files = (o.files ?? (() => readBudaFiles()?.payload ?? null))();
    const history = budaApiHistory(await readBudaAccount(budaReader(credentials, o.deps)));
    report(history, out);
    const sent: BudaImport =
      history.payload === null
        ? { exitCode: 0, result: { nothing_to_do: "Buda states nothing settled" }, notices: null }
        : await sendBudaHistory(history.payload, { apply: o.apply, send: o.send ?? sendApiHistory(new Date()), print: out, noticesOf: (gaps) => gapNotices(gapsNotInFiles(gaps, files), BUDA_API_GAP_SUBJECT) });
    const logged = [...(sent.result.logged ?? []), ...(history.retained.length > 0 ? [`${history.retained.length} Buda move(s) retained by the exchange, left out`] : [])];
    const result = { ...sent.result, ...(logged.length > 0 ? { logged } : {}) };
    const problems: string[] = [];
    if (history.unread.length > 0) problems.push(
      `${history.unread.length} Buda event(s) not sent: no balance proves whether their fee is inside the amount or on top of it ` +
      `(${history.unread.slice(0, 5).join(", ")}${history.unread.length > 5 ? "…" : ""}). ingest/src/buda/feeReadings.ts says what settles it.`
    );
    const open = history.fees.checks.filter((c) => !c.moving && c.closes.length === 0).map((c) => c.currency.toUpperCase());
    if (open.length > 0) problems.push(`What Buda's API states does not make the balance of ${open.join(", ")}: something is missing or read wrong. npm run fetch:buda -w nw-tracker-ingest prints by how much.`);
    if (problems.length === 0) return { ...sent, result };
    for (const p of problems) out(`FAILED — ${p}`);
    return { ...sent, exitCode: 1, result: { ...result, problems: [...(sent.result.problems ?? []), ...problems] } };
  } catch (err) {
    const problem = clean(err instanceof Error ? err.message : String(err));
    out(`FAILED — ${problem}`);
    return { exitCode: 1, result: { problems: [problem], failure_class: stepFailureClassOf(err) ?? "unclassified" }, notices: null };
  }
}
