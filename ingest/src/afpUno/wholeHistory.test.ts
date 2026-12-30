import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { IngestClient } from "nw-tracker-contracts";
import { RawReading, storedReadings } from "../rawReadings.js";
import { ALL_ATOMS } from "../runner/atoms.js";
import { runStepEnv } from "../runner/runRequest.js";
import { ACCOUNT_READING, BALANCE_ANSWER, homeOf, keptCertificates, keptReads, MOVEMENTS_ANSWER, pairsWithoutAccount, storedSends, type Home } from "./account.js";
import { issuedAt } from "../pensionCertificates/certificatePairs.js";
import { keptWholeHistory, sendWholeHistory, storeWholeHistory, unservedPeriods, wholeHistoryRefusal, type AskCertificate } from "./wholeHistory.js";

// An invented member of a fund with an invented code, in two funds over the years.
let root: string;
let certs: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "nw-afp-whole-"));
  certs = path.join(root, "afp-uno-certs");
  fs.mkdirSync(certs);
  vi.stubEnv("CFRASER_CSV_DIR", root);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

const AT = new Date("2030-05-13T02:30:00.000Z"); // the evening of the 12th in Chile
const PERIODS = [["2011-03", "A"], ["2011-04", "A"], ["2030-04", "G1"]] as const;
const mmyyyy = (p: string) => `${p.slice(5)}-${p.slice(0, 4)}`;

const contributionsText = (periods: readonly (readonly [string, string])[] = PERIODS) => `CERTIFICADO COTIZACIONES
Folio de Certificación Nº: 1A2B3C
12 de mayo de 2030
AFP UNO, certifica que a la fecha, el Sr. : PERSONA DE PRUEBA R.U.T.: 11.111.111-1
comprendido entre 05/1981 y 05/2030.
${periods.map(([p, fund]) => `   ${mmyyyy(p)}    COTIZACION NORMAL     12/05/2030      1.000     10,00     100,00   22.222.222-2    ${fund}`).join("\n")}
`;
const movementsText = (periods: readonly (readonly [string, string])[] = PERIODS) => `CERTIFICADO DE MOVIMIENTOS CUENTA
Folio de Certificación Nº: 9F8E7D
Santiago, 12 de Mayo de 2030
AFP UNO, certifica que el afiliado PERSONA DE PRUEBA, RUT: 11.111.111-1. Registra en su CUENTA OBLIGATORIA
Período Informado : Desde 05/1981
 : Hasta 05/2030
${periods.map(([p, fund]) => ` ${mmyyyy(p)}   Abono   110101 Cotizacion Normal   1.000   10,00   100,00   22.222.222-2   ${fund}`).join("\n")}
`;

function readAccount(at = AT): Home {
  const reading = RawReading.live(ACCOUNT_READING, at);
  reading.store(MOVEMENTS_ANSWER, {}, {
    codigo: "0",
    movimientoPortalList: [{ periodoCotizacion: "203004", codigoMovimiento: "110101", descripcionMovimiento: "Cotizacion", fechaAcreditacion: "20300512", valorMilesMovimiento: "1.000", valorCuotasMovimiento: "10,00" }],
  });
  reading.store(BALANCE_ANSWER, {}, { respuestaTraerDetalleSaldos: { cuentaDetalleSaldo: [{ cuenta: "CCO", fondo: [{ saldo: 3000, saldoCuota: 30, tipo: "G1", valorCuota: 100 }] }] } });
  return homeOf(reading)!;
}

/** The site: the texts stand for its PDFs. */
const site = (texts: { cotizaciones?: string; movimientos?: string } = {}) =>
  vi.fn<AskCertificate>(async (endpoint) => {
    const text = endpoint === "cotizaciones" ? (texts.cotizaciones ?? contributionsText()) : (texts.movimientos ?? movementsText());
    if (text === "") throw new Error("HTTP 500");
    return Buffer.from(text);
  });
const textOf = (pdf: Buffer) => pdf.toString("utf8");

/** The server, holding a ledger of the fund (`history`), which would have a nightly send the last year alone. */
function server(history: "full" | "recent" = "recent", problems: string[] = []) {
  const sent: { kind: string; dryRun: boolean; ref: string; payload: Record<string, unknown> }[] = [];
  const send = async (kind: { kind: string }, payload: unknown, source: { ref: string }, options?: { dryRun?: boolean }) => {
    sent.push({ kind: kind.kind, dryRun: options?.dryRun ?? false, ref: source.ref, payload: payload as Record<string, unknown> });
    const details = kind.kind.endsWith("balance")
      ? { funds: [{ fund: "G1", account_id: 1, stated_cuotas: 30, ledger_cuotas: 0, certificates_needed: true, history, value_check: null }], certificates_needed: true, problems: [] }
      : { applied: problems.length === 0, funds: [], inserted: 0, pending: 0, problems };
    return { status: "applied", details };
  };
  return { sent, client: { send } as unknown as Pick<IngestClient, "send"> };
}

it("keeps both certificates beside the account of their read, asking for every período, and is there for the next run", async () => {
  const home = readAccount();
  expect(keptWholeHistory(certs)).toBeNull();
  const ask = site();
  await storeWholeHistory(certs, AT, home, ask);
  expect(ask.mock.calls).toEqual([
    ["cotizaciones", { numPeriodos: "T" }],
    ["movimientos-pdf", { TipoFondo: "G1", strPerDesde: "198105", strPerHasta: "203005" }],
  ]);
  const stamp = "2030-05-13T02-30-00-000Z";
  expect(fs.readdirSync(certs).sort()).toEqual([`whole-${stamp}-cotizaciones.pdf`, `whole-${stamp}-movimientos.pdf`]);
  expect(fs.existsSync(path.join(root, "afp-uno-readings", `account-${stamp}.jsonl`))).toBe(true);
  expect(keptWholeHistory(certs)).toMatchObject({ at: AT, home, certificates: { whole: true } });
  // A second pair of the same instant takes the next name: nothing is replaced, and each keeps its two halves.
  await storeWholeHistory(certs, AT, home, ask);
  const second = [`whole-${stamp}_002-cotizaciones.pdf`, `whole-${stamp}_002-movimientos.pdf`];
  expect(fs.readdirSync(certs).sort()).toEqual([`whole-${stamp}-cotizaciones.pdf`, `whole-${stamp}-movimientos.pdf`, ...second]);
  expect(keptReads(certs, "whole").pairs.map((p) => [p.at, path.basename(p.contributions), path.basename(p.movements)])).toEqual([
    [AT, `whole-${stamp}-cotizaciones.pdf`, `whole-${stamp}-movimientos.pdf`],
    [AT, ...second],
  ]);
});

it("sends every período uncut whatever the ledger holds, as a dry run unless applied, and keeps the files either way", async () => {
  await storeWholeHistory(certs, AT, readAccount(), site());
  const kept = keptWholeHistory(certs)!;
  const files = fs.readdirSync(certs);
  const [dry, applied, disagrees] = [server(), server("full"), server("recent", ["a row differs"])];
  expect(await sendWholeHistory(kept, { apply: false, client: dry.client, textOf })).toBe(0);
  expect(await sendWholeHistory(kept, { apply: true, client: applied.client, textOf })).toBe(0);
  expect(await sendWholeHistory(kept, { apply: true, client: disagrees.client, textOf })).toBe(1);
  expect(dry.sent.map((s) => [s.kind, s.dryRun])).toEqual([["pension_account.balance", true], ["pension_account.certificates", true]]);
  // The balance is never recorded: the server would answer the next send with its first figures.
  expect(applied.sent.map((s) => s.dryRun)).toEqual([true, false]);
  const movements = dry.sent[1]!.payload.movements as { fund: string; from_period: string; rows: { period: string }[] }[];
  expect(movements.map((m) => [m.fund, m.from_period, m.rows.map((r) => r.period)])).toEqual([["A", "1981-05", ["2011-03", "2011-04"]], ["G1", "1981-05", ["2030-04"]]]);
  // One ref, one payload: a second send of it is a duplicate at the server.
  expect(applied.sent.map((s) => [s.ref, s.payload])).toEqual(dry.sent.map((s) => [s.ref, s.payload]));
  expect(fs.readdirSync(certs)).toEqual(files);
});

it("names each certificate the site refuses, keeps the other, and does not take half for a whole history", async () => {
  const home = readAccount();
  await expect(storeWholeHistory(certs, AT, home, site({ movimientos: "" }))).rejects.toThrow("did not serve movimientos, 1981-05 to 2030-05: HTTP 500");
  await expect(storeWholeHistory(certs, new Date("2030-05-14T02:30:00.000Z"), home, site({ cotizaciones: "", movimientos: "" }))).rejects.toThrow(/cotizaciones, every período: HTTP 500; movimientos/);
  expect(keptReads(certs, "whole")).toEqual({ pairs: [], halves: ["whole-2030-05-13T02-30-00-000Z-cotizaciones.pdf"] });
  expect(keptWholeHistory(certs)).toBeNull();
});

it("lists every período the site names and does not serve, and ends as failed", async () => {
  const home = readAccount();
  expect(unservedPeriods(home, contributionsText(), movementsText())).toEqual([]);
  expect(unservedPeriods(home, contributionsText(PERIODS.slice(1)), movementsText([PERIODS[0]]))).toEqual([
    "2011-04: on the contributions certificate, not on the movements certificate",
    "2030-04: on the contributions certificate, not on the movements certificate",
    "2030-04: on the home page, not on the movements certificate",
    "2011-03: on the movements certificate, not on the contributions certificate",
  ]);
  await storeWholeHistory(certs, AT, home, site({ movimientos: movementsText(PERIODS.slice(1)) }));
  const { client, sent } = server();
  expect(await sendWholeHistory(keptWholeHistory(certs)!, { apply: true, client, textOf })).toBe(1);
  expect(sent).toHaveLength(2);
});

it("a replay sends it first and from its own account, then what was read after it, with an account or without", async () => {
  const pair = (day: string) => {
    for (const name of ["cotizaciones", "movimientos"]) fs.writeFileSync(path.join(certs, `${day}-${name}.pdf`), "");
  };
  // A year's certificates before it, with and without an account, and others after it, one on its very day.
  pair("2030-01-10");
  pair("2030-04-10");
  readAccount(new Date("2030-04-10T20:00:00.000Z"));
  await storeWholeHistory(certs, AT, readAccount(), site());
  const plan = () => {
    const readings = [...storedReadings(ACCOUNT_READING)];
    const kept = { ofDays: keptCertificates(certs), reads: [], whole: keptReads(certs, "whole").pairs };
    const alone = pairsWithoutAccount(readings, kept).map((p) => ({ ...p, at: issuedAt(path.basename(p.movements).slice(0, 10)), wholeLife: false }));
    return storedSends(readings, { ...kept, unread: alone });
  };
  expect(plan()).toMatchObject({ sends: [{ at: AT, certificates: { whole: true } }], unread: [] });
  const later = [new Date("2030-05-13T03:30:00.000Z"), new Date("2030-06-11T02:30:00.000Z"), new Date("2030-06-20T02:30:00.000Z")];
  for (const at of later) readAccount(at);
  pair("2030-05-12");
  pair("2030-06-10");
  pair("2030-06-15");
  const { sends, unread } = plan();
  expect(sends.map((s) => [s.at.toISOString(), s.certificates?.whole ?? null])).toEqual([[AT.toISOString(), true], [later[0]!.toISOString(), false], [later[1]!.toISOString(), false], ["2030-06-15T16:00:00.000Z", false], [later[2]!.toISOString(), null]]);
  expect(sends.map((s) => s.home === null)).toEqual([false, false, false, true, false]);
  expect(unread).toEqual([]);
});

it("is refused to a scheduled run, which never asks for it, and beside the options that say otherwise", () => {
  expect(wholeHistoryRefusal(["--whole-history", "--apply"], undefined)).toBeNull();
  expect(wholeHistoryRefusal(["--apply"], 7)).toBeNull();
  expect(wholeHistoryRefusal(["--apply", "--again"], undefined)).toMatch(/--whole-history/);
  expect(wholeHistoryRefusal(["--whole-history"], 7)).toMatch(/by hand/);
  expect(wholeHistoryRefusal(["--whole-history", "--stored"], undefined)).toMatch(/--stored/);
  expect(ALL_ATOMS.flatMap((a) => Object.values(a.forms).flatMap((f) => f.args))).not.toContain("--whole-history");
});

it("the command itself refuses it in the environment of a runner's step, before any setting or file", () => {
  const cfraser = path.join(root, "step");
  const env = runStepEnv({ job_id: 7 }, { PATH: process.env.PATH, HOME: root, TMPDIR: root, CFRASER_CSV_DIR: cfraser, NW_TRACKER_ROOT_DOTENV: "0" });
  const r = spawnSync(process.execPath, ["--import", "tsx", "src/afpUno/fetchMain.ts", "--whole-history", "--apply"], { cwd: path.join(import.meta.dirname, "..", ".."), env, encoding: "utf8" });
  expect(r.status).toBe(1);
  expect(`${r.stdout}${r.stderr}`).toMatch(/run by hand, never by a scheduled run/);
  expect(fs.existsSync(cfraser)).toBe(false);
}, 30_000);
