import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Page } from "playwright-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spanishMonthName } from "nw-tracker-contracts";
import type { ApiCall, Recorder } from "../capture.js";
import { setForceRefetch } from "../documentLedger.js";
import { stepFailureClassOf } from "../stepFailure.js";
import { readStepResult, STEP_RESULT_ENV } from "../stepResult.js";
import { APP_BASE, ENDPOINT, SELECTOR } from "./routes.js";
import { documentHeld, issuedCartola, monthIsSettled, slideOfAccount } from "./siteCartolaAnswers.js";
import { fetchGapCartolas, fetchUsdCartolas } from "./siteCartolas.js";

/** Synthetic accounts: the contract form the API uses, and the printed form of the page and the document list. */
const PESOS = { contract: "000099900011", printed: "0-000-99-90001-1", slide: "Cuenta Corriente\n\n0 000 99 90001 1\n\n$1.000" };
const USD = { contract: "005199900022", printed: "0-051-99-90002-2", slide: "Cuenta Corriente Dólar\n\n0 051 99 90002 2\n\nUSD 0,00" };

const call = (endpoint: string, requestBody: unknown, responseBody: unknown, status = 200): ApiCall => ({
  endpoint, url: `https://bank.example/${endpoint}`, status, requestBody, responseBody, receivedAt: "2026-11-05T12:00:00.000Z",
});
const ok = { METADATA: { STATUS: "0", DESCRIPCION: "OK" } };

const unreachable = { METADATA: { STATUS: "600", DESCRIPCION: "No es posible abrir la Url" } };

const historyCall = (contract: string, month: string, number: string | null, of = contract) =>
  call(
    ENDPOINT.cartolaHistory,
    { Cabecera: {}, INPUT: { CONTRATO: contract, MESCONSULTA: month.slice(5), ANOCONSULTA: month.slice(0, 4) } },
    { ...ok, DATA: { AS_TIB_ConsultaUltCartolaHistorica: number === null
      ? { INFO: { CODERR: "16", DESERR: "No existe el registro buscado." } }
      : { INFO: { CODERR: "00" }, OUTPUT: { PRINCIPAL: [{ NUMEROCARTOLA: `${number}   `, NUMEROCUENTA: of, FECHADESDE: `${month}-28` }] } } } }
  );
const documentsCall = (month: string, printed: readonly string[]) =>
  call(
    ENDPOINT.recentDocuments,
    { Entrada: { fechaDesde: `${month.replace("-", "")}01`, fechaHasta: `${month.replace("-", "")}30` } },
    { ...ok, DATA: { DocRecientes_Response: { INFO: { CODERR: "0" }, Result: printed.length === 0 ? null : { Registro: printed.map((numeroDoc) => ({ numeroDoc })) } } } }
  );

describe("the Cartolas view's answers", () => {
  it("reads the cartola of the account and month asked for, among other calls", () => {
    const calls = [historyCall(PESOS.contract, "2020-01", "36"), historyCall(USD.contract, "2020-01", null), historyCall(PESOS.contract, "2020-02", "37")];
    expect(issuedCartola(calls, PESOS.printed, "2020-01")).toBe("36");
    expect(issuedCartola(calls, USD.printed, "2020-01")).toBeNull();
    expect(issuedCartola(calls, PESOS.printed, "2020-03")).toBeUndefined();
  });

  it("refuses a cartola of another account and an answer that is no answer", () => {
    expect(() => issuedCartola([historyCall(PESOS.contract, "2020-01", "36", USD.contract)], PESOS.contract, "2020-01")).toThrow(/another account/);
    const failed = { ...historyCall(PESOS.contract, "2020-01", null), responseBody: { METADATA: { STATUS: "101", DESCRIPCION: "Error al validar" } } };
    expect(() => issuedCartola([failed], PESOS.contract, "2020-01")).toThrow(/STATUS 101/);
    expect(() => documentHeld([{ ...documentsCall("2020-01", []), status: 500 }], PESOS.contract, "2020-01")).toThrow(/HTTP 500/);
  });

  it("says whether the bank still holds the account's document", () => {
    const calls = [documentsCall("2020-01", [USD.printed]), documentsCall("2020-02", []), documentsCall("2020-03", [USD.printed, PESOS.printed])];
    expect(["2020-01", "2020-02", "2020-03", "2020-04"].map((m) => documentHeld(calls, PESOS.contract, m))).toEqual([false, false, true, undefined]);
  });

  it("finds the slide by the number it prints, never by a balance", () => {
    expect(slideOfAccount([PESOS.slide, USD.slide], USD.contract)).toBe(1);
    expect(slideOfAccount(["Cuenta Vista\n0 070 11 11111 1\n$99.900.011"], PESOS.contract)).toBe(-1);
  });

  it("takes «none» for final only two weeks after the month", () => {
    expect(monthIsSettled("2026-10", "2026-11-14")).toBe(false);
    expect(monthIsSettled("2026-10", "2026-11-15")).toBe(true);
  });
});

type Product = { contract: string; printed: string; slide: string };
/** What the fake bank has: per account, the cartola number of each month, and whether its PDF is held. */
type Bank = {
  products: Product[];
  cartolas: Record<string, Record<string, { number: string; held: boolean }>>;
  /** `<contract> <month>`: how that month fails — the gateway reaches nothing, an answer of another shape, a PDF refused, never arriving or
   * behind another file (`pdf-late`), a click nothing follows (`pdf-silent`), or a month cell that takes no click and leaves the calendar on its months; or the view never makes
   * the call: the history's (`no-history`), the documents' (`no-documents`), the PDF's after the file came (`no-pdf-call`). */
  fails?: Record<string, "unreachable" | "malformed" | "pdf-refused" | "pdf-lost" | "pdf-late" | "pdf-silent" | "month-stuck" | "no-history" | "no-documents" | "no-pdf-call">;
  /** An account whose slide the carousel cannot be turned to. */
  stuck?: string;
};

/** The Cartolas view as the steps drive it: its carousel, calendar and download button, answering like the bank. */
function fakeSite(bank: Bank) {
  const calls: ApiCall[] = [];
  const asked: string[] = [];
  let slide = 0;
  let route = "/private/home";
  let month = "2026-10";
  let year = "";
  let download: { suggestedFilename(): string; saveAs(to: string): Promise<void> } | null = null;
  const product = () => bank.products[slide]!;
  const show = () => {
    const p = product();
    const cartola = bank.cartolas[p.contract]?.[month];
    asked.push(`${p.contract} ${month}`);
    const fails = bank.fails?.[`${p.contract} ${month}`];
    const history = historyCall(p.contract, month, cartola?.number ?? null);
    if (fails === "unreachable") {
      calls.push({ ...history, responseBody: unreachable });
      return;
    }
    if (fails === "no-history") return;
    calls.push(fails === "malformed" ? { ...history, responseBody: ok } : history);
    if (cartola && fails !== "no-documents") {
      calls.push(documentsCall(month, bank.products.filter((q) => bank.cartolas[q.contract]?.[month]?.held).map((q) => q.printed)));
    }
  };
  const node = (over: Record<string, unknown>): Record<string, unknown> => {
    const self: Record<string, unknown> = { first: () => self, filter: () => self, waitFor: async () => undefined, count: async () => 1, getAttribute: async () => "", ...over };
    return self;
  };
  /** The calendar is open on a year's months, and no key closes it. */
  let onMonths = false;
  /** A download wait's own end; only a click nothing follows is let run to it. */
  const waitRunsOut = (ms: number) =>
    new Promise((_, reject) => {
      if (Object.values(bank.fails ?? {}).includes("pdf-silent")) setTimeout(() => reject(new Error("Timeout exceeded")), ms);
    });
  let resolveDownload: ((d: NonNullable<typeof download>) => void) | null = null;
  const page = {
    url: () => `${APP_BASE}#${route}`,
    isClosed: () => false,
    // Setting the route the page is on loads nothing, as in the browser.
    evaluate: async (_fn: unknown, to: string) => {
      if (to === route) return;
      route = to;
      show();
    },
    keyboard: { press: async () => undefined },
    waitForFunction: (_fn: unknown, _arg: unknown, { timeout }: { timeout: number }) => waitRunsOut(timeout),
    waitForEvent: (_event: string, { timeout }: { timeout: number }) => Promise.race([new Promise((resolve) => (resolveDownload = resolve)), waitRunsOut(timeout)]),
    locator: (selector: string) => {
      if (selector === SELECTOR.swiperSlide) return node({ allInnerTexts: async () => bank.products.map((p) => p.slide) });
      if (selector === SELECTOR.swiperActiveSlide) return node({ innerText: async () => product().slide });
      if (selector === SELECTOR.swiperBullet) return node({ nth: (i: number) => node({ click: async () => {
        if (bank.products[i]!.contract === bank.stuck) throw new Error("click: the bullet is covered");
        slide = i;
        show();
      } }) });
      const label = /aria-label="(.+)"/.exec(selector)?.[1];
      if (label === undefined) {
        return node({ click: async () => undefined, getAttribute: async () => (onMonths ? `enero de ${year}` : "2008") });
      }
      if (/^\d{4}$/.test(label)) {
        return node({ count: async () => (onMonths || Number(label) < 2008 ? 0 : 1), getAttribute: async () => (Number(label) < 2016 ? SELECTOR.calendarCellDisabled : ""), click: async () => { year = label; } });
      }
      return node({ click: async () => {
        const n = Array.from({ length: 12 }, (_, i) => i + 1).find((m) => `${spanishMonthName(m)} de ${year}` === label);
        const chosen = `${year}-${String(n).padStart(2, "0")}`;
        if (bank.fails?.[`${product().contract} ${chosen}`] === "month-stuck") {
          onMonths = true;
          throw new Error("click: the month is covered");
        }
        month = chosen;
        show();
      } });
    },
    getByRole: () => node({ click: async () => {
      const contract = product().contract;
      const at = month;
      const fails = bank.fails?.[`${contract} ${at}`];
      if (fails === "pdf-lost") throw new Error("click: the button is gone");
      if (fails === "pdf-silent") return;
      if (fails !== "no-pdf-call") calls.push(
        call(ENDPOINT.documentFile, { INPUT: { formato: "PDF", contrato: product().printed, fechaInicio: `${at.replace("-", "")}28` } }, fails === "pdf-refused" ? unreachable : ok)
      );
      // The page builds no file from a refusal; the click is failed here so the wait for one ends.
      if (fails === "pdf-refused") throw new Error("no file followed");
      resolveDownload?.({
        suggestedFilename: () => "cartola-1.pdf",
        saveAs: async (to) => fs.writeFileSync(to, fails === "pdf-late" ? "PK another step's file" : `%PDF-1.5 ${contract} ${at}`),
      });
    } }),
  };
  return { page: page as unknown as Page, recorder: { calls, callsFor: (endpoint: string) => calls.filter((c) => c.endpoint === endpoint) } as unknown as Recorder, asked };
}

describe("the steps", () => {
  let dir = "";
  const opts = () => ({ destDir: path.join(dir, "inbox"), today: "2026-11-20", remember: true });
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-site-cartolas-test-"));
    vi.stubEnv("CFRASER_CSV_DIR", dir);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const inbox = () => fs.readdirSync(path.join(dir, "inbox")).toSorted();

  it("downloads the gap months the bank holds, and asks for none twice", async () => {
    const bank: Bank = {
      products: [USD, PESOS],
      cartolas: { [PESOS.contract]: { "2020-01": { number: "36", held: true }, "2019-12": { number: "35", held: false } } },
    };
    const gaps = { accounts: [
      { number: PESOS.contract, currency: "clp" as const, months: ["2015-05", "2019-11", "2019-12", "2020-01"] },
      { number: "007011111111", currency: "clp" as const, months: ["2021-08"] },
    ] };
    const site = fakeSite(bank);
    const detail = await fetchGapCartolas(site.page, site.recorder, gaps, opts());
    expect(detail).toBe("·0011: 1 saved (2020-01), 3 the bank does not have; ·1111: not offered by the site (1 month(s) missing)");
    expect(inbox()).toEqual(["santander-site-cartola-900011-2020-01.pdf"]);
    expect(fs.readFileSync(path.join(dir, "inbox", inbox()[0]!), "utf8")).toContain(`${PESOS.contract} 2020-01`);

    const again = fakeSite(bank);
    expect(await fetchGapCartolas(again.page, again.recorder, { accounts: [gaps.accounts[0]!] }, opts())).toBe("the bank has none of the months still missing");
    expect(again.asked).toEqual([]);
  });

  it("asks a month again while the bank may still issue its cartola", async () => {
    const gaps = { accounts: [{ number: PESOS.contract, currency: "clp" as const, months: ["2026-10"] }] };
    const early = { ...opts(), today: "2026-11-03" };
    const first = fakeSite({ products: [PESOS], cartolas: {} });
    await fetchGapCartolas(first.page, first.recorder, gaps, early);
    const second = fakeSite({ products: [PESOS], cartolas: { [PESOS.contract]: { "2026-10": { number: "117", held: true } } } });
    expect(await fetchGapCartolas(second.page, second.recorder, gaps, early)).toContain("1 saved (2026-10)");
  });

  it("walks the dollar account back to its cartola Nº 1 and no further", async () => {
    const site = fakeSite({
      products: [PESOS, USD],
      cartolas: { [USD.contract]: { "2026-09": { number: "2", held: true }, "2026-08": { number: "1", held: true } } },
    });
    const usdRow = { NUMEROCONTRATO: USD.contract, AGRUPACIONCOMERCIAL: "CCC", CODIGOMONEDA: "USD", MONTODISPONIBLE: "000000000000000000" };
    site.recorder.calls.push(call(ENDPOINT.productSummary, {}, summaryWith(usdRow)));
    // The gap step before it leaves the page on the view, on another account.
    await fetchGapCartolas(site.page, site.recorder, { accounts: [{ number: PESOS.contract, currency: "clp", months: ["2020-01"] }] }, opts());
    expect(await fetchUsdCartolas(site.page, site.recorder, opts())).toBe("USD: 2 saved (2026-09, 2026-08), 1 the bank does not have");
    expect(site.asked.at(-1)).toBe(`${USD.contract} 2026-08`);
    expect(await fetchUsdCartolas(site.page, site.recorder, opts())).toBe("no new closed month");
  });
});

describe("a month or account that fails", () => {
  let dir = "";
  /** The current month (the last closed one) is 2020-01. */
  const opts = () => ({ destDir: path.join(dir, "inbox"), today: "2020-02-20", remember: true });
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-site-cartolas-test-"));
    vi.stubEnv("CFRASER_CSV_DIR", dir);
    vi.stubEnv(STEP_RESULT_ENV, path.join(dir, "result.json"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const held = (number: string) => ({ number, held: true });
  const cartolas = (): Bank["cartolas"] => ({
    [PESOS.contract]: { "2020-01": held("36"), "2019-12": held("35"), "2019-11": held("34") },
    [USD.contract]: { "2020-01": held("7") },
  });
  const gaps = (usd = true) => ({
    accounts: [
      { number: PESOS.contract, currency: "clp" as const, months: ["2019-11", "2019-12", "2020-01"] },
      ...(usd ? [{ number: USD.contract, currency: "clp" as const, months: ["2020-01"] }] : []),
    ],
  });
  const run = async (site: ReturnType<typeof fakeSite>, wanted = gaps()) =>
    fetchGapCartolas(site.page, site.recorder, wanted, opts()).then(
      (detail) => ({ detail, failureClass: null }),
      (err: unknown) => ({ detail: (err as Error).message, failureClass: stepFailureClassOf(err) })
    );
  const bank = (fails: Bank["fails"]): Bank => ({ products: [PESOS, USD], cartolas: cartolas(), fails });

  /** What the last step judged, and the file is empty for the next. */
  const reported = () => {
    const file = path.join(dir, "result.json");
    const { keyed_notices: keyed } = readStepResult(file);
    fs.rmSync(file, { force: true });
    return keyed;
  };
  const judged = (notices: { subject: string; text: unknown }[], step = "gap-") => ({
    families: ["cartola-month-unserved"],
    scopes: [{ family: "cartola-month-unserved", subject_prefixes: [step] }],
    notices: notices.map((n) => ({ key: `ingest-notice:cartola-month-unserved:${n.subject}`, text: n.text })),
  });

  it("fails for the current month alone, by name, and keeps what the others answered", async () => {
    const failed = await run(fakeSite(bank({ [`${PESOS.contract} 2020-01`]: "unreachable", [`${PESOS.contract} 2019-11`]: "pdf-refused" })));
    expect(failed.failureClass).toEqual({ class: "transient", kind: "timeout" });
    expect(failed.detail).toMatch(/^failed: ultCartolaHistorica: temporary failure at the bank[^;]*: ·0011 2020-01 — /);
    expect(failed.detail).toContain("·0011: 1 saved (2019-12), 0 the bank does not have, 2 failed; ·0022: 1 saved (2020-01)");
    expect(fs.readdirSync(path.join(dir, "inbox"))).toHaveLength(2);
    // The older one is named beside it, not in it.
    expect(reported()).toEqual(judged([{ subject: "gap-0011", text: expect.stringMatching(/did not serve: 2019-11 \(/) }]));

    const again = fakeSite(bank({}));
    expect((await run(again)).detail).toBe("·0011: 2 saved (2020-01, 2019-11), 0 the bank does not have");
    expect(reported()).toEqual(judged([]));
  });

  it("does not fail for older months the bank will not serve: a notice names them until they are answered for or no longer missing", async () => {
    const unserved = bank({ [`${PESOS.contract} 2019-12`]: "unreachable", [`${PESOS.contract} 2019-11`]: "unreachable" });
    expect(await run(fakeSite(unserved))).toEqual({ detail: "·0011: 1 saved (2020-01), 0 the bank does not have, 2 failed; ·0022: 1 saved (2020-01), 0 the bank does not have", failureClass: null });
    expect(reported()).toEqual(judged([{ subject: "gap-0011", text: expect.stringContaining("·0011 the bank's site did not serve: 2019-11, 2019-12 (") }]));
    // One came by mail, so it is no gap any more; the other still is.
    const onlyOne = { accounts: [{ number: PESOS.contract, currency: "clp" as const, months: ["2019-11"] }] };
    await run(fakeSite(unserved), onlyOne);
    expect(reported()?.notices).toEqual([{ key: expect.any(String), text: expect.stringContaining("did not serve: 2019-11 (") }]);
    expect((await run(fakeSite(unserved), { accounts: [] })).detail).toBe("no month missing");
    expect(reported()).toEqual(judged([]));
  });

  it("asks for the months that failed after every other, the one asked longest ago first", async () => {
    await run(fakeSite(bank({ [`${PESOS.contract} 2019-12`]: "unreachable", [`${PESOS.contract} 2019-11`]: "unreachable" })), gaps(false));
    const site = fakeSite(bank({}));
    const later = { accounts: [{ ...gaps().accounts[0]!, months: ["2019-10", ...gaps().accounts[0]!.months] }, { ...gaps().accounts[1]!, months: ["2018-01", "2020-01"] }] };
    await run(site, later);
    const inOrder = [`${USD.contract} 2020-01`, `${PESOS.contract} 2019-10`, `${USD.contract} 2018-01`, `${PESOS.contract} 2019-12`, `${PESOS.contract} 2019-11`];
    expect(site.asked).toEqual(expect.arrayContaining(inOrder));
    // Turning the carousel asks for the month the view is on, so a month may come up before its turn.
    expect(inOrder.toSorted((a, b) => site.asked.lastIndexOf(a) - site.asked.lastIndexOf(b))).toEqual(inOrder);
  });

  it("a capture run records and reports nothing", async () => {
    const site = fakeSite(bank({ [`${PESOS.contract} 2019-12`]: "unreachable" }));
    await fetchGapCartolas(site.page, site.recorder, gaps(), { ...opts(), remember: false });
    expect(reported()).toBeUndefined();
    expect(fs.existsSync(path.join(dir, ".scraper-documents.json"))).toBe(false);
  });

  it("the dollar account's step judges its own months, and settles the ones before cartola Nº 1 though a later one failed", async () => {
    const site = fakeSite({ products: [USD], cartolas: { [USD.contract]: { "2020-01": held("3"), "2019-12": held("2"), "2019-11": held("1") } }, fails: { [`${USD.contract} 2019-12`]: "unreachable" } });
    const usdRow = { NUMEROCONTRATO: USD.contract, AGRUPACIONCOMERCIAL: "CCC", CODIGOMONEDA: "USD", MONTODISPONIBLE: "000000000000000000" };
    site.recorder.calls.push(call(ENDPOINT.productSummary, {}, summaryWith(usdRow)));
    expect(await fetchUsdCartolas(site.page, site.recorder, opts())).toBe("USD: 2 saved (2020-01, 2019-11), 0 the bank does not have, 1 failed");
    expect(reported()).toEqual(judged([{ subject: "usd-0022", text: expect.stringContaining("USD the bank's site did not serve: 2019-12 (") }], "usd-"));
    site.asked.length = 0;
    await fetchUsdCartolas(site.page, site.recorder, opts());
    expect(site.asked).toEqual([`${USD.contract} 2019-12`]);
  });

  it("goes on to the next account when one cannot be shown", async () => {
    const stuck = () => fakeSite({ ...bank({}), products: [USD, PESOS], stuck: PESOS.contract });
    const failed = await run(stuck());
    expect(failed.detail).toContain("failed: click: the bullet is covered: ·0011 — ");
    expect(failed.detail).toContain("·0022: 1 saved (2020-01)");
  });

  it.each([
    ["an answer that does not read", { fails: { [`${PESOS.contract} 2019-11`]: "malformed" } }],
    ["a month that takes no click", { fails: { [`${PESOS.contract} 2019-11`]: "month-stuck" } }],
    ["a download button that is gone", { fails: { [`${PESOS.contract} 2019-11`]: "pdf-lost" } }],
    ["a carousel that does not turn", { stuck: PESOS.contract }],
  ] as [string, Partial<Bank>][])("fails for an older month too when the page or its answer changed: %s", async (_what, broken) => {
    const old = { accounts: [{ ...gaps().accounts[0]!, months: ["2019-11"] }] };
    const failed = await run(fakeSite({ products: [USD, PESOS], cartolas: cartolas(), ...broken }), old);
    expect(failed.detail).toMatch(/^failed: .*·0011/);
    // It is no month the bank left unserved.
    expect(reported()).toEqual(judged([]));
  });

  it("an older month whose download the bank never answers is unserved", async () => {
    vi.useFakeTimers();
    try {
      const old = { accounts: [{ ...gaps().accounts[0]!, months: ["2019-11"] }] };
      const pending = run(fakeSite(bank({ [`${PESOS.contract} 2019-11`]: "pdf-silent" })), old);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await pending).toEqual({ detail: "·0011: 0 saved, 0 the bank does not have, 1 failed", failureClass: null });
      expect(reported()).toEqual(judged([{ subject: "gap-0011", text: expect.stringContaining("no answer for the PDF of 2019-11") }]));
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks first for the current month left unserved longest ago, so one account's silence never keeps another's", async () => {
    const both = { accounts: gaps().accounts.map((a) => ({ ...a, months: ["2020-01"] })) };
    await run(fakeSite(bank({ [`${PESOS.contract} 2020-01`]: "unreachable" })), both);
    const site = fakeSite(bank({ [`${USD.contract} 2020-01`]: "unreachable" }));
    await run(site, { accounts: [both.accounts[0]!, { ...both.accounts[1]!, months: ["2019-12", "2020-01"] }] });
    expect(site.asked.indexOf(`${USD.contract} 2019-12`)).toBeGreaterThan(site.asked.lastIndexOf(`${PESOS.contract} 2020-01`));
  });

  it("under --force, a month served now is no longer named as unserved", async () => {
    const old = { accounts: [{ ...gaps().accounts[0]!, months: ["2019-11"] }] };
    await run(fakeSite(bank({ [`${PESOS.contract} 2019-11`]: "unreachable" })), old);
    expect(reported()?.notices).toHaveLength(1);
    setForceRefetch(true);
    try {
      await run(fakeSite(bank({})), old);
    } finally {
      setForceRefetch(false);
    }
    expect(reported()).toEqual(judged([]));
  });

  it("is unclassified when any failure is", async () => {
    const failed = await run(fakeSite(bank({ [`${PESOS.contract} 2020-01`]: "unreachable", [`${USD.contract} 2020-01`]: "malformed" })));
    expect(failed.failureClass).toBeNull();
    expect(failed.detail).toContain(": ·0022 2020-01");
  });

  it("asks for no other file once a download may still arrive, in this step or the next", async () => {
    const site = fakeSite(bank({ [`${PESOS.contract} 2020-01`]: "pdf-lost" }));
    const failed = await run(site);
    expect(failed.detail).toContain("·0011: 0 saved, 0 the bank does not have, 1 failed, 2 left for the next run; ·0022: 1 left for the next run");
    expect(fs.existsSync(path.join(dir, "inbox"))).toBe(false);
    const next = await run(site, gaps(false));
    expect(next.detail).toBe("not asked: a cartola's download of the step before may still arrive");
    // Nothing current is wanted of the step: it is left, not failed.
    expect((await run(site, { accounts: [{ ...gaps().accounts[0]!, months: ["2019-11"] }] })).detail).toMatch(/^not asked: .*; left for the next run$/);
  });

  it("asks for no other file when another step's came in place of the month's", async () => {
    const failed = await run(fakeSite(bank({ [`${PESOS.contract} 2020-01`]: "pdf-late" })));
    expect(failed.detail).toContain("the download is no PDF");
    expect(failed.detail).toContain("1 failed, 2 left for the next run; ·0022: 1 left for the next run");
  });

  it("never takes a calendar left on a failed month's year for «the bank has none»", async () => {
    const failed = await run(fakeSite(bank({ [`${PESOS.contract} 2020-01`]: "month-stuck" })), gaps(false));
    expect(failed.detail).toContain("·0011: 0 saved, 0 the bank does not have, 3 failed");
    expect((await run(fakeSite(bank({})), gaps(false))).detail).toContain("3 saved");
  });

  it.each(["no-history", "no-documents", "no-pdf-call"] as const)("a wait that ends unanswered (%s) is a timeout, and never «the bank has none»", async (fails) => {
    vi.useFakeTimers();
    try {
      const one = { accounts: [{ number: PESOS.contract, currency: "clp" as const, months: ["2020-01"] }] };
      // The view opens on another month, so only the month asked for goes unanswered.
      const pending = run(fakeSite(bank({ [`${PESOS.contract} 2020-01`]: fails })), one);
      await vi.advanceTimersByTimeAsync(60_000);
      const failed = await pending;
      expect(failed.failureClass).toEqual({ class: "transient", kind: "timeout" });
      expect(failed.detail).toContain("within 20s: ·0011 2020-01");
      expect(failed.detail).toContain("0 the bank does not have, 1 failed");
    } finally {
      vi.useRealTimers();
    }
    // Past the 15 days after which «none» is final, and still asked again.
    expect((await run(fakeSite(bank({})), { accounts: [{ number: PESOS.contract, currency: "clp", months: ["2020-01"] }] })).detail).toContain("1 saved");
  });

  it("a view that never asks for the month it opens on is a timeout too", async () => {
    vi.useFakeTimers();
    try {
      const pending = run(fakeSite(bank({ [`${PESOS.contract} 2026-10`]: "no-history" })));
      await vi.advanceTimersByTimeAsync(60_000);
      const failed = await pending;
      expect(failed.failureClass).toEqual({ class: "transient", kind: "timeout" });
      expect(failed.detail).toBe("no answer for the month it opens on within 20s");

      const old = run(fakeSite(bank({ [`${PESOS.contract} 2026-10`]: "no-history" })), { accounts: [{ ...gaps().accounts[0]!, months: ["2019-11"] }] });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await old).toEqual({ detail: "the view did not open (no answer for the month it opens on within 20s); only older months were wanted", failureClass: null });
      expect(reported()?.notices).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("settles a month of a year before the calendar's first", async () => {
    const early = { accounts: [{ number: PESOS.contract, currency: "clp" as const, months: ["2005-03"] }] };
    expect((await run(fakeSite(bank({})), early)).detail).toBe("·0011: 0 saved, 1 the bank does not have");
  });
});

/** The landing page's product summary with one deposit account. */
function summaryWith(row: Record<string, string>): unknown {
  return { ...ok, DATA: { OUTPUT: { MATRICES: { MATRIZCAPTACIONES: { e1: [row] } } } } };
}
