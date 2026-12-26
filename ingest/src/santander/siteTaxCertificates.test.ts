import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Page } from "playwright-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiCall, Recorder } from "../capture.js";
import { stepFailureClassOf } from "../stepFailure.js";
import { APP_BASE, ENDPOINT, ROUTE, SELECTOR } from "./routes.js";
import { certificateFileCall, certificatesListed, certificateYearsWanted, fetchTaxCertificates } from "./siteTaxCertificates.js";

const RUT = "11111111-1";
const call = (endpoint: string, url: string, status: number, responseBody: unknown = null): ApiCall => ({
  endpoint, url: `https://bank.example/loan/document/v2/${url}`, status, requestBody: null, responseBody, receivedAt: "2027-03-05T12:00:00.000Z",
});
/** How the bank answers for a year: the certificates it lists, its service down (`null`), or the view never asks it. */
type Year = string[] | null | "no-call";
const listCall = (year: number, certificates: string[] | null, stated = year) =>
  call(ENDPOINT.taxCertificates, `${RUT}/${year}/inversiones/certificates`, certificates === null ? 302 : 200,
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
function fakeSite(answers: Record<number, Year[]>, fileStatuses = [200]) {
  const calls: ApiCall[] = [];
  const asked: number[] = [];
  const years = Object.keys(answers).map(Number).toSorted((a, b) => b - a);
  let route = "/private/home";
  let year = 0;
  const show = () => {
    asked.push(year);
    const left = answers[year]!;
    const answer = left.length > 1 ? left.shift()! : left[0]!;
    if (answer !== "no-call") calls.push(listCall(year, answer));
  };
  const node = (over: Record<string, unknown> = {}): Record<string, unknown> => {
    const self: Record<string, unknown> = { first: () => self, filter: () => self, waitFor: async () => undefined, click: async () => undefined, ...over };
    return self;
  };
  const page = {
    isClosed: () => false,
    url: () => `${APP_BASE}#${route}`,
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
      const download = node({ click: async () => { calls.push(fileCall(year, fileStatuses.length > 1 ? fileStatuses.shift()! : fileStatuses[0]!)); } });
      return node({ nth: () => node({ locator: () => download }) });
    },
  };
  return { page: page as unknown as Page, recorder: { calls } as unknown as Recorder, asked, route: () => route };
}

describe("tax-certificates", () => {
  let dir = "";
  const opts = (today = "2027-03-05") => ({ destDir: path.join(dir, "inbox"), today, remember: true });
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-site-certificates-test-"));
    vi.stubEnv("CFRASER_CSV_DIR", dir);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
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
    expect(await fetchTaxCertificates(later.page, later.recorder, opts("2027-07-02"))).toBe("no certificate missing");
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
      expect(String(err)).toContain(`${silent}: no answer for the tax certificates of ${silent} within 20s`);
      expect(stepFailureClassOf(err)).toEqual({ class: "transient", kind: "timeout" });
      expect(inbox()).toEqual([2024, 2025, 2026].filter((y) => y !== silent).map((y) => `santander-certificado-1890-${y}.pdf`));
      expect(certificateYearsWanted("2027-07-02")).toEqual([silent]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes the redirect of a file for no answer, too, and still saves the next year's", async () => {
    const site = fakeSite({ 2026: [["1890"]], 2025: [["1890"]], 2024: [[]] }, [302, 200]);
    await expect(fetchTaxCertificates(site.page, site.recorder, opts())).rejects.toThrow("2026: the bank did not answer (redirected); 2025: 1 saved");
    expect(inbox()).toEqual(["santander-certificado-1890-2025.pdf"]);
  });
});
