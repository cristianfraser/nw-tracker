/**
 * The whole command (`fetch:afp-uno`), in a process of its own over a made-up site and server: what it keeps, what it
 * sends and what it deletes. The browser and the sign-in are replaced as modules; `security` and `pdftotext` are
 * stand-ins on the PATH, so no Keychain is read.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { resolveRepoRoot } from "../paths.js";
import { ACCOUNT_READING, BALANCE_ANSWER, certificateFile, certificateRead, MOVEMENTS_ANSWER, type CertificateScope } from "./account.js";

const ingestDir = path.join(resolveRepoRoot(), "ingest");
const FUND = "G1";
const ISSUER = "AFP UNO, certifica que el afiliado PERSONA DE PRUEBA";
const MOVEMENTS = { codigo: "0", movimientoPortalList: [] };
const BALANCE = { respuestaTraerDetalleSaldos: { cuentaDetalleSaldo: [{ cuenta: "CCO", fondo: [{ saldo: 3000, saldoCuota: 30, tipo: FUND, valorCuota: 100 }] }] } };

let root: string;
let server: http.Server;
let sent: { kind: string; dry: boolean; at: string; filesThen: string[] }[];
/** What the server answers to the certificates. */
let answer: "applied" | "refused" | "error";
beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "nw-afp-fetch-"));
  fs.mkdirSync(path.join(root, "bin"));
  const command = (name: string, body: string) => fs.writeFileSync(path.join(root, "bin", name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  command("security", `echo 'password: "synthetic-clave"' >&2; echo 'password: "synthetic-clave"'`);
  command("pdftotext", "tail -n +2");
  fs.writeFileSync(path.join(root, "afp-uno-fetch.json"), JSON.stringify({ rut: "11111111-1" }));
  sent = [];
  answer = "applied";
  server = http.createServer((req, res) => {
    let text = "";
    req.on("data", (c: Buffer) => (text += c.toString("utf8")));
    req.on("end", () => {
      const kind = (req.url ?? "").split("/").at(-1)!;
      // json-ok: an envelope of the command's own client
      const e = JSON.parse(text) as { dry_run?: boolean; schema_version: number; payload: { read_at: string } };
      sent.push({ kind, dry: e.dry_run === true, at: e.payload.read_at, filesThen: certificates() });
      const balance = kind === "pension_account.balance";
      if (!balance && answer === "error") return void res.writeHead(500).end("down");
      const details = balance
        ? { funds: [{ fund: FUND, account_id: 1, stated_cuotas: 30, ledger_cuotas: 0, certificates_needed: true, history: "recent", value_check: null }], certificates_needed: true, problems: [] }
        : { applied: answer === "applied", funds: [], inserted: 0, pending: 0, problems: answer === "applied" ? [] : ["the cuotas do not add up"] };
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ status: "applied", kind, schema_version: e.schema_version, retry: false, dry_run: e.dry_run === true, details }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});
afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(root, { recursive: true, force: true });
});

const names = (dir: string) => (fs.existsSync(path.join(root, dir)) ? fs.readdirSync(path.join(root, dir)).sort() : []);
const certificates = () => names("afp-uno-certs");
const accounts = () => names("afp-uno-readings");
const pairsOf = (scope: CertificateScope) => [...new Set(certificates().flatMap((n) => (certificateRead(n)?.scope === scope ? [certificateRead(n)!.at.toISOString()] : [])))];

/** `from`–`to` in months before this one, with a row for each month but this. */
/** `issued`: days ago. `joined`: the month the member joined the system, in months before this one. */
type Certificate = { from: number; rows?: number; issued?: number; joined?: number };
const MONTHS = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
function texts({ from, rows = from, issued = 0, joined }: Certificate): { cotizaciones: string; movimientos: string } {
  const month = (back: number, sep: string) => {
    const d = new Date();
    const m = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - back, 1));
    return `${String(m.getUTCMonth() + 1).padStart(2, "0")}${sep}${m.getUTCFullYear()}`;
  };
  const day = new Date(Date.now() - issued * 86_400_000);
  const issuedOn = `${day.getUTCDate()} de ${MONTHS[day.getUTCMonth()]} de ${day.getUTCFullYear()}`;
  const joining = joined === undefined ? "" : `Fecha Afiliación al Sistema : 01/${month(joined, "/")}\n`;
  const back = Array.from({ length: rows }, (_, i) => month(rows - i, "-"));
  return {
    cotizaciones: `CERTIFICADO COTIZACIONES\nFolio de Certificación Nº: 1A2B3C\n${issuedOn}\n${ISSUER} R.U.T.: 11.111.111-1\ncomprendido entre ${month(from, "/")} y ${month(0, "/")}.\n${back.map((m) => `   ${m}    COTIZACION NORMAL     12/05/2030      1.000     10,00     100,00   22.222.222-2    ${FUND}`).join("\n")}\n`,
    movimientos: `CERTIFICADO DE MOVIMIENTOS CUENTA\nFolio de Certificación Nº: 9F8E7D\nSantiago, ${issuedOn}\n${ISSUER} RUT: 11.111.111-1. Registra en su cuenta\n${joining}Período Informado : Desde ${month(from, "/")}\n : Hasta ${month(0, "/")}\n${back.map((m) => ` ${m}   Abono   110101 Cotizacion Normal   1.000   10,00   100,00   22.222.222-2   ${FUND}`).join("\n")}\n`,
  };
}

/** The browser and the sign-in of the command, and a check that they are the ones it loads. */
function standIns(): string {
  const file = (name: string, text: string) => {
    fs.writeFileSync(path.join(root, name), text);
    return JSON.stringify(`file://${path.join(root, name)}`);
  };
  const browser = file(
    "browser.mjs",
    `import fs from "node:fs";
export const standIn = true;
const site = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(root, "site.json"))}, "utf8"));
const quiet = (own) => new Proxy(own, { get: (t, k) => (k in t ? t[k] : k === "then" ? undefined : () => undefined) });
const listeners = [];
const response = (url, body) => quiet({ url: () => url, status: () => 200, json: async () => body, request: () => quiet({ postDataJSON: () => ({ tipoProducto: "CCO" }), postData: () => null, resourceType: () => "xhr", allHeaders: async () => ({ authorization: "Bearer synthetic-session-token" }) }) });
export const page = quiet({
  url: () => "https://site.test/", frames: () => [], isClosed: () => false, goto: async () => null, evaluate: async () => "", screenshot: async () => null,
  on: (event, f) => { if (event === "response") listeners.push(f); },
  waitForTimeout: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 20))),
  waitForResponse: async () => {
    for (const f of listeners) { f(response("https://portal.uno.cl/api/afiliado-movimientos/movimientos-portal", site.movements)); f(response("https://portal.uno.cl/api/productos-voluntarios/consulta", site.balance)); }
    return response("https://portal.uno.cl/api/autenticar", { codigo: "0" });
  },
});
export const firstPage = async () => page;
export const launchBrowser = async () => quiet({
  pages: () => [page], on: () => undefined, close: async () => undefined,
  request: { post: async (url) => { const text = site[url.includes("movimientos") ? "movimientos" : "cotizaciones"]; return { ok: () => text !== null, status: () => 500, json: async () => ({ codigo: "0", data: { bytes: Buffer.from("%PDF-\\n" + text).toString("base64") } }) }; } },
});`
  );
  const login = file("login.mjs", `export const tryLogin = async (page, _rut, _clave, onSubmit) => { onSubmit(page); return true; };`);
  return file(
    "standIns.mjs",
    `import { registerHooks } from "node:module";
registerHooks({ resolve: (specifier, context, next) => {
  if (context.parentURL?.endsWith("/afpUno/fetchMain.ts") || context.parentURL?.endsWith("/standIns.mjs")) {
    if (specifier === "../browser.js") return { url: ${browser}, format: "module", shortCircuit: true };
    if (specifier === "./login.js") return { url: ${login}, format: "module", shortCircuit: true };
  }
  return next(specifier, context);
} });
if (!(await import("../browser.js")).standIn) throw new Error("the browser is not the stand-in");`
  );
}

async function run(certificate: Certificate | { cotizaciones: string | null; movimientos: string | null } | null, ...args: string[]): Promise<{ code: number | null; out: string }> {
  const site = certificate === null ? { cotizaciones: null, movimientos: null } : "from" in certificate ? texts(certificate) : certificate;
  fs.writeFileSync(path.join(root, "site.json"), JSON.stringify({ movements: MOVEMENTS, balance: BALANCE, ...site }));
  // json-ok: the address the line above wrote
  const hooks = JSON.parse(standIns()) as string;
  const child = spawn(path.join(resolveRepoRoot(), "node_modules", ".bin", "tsx"), ["--import", hooks, "src/afpUno/fetchMain.ts", "--min-interval=0", ...args], {
    cwd: ingestDir,
    env: { PATH: `${path.join(root, "bin")}:${process.env.PATH ?? ""}`, CFRASER_CSV_DIR: root, NW_TRACKER_ROOT_DOTENV: "0", SERVER_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` },
  });
  let out = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (c: Buffer) => (out += c.toString("utf8")));
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  return { code, out };
}

/** A read of `daysAgo`, as an earlier run left it. */
function earlier(scope: CertificateScope, daysAgo: number, certificate: Certificate): string {
  const at = new Date(Date.now() - daysAgo * 86_400_000);
  const dir = (name: string) => fs.mkdirSync(path.join(root, name), { recursive: true });
  dir("afp-uno-certs");
  dir("afp-uno-readings");
  const text = texts(certificate);
  for (const name of ["cotizaciones", "movimientos"] as const) fs.writeFileSync(path.join(root, "afp-uno-certs", certificateFile(scope, at, name)), `%PDF-\n${text[name]}`);
  const { source, kind } = ACCOUNT_READING;
  const answers = [[MOVEMENTS_ANSWER, MOVEMENTS], [BALANCE_ANSWER, BALANCE]].map(([request, body]) => ({ request, variables: {}, body }));
  fs.writeFileSync(path.join(root, "afp-uno-readings", `${kind}-${at.toISOString().replace(/[:.]/g, "-")}.jsonl`), `${[{ source, kind, fetched_at: at.toISOString() }, ...answers].map((l) => JSON.stringify(l)).join("\n")}\n`);
  return at.toISOString();
}

it("keeps a read before the server sees it, and deletes the one it repeats only after the server took it", async () => {
  const whole = earlier("whole", 40, { from: 200 });
  earlier("read", 30, { from: 200 });
  const older = earlier("read", 1, { from: 12 });

  answer = "error";
  expect((await run({ from: 12 }, "--apply")).code).toBe(1);
  expect(pairsOf("read")).toHaveLength(3);
  answer = "refused";
  expect((await run({ from: 12 }, "--apply")).code).toBe(1);
  expect(pairsOf("read")).toContain(older);
  answer = "applied";
  const last = await run({ from: 12 }, "--apply");
  expect(last.code, last.out).toBe(0);

  expect(sent.map((s) => s.kind.split(".")[1])).toEqual(["balance", "certificates", "balance", "certificates", "balance", "certificates"]);
  const [first, , third] = sent.filter((s) => s.kind.endsWith("certificates"));
  for (const s of [first!, third!]) {
    const own = [certificateFile("read", new Date(s.at), "cotizaciones"), certificateFile("read", new Date(s.at), "movimientos")];
    expect(s.filesThen).toEqual(expect.arrayContaining([...own, certificateFile("read", new Date(older), "cotizaciones")]));
  }
  // The full read of a night goes: the whole history states it. What was read by hand never does.
  expect(pairsOf("read")).toEqual([third!.at]);
  expect(pairsOf("whole")).toEqual([whole]);
  // Two reads of a day are two, and every account stays.
  expect(accounts()).toHaveLength(6);
  const kept = [...accounts().map((n) => path.join("afp-uno-readings", n)), ...certificates().map((n) => path.join("afp-uno-certs", n))].map((n) => fs.readFileSync(path.join(root, n), "utf8")).join("");
  expect(kept + last.out).not.toMatch(/synthetic-(?:clave|session)/);
}, 60_000);

it("deletes nothing after a report, one that does not parse, or one the site did not serve whole", async () => {
  const older = earlier("read", 1, { from: 12 });
  expect((await run({ from: 12 })).code).toBe(0);
  expect(sent.at(-1)).toMatchObject({ kind: "pension_account.certificates", dry: true });
  expect(pairsOf("read")).toHaveLength(2);
  expect((await run({ cotizaciones: "another layout", movimientos: "another layout" }, "--apply")).code).toBe(1);
  expect((await run({ ...texts({ from: 12 }), movimientos: null }, "--apply")).code).toBe(1);
  expect(certificates()).toHaveLength(7);
  expect(pairsOf("read")).toContain(older);
  // What was read meanwhile and says nothing more goes with the next read the server takes; the unreadable pair stays.
  expect((await run({ from: 12 }, "--apply")).code).toBe(0);
  expect(certificates()).toHaveLength(4);
}, 60_000);

it("--stored sends nothing after a whole history the server did not judge: a year's certificates would open the ledger without it", async () => {
  earlier("whole", 40, { from: 200 });
  earlier("read", 1, { from: 12 });
  answer = "error";
  expect((await run(null, "--stored", "--apply")).code).toBe(1);
  expect(sent.map((s) => s.kind)).toEqual(["pension_account.balance", "pension_account.certificates"]);
  expect(certificates()).toHaveLength(4);
}, 60_000);

/** An account of a day, as a read that needed no certificates left it. */
function accountOnly(daysAgo: number): void {
  const at = earlier("read", daysAgo, { from: 12 });
  for (const name of ["cotizaciones", "movimientos"] as const) fs.rmSync(path.join(root, "afp-uno-certs", certificateFile("read", new Date(at), name)));
}

/** A pair with no reading of its day, under names that say nothing. */
function handed(certificate: Certificate): string[] {
  fs.mkdirSync(path.join(root, "afp-uno-certs"), { recursive: true });
  const text = texts(certificate);
  return (["cotizaciones", "movimientos"] as const).map((name, i) => {
    const file = `Certificado (${certificate.issued}-${i}).pdf`;
    fs.writeFileSync(path.join(root, "afp-uno-certs", file), `%PDF-\n${text[name]}`);
    return file;
  });
}

it("--stored sends a whole life of any name first, then what is newer, with an account or without", async () => {
  earlier("read", 60, { from: 12 });
  handed({ from: 100, rows: 90, joined: 95, issued: 40 });
  handed({ from: 12, issued: 20 });
  const last = earlier("read", 2, { from: 12 });
  const { code, out } = await run(null, "--stored", "--apply");
  expect(code, out).toBe(0);
  const day = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10);
  expect(sent.map((s) => [s.kind.split(".")[1], s.at.slice(0, 10)])).toEqual([["certificates", day(40)], ["certificates", day(20)], ["balance", last.slice(0, 10)], ["certificates", last.slice(0, 10)]]);
  expect(certificates()).toHaveLength(8);
}, 60_000);

it("--stored fails when the account after certificates alone is not what the ledger reaches", async () => {
  accountOnly(2);
  const before = await run(null, "--stored", "--apply");
  expect(before.code, before.out).toBe(0);
  handed({ from: 100, rows: 90, joined: 95, issued: 40 });
  const { code, out } = await run(null, "--stored", "--apply");
  expect(sent.slice(-2).map((s) => s.kind.split(".")[1])).toEqual(["certificates", "balance"]);
  expect([code, out]).toEqual([1, expect.stringMatching(/PROBLEM: the ledger lacks movements/)]);
}, 60_000);

it("a read older than a whole life of any name counts for no other, for nothing sends it", async () => {
  // The two repeat each other; only the newer one, which goes after the whole life, is sent.
  const [unsent, repeated] = [earlier("read", 60, { from: 12, rows: 8 }), earlier("read", 10, { from: 12, rows: 8 })];
  handed({ from: 100, rows: 90, joined: 95, issued: 40 });
  expect((await run({ from: 3 }, "--apply")).code).toBe(0);
  expect(pairsOf("read")).toContain(repeated);
  expect(pairsOf("read")).not.toContain(unsent);
  expect(certificates()).toEqual(expect.arrayContaining(["Certificado (40-0).pdf", "Certificado (40-1).pdf"]));
}, 60_000);
