import fs from "node:fs";
import path from "node:path";
import type { Page } from "playwright-core";
import { logStep } from "../log.js";
import { ensureDir, resolveCaptureDir } from "../paths.js";
import { openRoute } from "./navigate.js";
import { assertApiOk, pick, pickString } from "./payload.js";
import { ROUTE } from "./routes.js";

/**
 * The site's term deposits (`term-deposits`). The view lists what is open and what waits to be
 * collected, and nothing else: a deposit paid out is on no page, its certificates tab included, so
 * past deposits come only from the bank's mails (`term_deposit.receipt`).
 *
 * Capture only, as `checkingUsd.ts` began: no answer with a deposit in it has been seen (every
 * session so far had none), and the units and dates of its fields cannot be told from an empty one.
 * An answer that lists one is kept verbatim under `santander-captures/<stamp>-dap/` for the reader
 * to be written from. It goes to a host the recorder does not record, so the step reads it itself.
 */
const DEPOSITS_CALL = "/Inversiones/DAP/MatrizConsolidadoDAP";
const ANSWER_WAIT_MS = 30_000;
const LISTS = { open: "MisDepositos", "to collect": "DepositosPendientes", "to authorize": "DepositosPorAutorizar" } as const;

/** Deposits per list; the bank states an empty list as one row of nulls. Throws on an answer of another shape. */
export function countTermDeposits(body: unknown): Record<keyof typeof LISTS, number> {
  assertApiOk(body, "MatrizConsolidadoDAP");
  const data = pick(body, "DATA");
  const code = pickString(pick(data, "INFO"), "Codigo");
  if (code !== "00") throw new Error(`MatrizConsolidadoDAP: the bank answered ${code ?? "no code"}`);
  const output = pick(data, "OUTPUT");
  const count = (list: string): number => {
    const rows = pick(output, list);
    if (rows === null) return 0;
    if (!Array.isArray(rows)) throw new Error(`MatrizConsolidadoDAP: no ${list} list`);
    return rows.filter((r) => r !== null && Object.values(r as Record<string, unknown>).some((v) => v !== null)).length;
  };
  return { open: count(LISTS.open), "to collect": count(LISTS["to collect"]), "to authorize": count(LISTS["to authorize"]) };
}

export async function fetchTermDeposits(page: Page, stamp: string): Promise<string> {
  logStep("depósitos a plazo");
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.url().includes(DEPOSITS_CALL) && r.request().method() === "POST", { timeout: ANSWER_WAIT_MS }),
    openRoute(page, ROUTE.termDeposits),
  ]);
  if (!response.ok()) throw new Error(`MatrizConsolidadoDAP: HTTP ${response.status()}`);
  const text = await response.text();
  // json-ok: the bank's answer; its shape is checked by `countTermDeposits`
  const counts = Object.entries(countTermDeposits(JSON.parse(text))).filter(([, n]) => n > 0);
  if (counts.length === 0) return "no open term deposit at the bank";
  const dir = ensureDir(path.join(resolveCaptureDir("santander"), `${stamp}-dap`));
  fs.writeFileSync(path.join(dir, "response.json"), text);
  return `${counts.map(([list, n]) => `${n} ${list}`).join(", ")} → ${path.basename(dir)}/ (no reader yet)`;
}
