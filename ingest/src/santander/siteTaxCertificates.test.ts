import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Page } from "playwright-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiCall, Recorder } from "../capture.js";
import { stepFailureClassOf } from "../stepFailure.js";
import { readStepResult, STEP_RESULT_ENV } from "../stepResult.js";
import { recordCertificateYearUploaded } from "../termDeposits/santanderCertificate.js";
import { APP_BASE, ENDPOINT, ROUTE, SELECTOR } from "./routes.js";
import { certificateFileCall, certificatesListed, certificateYearsWanted, fetchTaxCertificates } from "./siteTaxCertificates.js";

const RUT = "11111111-1";
const call = (endpoint: string, url: string, status: number, responseBody: unknown = null): ApiCall => ({
  endpoint, url: `https://bank.example/loan/document/v2/${url}`, status, requestBody: null, responseBody, receivedAt: "2027-03-05T12:00:00.000Z",
});
/** How the bank answers for a year: the certificates it lists, a redirect (`null`), its gateway reaching nothing,
 * a click that times out (`silent`), or a view that never asks for it (`no-call`). */
type Year = string[] | null | "gateway down" | "silent" | "no-call";
const listCall = (year: number, certificates: string[] | null | "gateway down", stated = year) =>
  certificates === "gateway down"
    ? call(ENDPOINT.taxCertificates, `${RUT}/${year}/inversiones/certificates`, 200, { METADATA: { STATUS: "600" } })
    : call(ENDPOINT.taxCertificates, `${RUT}/${year}/inversiones/certificates`, certificates === null ? 302 : 200,
    certificates && { periodo: String(stated), certificados: certificates.map((numero) => ({ numero, periodo: String(stated) })) });
const fileCall = (year: number, status = 200) => {
  const id = Buffer.from(`${RUT}|${year}|inversiones|1890|0000001`).toString("base64");
  const content = Buffer.from(`%PDF-1.4 ${year}`).toString("base64");
  return call(id, `certificate/${id}`, status, status === 200 ? { fileName: "CERTIFICADO_1890.PDF", content } : null);
};

describe("the tax certificates view's answers", () => {
  it("counts the year's deposit certificates by its latest answer", () => {
    const calls = [listCall(2025, null), listCall(2024, ["1890", "1949"]), listCall(2023, [])];
    expect([2025, 2024, 2023, 2022].map((y) => certificatesListed(calls, y))).toEqual(["offline", 1, 0, undefined]);
    expect(certificatesListed([...calls, listCall(2025, ["1890"])], 2025)).toBe(1);
  });

  it("refuses an answer for another year and one with no list", () => {
    expect(() => certificatesListed([listCall(2024, ["1890"], 2023)], 2024)).toThrow(/another year/);
    expect(() => certificatesListed([{ ...listCall(2024, []), responseBody: null }], 2024)).toThrow(/no list/);
    expect(() => certificatesListed([{ ...listCall(2024, []), status: 500 }], 2024)).toThrow(/HTTP 500/);
  });

  it("finds a file's call by the year inside its address", () => {
    const calls = [listCall(2024, ["1890"]), fileCall(2023), fileCall(2024)];
    expect(certificateFileCall(calls, 2024)).toBe(calls[2]);
    expect(certificateFileCall(calls, 2022)).toBeUndefined();
  });
});

/** The view as the step drives it: `answers` gives each year's successive answers, the last one repeating. */
function fakeSite(answers: Record<number, Year[]>, fileStatuses: (number | "dead" | "no-call")[] = [200], onFile = () => {}) {
  const calls: ApiCall[] = [];
  const asked: number[] = [];
  const years = Object.keys(answers).map(Number).toSorted((a, b) => b - a);
  let route = "/private/home";
  let year = 0;
  const show = () => {
    asked.push(year);
    const left = answers[year]!;
    const answer = left.length > 1 ? left.shift()! : left[0]!;
    if (answer === "silent") throw Object.assign(new Error("Timeout 20000ms exceeded."), { name: "TimeoutError" });
    if (answer !== "no-call") calls.push(listCall(year, answer));
  };
  const node = (over: Record<string, unknown> = {}): Record<string, unknown> => {
    const self: Record<string, unknown> = { first: () => self, filter: () => self, waitFor: async () => undefined, click: async () => undefined, ...over };
    return self;
  };
  const page = {
    url: () => `${APP_BASE}#${route}`,
    isClosed: () => false,
    evaluate: async (_fn: unknown, to: string) => { route = to; },
    keyboard: { press: async () => undefined },
    getByText: () => node({ click: async () => show() }),
    locator: (selector: string) => {
      if (selector === SELECTOR.selectOption) {
        return node({
          allInnerTexts: async () => years.map((y) => ` ${y} (año tributario ${y + 1}) `),
          nth: (i: number) => node({ click: async () => { year = years[i]!; show(); } }),
        });
      }
      if (selector !== SELECTOR.certificateCard) return node();
      const download = node({
        click: async () => {
          const status = fileStatuses.length > 1 ? fileStatuses.shift()! : fileStatuses[0]!;
          if (status === "dead") throw new Error("the button did not take the click");
          if (status !== "no-call") calls.push(fileCall(year, status));
          onFile();
        },
      });
      return node({ nth: () => node({ locator: () => download }) });
    },
  };
  return { page: page as unknown as Page, recorder: { calls } as unknown as Recorder, asked, route: () => route };
}

describe("tax-certificates", () => {
  let dir = "";
  type Paid = "yes" | "no" | "unknown";
  /** `app`: what the app knows of each year's deposits. */
  const opts = (today = "2027-03-05", app: Record<number, Paid> = {}) => ({
    destDir: path.join(dir, "inbox"), today, remember: true,
    paidDeposits: async (years: number[]) => ({ years: years.map((year) => ({ year, paid: app[year] ?? "unknown" as const })) }),
  });
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-site-certificates-test-"));
    vi.stubEnv("CFRASER_CSV_DIR", dir);
    vi.stubEnv(STEP_RESULT_ENV, path.join(dir, "result.json"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  /** What the step told the run since the last call: the family's judgment, never a keyless notice. */
  const reported = () => {
    const file = path.join(dir, "result.json");
    const { keyed_notices: keyed, ...rest } = readStepResult(file);
    fs.rmSync(file, { force: true });
    expect(rest).toEqual({});
    return keyed;
  };
  const missingNotice = (year: number, why: string, fact = "the app cannot tell whether a deposit was paid out or renewed that year") => ({
    key: `ingest-notice:deposit-certificate-missing:${year}`,
    text: `deposit certificate of ${year} still not obtained: ${why}. If the bank's site gives you its PDF, upload it with «Import» on the term deposit account's page.`,
    facts: [fact],
  });
  const inbox = () => (fs.existsSync(path.join(dir, "inbox")) ? fs.readdirSync(path.join(dir, "inbox")).toSorted() : []);

  it("saves each year once, and keeps asking only for last year's until July", async () => {
    const site = fakeSite({ 2025: [["1949", "1890"]], 2024: [[]] });
    expect(await fetchTaxCertificates(site.page, site.recorder, opts())).toBe("2026: not offered; 2025: 1 saved; 2024: no deposit certificate");
    expect(site.route()).toBe(ROUTE.taxCertificates);
    expect(inbox()).toEqual(["santander-certificado-1890-2025.pdf"]);
    expect(fs.readFileSync(path.join(dir, "inbox", inbox()[0]!), "utf8")).toContain("2025");
    expect(certificateYearsWanted("2027-06-30")).toEqual([2026]);

    const later = fakeSite({ 2025: [["1890"]] });
    expect(await fetchTaxCertificates(later.page, later.recorder, opts("2027-07-01"))).toBe("2026: not offered");
    expect(later.asked).toEqual([]);
    // «Not offered» is no answer: the year stays wanted, and is a notice once it is no longer due.
    expect(certificateYearsWanted("2027-07-02")).toEqual([2026]);
    expect(reported()?.notices).toEqual([missingNotice(2026, "not offered")]);
  });

  it("does not fail for an older year that never answers, and keeps asking", async () => {
    const site = fakeSite({ 2026: [["1890"]], 2025: [null], 2024: [[]] });
    expect(await fetchTaxCertificates(site.page, site.recorder, opts())).toBe("2026: 1 saved; 2025: the bank did not answer (redirected); 2024: no deposit certificate");
    expect(certificateYearsWanted("2027-03-06")).toEqual([2025]);
  });

  it("asks once more when the bank redirects", async () => {
    const site = fakeSite({ 2026: [null, ["1890"]], 2025: [[]], 2024: [[]] });
    expect(await fetchTaxCertificates(site.page, site.recorder, opts())).toContain("2026: 1 saved");
    expect(site.asked).toEqual([2026, 2026, 2025, 2024]);
  });

  it("fails after the other years when the year due never answers, and asks that year again", async () => {
    const site = fakeSite({ 2026: [null], 2025: [["1890"]], 2024: [[]] });
    const err = await fetchTaxCertificates(site.page, site.recorder, opts()).catch((e: unknown) => e);
    expect(String(err)).toContain("2026: the bank did not answer (redirected); 2025: 1 saved");
    expect(stepFailureClassOf(err)).toEqual({ class: "transient", kind: "timeout" });
    expect(certificateYearsWanted("2027-03-06")).toEqual([2026]);
  });

  it.each([2026, 2025])("a year the view never asks for (%i) ends a wait, not the step: the others are saved, it is recorded as nothing and the step fails", async (silent) => {
    vi.useFakeTimers();
    try {
      const site = fakeSite({ 2026: [["1890"]], 2025: [["1890"]], 2024: [["1890"]], [silent]: ["no-call"] });
      const pending = fetchTaxCertificates(site.page, site.recorder, opts()).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(30_000);
      const err = await pending;
      expect(String(err)).toContain(`failed: no answer for the tax certificates of ${silent} within 20s: ${silent} — `);
      expect(stepFailureClassOf(err)).toEqual({ class: "transient", kind: "timeout" });
      expect(inbox()).toEqual([2024, 2025, 2026].filter((y) => y !== silent).map((y) => `santander-certificado-1890-${y}.pdf`));
      expect(certificateYearsWanted("2027-07-02")).toEqual([silent]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a file the view never asks for is a timeout too, but ends the asking: it may still come", async () => {
    vi.useFakeTimers();
    try {
      const site = fakeSite({ 2026: [["1890"]], 2025: [["1890"]], 2024: [[]] }, ["no-call", 200]);
      const pending = fetchTaxCertificates(site.page, site.recorder, opts()).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(30_000);
      const err = await pending;
      expect(String(err)).toContain("no answer for the certificate of 2026 within 20s: 2026 — 2026: failed; 2025, 2024: left for the next run");
      expect(stepFailureClassOf(err)).toEqual({ class: "transient", kind: "timeout" });
      expect(site.asked).toEqual([2026]);
      expect(inbox()).toEqual([]);
      expect(certificateYearsWanted("2027-03-06")).toEqual([2025, 2024, 2026]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clicks a file's download once more when its call is redirected, and saves what that brings", async () => {
    const onFile = vi.fn();
    const site = fakeSite({ 2026: [["1890"]], 2025: [["1890"]], 2024: [[]] }, [302, 200], onFile);
    expect(await fetchTaxCertificates(site.page, site.recorder, opts())).toBe("2026: 1 saved; 2025: 1 saved; 2024: no deposit certificate");
    expect(onFile).toHaveBeenCalledTimes(3);
    expect(site.asked).toEqual([2026, 2025, 2024]);
    expect(certificateYearsWanted("2027-03-06")).toEqual([]);
  });

  it("takes a file redirected twice for no answer, and still saves the next year's", async () => {
    const onFile = vi.fn();
    const site = fakeSite({ 2026: [["1890"]], 2025: [["1890"]], 2024: [[]] }, [302, 302, 200], onFile);
    await expect(fetchTaxCertificates(site.page, site.recorder, opts())).rejects.toThrow("2026: the bank did not answer (redirected); 2025: 1 saved");
    expect(onFile).toHaveBeenCalledTimes(3);
    expect(inbox()).toEqual(["santander-certificado-1890-2025.pdf"]);
  });

  it.each([
    { second: 500 as const, says: "2026: failed; 2025: 1 saved; 2024: no deposit certificate" },
    { second: "dead" as const, says: "2026: failed; 2025, 2024: left for the next run" },
  ])("judges the second click as the first: $second", async ({ second, says }) => {
    const site = fakeSite({ 2026: [["1890"]], 2025: [["1890"]], 2024: [[]] }, [302, second, 200]);
    await expect(fetchTaxCertificates(site.page, site.recorder, opts())).rejects.toThrow(says);
    expect(certificateYearsWanted("2027-03-06")).toContain(2026);
  });

  describe("a year never obtained, once it leaves the three-year window", () => {
    /** The last days of 2026: 2025 and 2024 answer, 2023 is redirected. */
    const lastDaysOf2026 = async () => {
      const site = fakeSite({ 2025: [["1890"]], 2024: [[]], 2023: [null] });
      await fetchTaxCertificates(site.page, site.recorder, opts("2026-12-31"));
    };

    it("stays wanted from 1 January, and the obtained years do not come back", async () => {
      await lastDaysOf2026();
      expect(certificateYearsWanted("2026-12-31")).toEqual([2023]);
      expect(certificateYearsWanted("2027-01-01")).toEqual([2026, 2023]);
      reported();

      const site = fakeSite({ 2026: [[]], 2023: [null] });
      expect(await fetchTaxCertificates(site.page, site.recorder, opts("2027-01-01"))).toBe(
        "2026: no deposit certificate; 2023: the bank did not answer (redirected)"
      );
      expect(certificateYearsWanted("2028-01-01")).toEqual([2027, 2026, 2023]);
      expect(reported()).toEqual({ families: ["deposit-certificate-missing"], notices: [missingNotice(2023, "the bank did not answer (redirected)")] });
    });

    it("is not dropped because the view no longer offers it", async () => {
      await lastDaysOf2026();
      reported();
      const site = fakeSite({ 2026: [["1890"]] });
      expect(await fetchTaxCertificates(site.page, site.recorder, opts("2027-01-01"))).toBe("2026: 1 saved; 2023: not offered");
      expect(certificateYearsWanted("2027-08-01")).toEqual([2023]);
      expect(reported()?.notices).toEqual([missingNotice(2023, "not offered")]);
    });

    it("is dropped once the bank lists no certificate for it", async () => {
      await lastDaysOf2026();
      const site = fakeSite({ 2026: [["1890"]], 2023: [[]] });
      await fetchTaxCertificates(site.page, site.recorder, opts("2027-01-01"));
      expect(certificateYearsWanted("2027-01-02")).toEqual([]);
      // Its notice ends: the family is judged with nothing standing, then and at every later run.
      reported();
      expect(await fetchTaxCertificates(site.page, site.recorder, opts("2027-01-02"))).toBe("no certificate missing");
      expect(reported()).toEqual({ families: ["deposit-certificate-missing"], notices: [] });
    });

    // The first session with this memory runs in December 2026, over an empty one.
    it.each<{ outcome: string; year: Year[] | null; file?: number | "dead"; january: number[]; fails: boolean }>([
      { outcome: "saved", year: [["1890"]], january: [2026], fails: false },
      { outcome: "none listed", year: [[]], january: [2026], fails: false },
      { outcome: "redirected", year: [null], january: [2026, 2023], fails: false },
      { outcome: "not in the view's list", year: null, january: [2026, 2023], fails: false },
      { outcome: "the gateway reaching nothing", year: ["gateway down"], january: [2026, 2023], fails: true },
      { outcome: "a timeout", year: ["silent"], january: [2026, 2023], fails: true },
      { outcome: "the view never asking", year: ["no-call"], january: [2026, 2023], fails: true },
      { outcome: "a dead click", year: [["1890"]], file: "dead", january: [2026, 2023], fails: true },
      { outcome: "its file redirected", year: [["1890"]], file: 302, january: [2026, 2023], fails: false },
      { outcome: "its file refused", year: [["1890"]], file: 500, january: [2026, 2023], fails: true },
    ])("after a first session in December: $outcome", async ({ year, file, january, fails }) => {
      const answers: Record<number, Year[]> = { 2025: [[]], 2024: [[]] };
      if (year) answers[2023] = year;
      const site = fakeSite(answers, [file ?? 200]);
      vi.useFakeTimers();
      try {
        const pending = fetchTaxCertificates(site.page, site.recorder, opts("2026-12-27")).then(() => null, (err: unknown) => err as Error);
        await vi.advanceTimersByTimeAsync(30_000);
        expect((await pending) !== null).toBe(fails);
      } finally {
        vi.useRealTimers();
      }
      expect(certificateYearsWanted("2027-01-01")).toEqual(january);
    });

    it("is kept when the step failed before the view opened", async () => {
      const site = fakeSite({});
      site.page.evaluate = async () => { throw new Error("the page is stuck"); };
      await expect(fetchTaxCertificates(site.page, site.recorder, opts("2026-12-31"))).rejects.toThrow("stuck");
      expect(certificateYearsWanted("2027-01-01")).toEqual([2026, 2025, 2024, 2023]);
    });

    it("is not asked for once a person uploaded it, and its notice ends", async () => {
      await lastDaysOf2026();
      reported();
      recordCertificateYearUploaded(2023);
      const site = fakeSite({ 2026: [["1890"]], 2023: [["1890"]] });
      expect(await fetchTaxCertificates(site.page, site.recorder, opts("2027-01-01"))).toBe("2026: 1 saved");
      expect(reported()).toEqual({ families: ["deposit-certificate-missing"], notices: [] });
    });

    it("is not asked for while the app knows no deposit was paid that year, and its notice ends", async () => {
      await lastDaysOf2026();
      reported();
      const site = fakeSite({ 2026: [["1890"]], 2023: [null] });
      expect(await fetchTaxCertificates(site.page, site.recorder, opts("2027-01-01", { 2023: "no" }))).toBe("2023: no deposit paid; 2026: 1 saved");
      expect(site.asked).toEqual([2026]);
      expect(reported()).toEqual({ families: ["deposit-certificate-missing"], notices: [] });

      const none = fakeSite({});
      expect(await fetchTaxCertificates(none.page, none.recorder, opts("2027-01-02", { 2023: "no" }))).toBe("2023: no deposit paid");
      expect(none.route()).toBe("/private/home");
      expect(reported()).toEqual({ families: ["deposit-certificate-missing"], notices: [] });

      // What the app knows is asked every time: a deposit that turns up brings the year back.
      const again = fakeSite({ 2023: [null] });
      await fetchTaxCertificates(again.page, again.recorder, opts("2027-01-03", { 2023: "yes" }));
      expect(reported()?.notices).toEqual([missingNotice(2023, "the bank did not answer (redirected)", "a deposit was paid out or renewed that year")]);
    });

    it("states the same fact whatever the site answers, so one closed by hand stays closed", async () => {
      await lastDaysOf2026();
      const facts = [reported()?.notices[0]?.facts];
      const site = fakeSite({ 2026: [["1890"]] });
      await fetchTaxCertificates(site.page, site.recorder, opts("2027-01-01"));
      facts.push(reported()?.notices[0]?.facts);
      expect(facts[0]).toHaveLength(1);
      expect(facts[1]).toEqual(facts[0]);
    });

    it("is not remembered by a capture run", async () => {
      const site = fakeSite({ 2025: [["1890"]], 2024: [[]], 2023: [null] });
      await fetchTaxCertificates(site.page, site.recorder, { ...opts("2026-12-31"), remember: false });
      expect(certificateYearsWanted("2027-01-01")).toEqual([2026, 2025, 2024]);
    });
  });

  it("asks for last year's until July, whatever the app knows: the tax office may not have it all yet", async () => {
    const site = fakeSite({ 2026: [[]], 2025: [[]], 2024: [[]] });
    await fetchTaxCertificates(site.page, site.recorder, opts("2027-03-05", { 2026: "no", 2025: "no" }));
    expect(site.asked).toEqual([2026, 2024]);
  });

  it("asks for the other years after one the bank refuses, and names it", async () => {
    const site = fakeSite({ 2026: [["1890"]], 2025: [["1890"]], 2024: [[]] }, [500, 200]);
    await expect(fetchTaxCertificates(site.page, site.recorder, opts())).rejects.toThrow(
      "failed: certificate of 2026: HTTP 500: 2026 — 2026: failed; 2025: 1 saved; 2024: no deposit certificate"
    );
    expect(certificateYearsWanted("2027-03-06")).toEqual([2026]);
  });

  it("stops at a click that fails, and asks for that year after the others from then on", async () => {
    const site = fakeSite({ 2026: [["1890"]], 2025: [["1890"]], 2024: [[]] }, ["dead"]);
    await expect(fetchTaxCertificates(site.page, site.recorder, opts())).rejects.toThrow("2026: failed; 2025, 2024: left for the next run");
    expect(site.asked).toEqual([2026]);
    expect(inbox()).toEqual([]);
    expect(certificateYearsWanted("2027-03-06")).toEqual([2025, 2024, 2026]);

    const next = fakeSite({ 2026: [["1890"]], 2025: [["1890"]], 2024: [[]] }, [200, "dead"]);
    await expect(fetchTaxCertificates(next.page, next.recorder, opts())).rejects.toThrow("2025: 1 saved; 2024: no deposit certificate; 2026: failed");
  });

  it("asks every year in turn when each ends the asking at its click", async () => {
    const asked: number[] = [];
    for (let night = 0; night < 3; night++) {
      const site = fakeSite({ 2026: [["1890"]], 2025: [["1890"]], 2024: [["1890"]] }, ["dead"]);
      await expect(fetchTaxCertificates(site.page, site.recorder, opts())).rejects.toThrow("left for the next run");
      asked.push(...site.asked);
    }
    expect(asked).toEqual([2026, 2025, 2024]);
  });

  it("classes the bank's gateway reaching nothing as transient", async () => {
    const site = fakeSite({ 2026: [["1890"]], 2025: ["gateway down"], 2024: [[]] });
    const err = await fetchTaxCertificates(site.page, site.recorder, opts()).catch((e: unknown) => e);
    expect(String(err)).toContain("2026: 1 saved; 2025: failed; 2024: no deposit certificate");
    expect(stepFailureClassOf(err)).toEqual({ class: "transient", kind: "timeout" });
  });

  it("leaves what is past its two minutes for the next run", async () => {
    let now = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    // Each file takes 70 s to come.
    const site = fakeSite({ 2026: [["1890"]], 2025: [["1890"]], 2024: [[]] }, [200], () => { now += 70_000; });
    const line = await fetchTaxCertificates(site.page, site.recorder, opts()).finally(() => clock.mockRestore());
    expect(line).toBe("2026: 1 saved; 2025: 1 saved; 2024: left for the next run");
    expect(certificateYearsWanted("2027-03-06")).toEqual([2024]);
    // The year not asked keeps the notice it may have.
    expect(reported()).toEqual({
      families: ["deposit-certificate-missing"],
      scopes: [{ family: "deposit-certificate-missing", subject_prefixes: ["2026", "2025"] }],
      notices: [],
    });
  });
});
