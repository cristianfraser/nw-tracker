import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchSiiUfAfterDate, parseSiiUfYearHtml } from "./ufSiiSync.js";

const page = (day: number, value: string) => `
<div class='meses' id='mes_diciembre'>
<table><tr><th><strong>${day}</strong></th><td>${value}</td></tr></table>
</div>`;

describe("parseSiiUfYearHtml", () => {
  it("parses day cells from SII month tables", () => {
    const html = `
<div class='meses' id='mes_junio'>
<table><tr><th><strong>9</strong></th><td>39.123,45</td></tr>
<tr><th><strong>10</strong></th><td>39.234,56</td></tr></table>
</div>`;
    const map = parseSiiUfYearHtml(html, 2026);
    expect(map.get("2026-06-09")).toBeCloseTo(39123.45, 2);
    expect(map.get("2026-06-10")).toBeCloseTo(39234.56, 2);
  });
});

describe("fetchSiiUfAfterDate", () => {
  afterEach(() => vi.unstubAllGlobals());

  function serve(pages: Record<number, string | null>): void {
    vi.stubGlobal("fetch", (async (u: unknown) => {
      const year = Number(/uf(\d{4})\.htm/.exec(String(u))?.[1]);
      const html = pages[year];
      return html == null
        ? new Response("not found", { status: 404 })
        : new Response(html, { status: 200, headers: { "content-type": "text/html" } });
    }) as typeof fetch);
  }

  it("reads next year's missing page as nothing published yet (December, before the 9th's publication)", async () => {
    serve({ 2026: page(10, "41.508,85"), 2027: null });
    const rows = await fetchSiiUfAfterDate("2026-12-09", "2027-01-31", 2026);
    expect(rows).toEqual([{ date: "2026-12-10", clpPerUf: 41508.85 }]);
  });

  it("throws when the current year's page is missing", async () => {
    serve({ 2026: null });
    await expect(fetchSiiUfAfterDate("2026-11-09", "2026-12-31", 2026)).rejects.toThrow(/SII UF 2026: HTTP 404/);
  });
});
