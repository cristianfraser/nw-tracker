import { describe, expect, it } from "vitest";
import { feriadosClPageUrl, parseFeriadosClPage, readFeriadosClYears } from "./feriadosCl.js";

const PAGE = `<head><title>Feriados de Chile - Año 2027</title></head><body><table><tr><td>Todos los Días Domingos</td></tr>
<tr><td>Viernes, 01 de Enero</td><td>Año Nuevo</td></tr>
<tr><td>Sábado, 27 de Marzo</td><td>Sábado Santo</td></tr>
<tr><td>Sábado, 25 de Diciembre</td><td>Navidad</td></tr>
<tr><td>Feriados específicos</td></tr>
<tr><td>Lunes, 07 de Junio</td><td>Arica</td></tr></table><script>var x = "Lunes, 02 de Enero";</script></body>`;

describe("feriados.cl page", () => {
  it("lists the national days only, as ISO dates", () => {
    expect(parseFeriadosClPage(PAGE, 2027)).toEqual(["2027-01-01", "2027-03-27", "2027-12-25"]);
  });
  it("leaves out a row marked «Por Confirmar»", () => {
    const page = `<title>Feriados de Chile - Año 2028</title><table><tr><td>Domingo, 29 de Octubre</td><td>Elecciones</td></tr>
<tr style="x"><td>Domingo, 26 de Noviembre</td><td>Segunda Vuelta<br/><span>Por Confirmar</span></td></tr>
<tr><td>Lunes, 25 de Diciembre</td><td>Navidad</td></tr></table>`;
    expect(parseFeriadosClPage(page, 2028)).toEqual(["2028-10-29", "2028-12-25"]);
  });
  it("stops at the regional section when the page writes its accent as an entity", () => {
    const page = PAGE.replace("Feriados específicos", "Feriados espec&iacute;ficos");
    expect(parseFeriadosClPage(page, 2027)).toEqual(["2027-01-01", "2027-03-27", "2027-12-25"]);
  });
  it("throws on a page with no holiday", () => {
    expect(() => parseFeriadosClPage("<title>Feriados de Chile - Año 2030</title><body>nada</body>", 2030)).toThrow(/no holiday/);
  });
  it("throws on a page that names another year", () => {
    expect(() => parseFeriadosClPage(PAGE, 2026)).toThrow(/not that year/);
  });
  it("reads the front page's year there and another on its own page", () => {
    expect(feriadosClPageUrl("https://x.cl", 2026, 2026)).toBe("https://x.cl/");
    expect(feriadosClPageUrl("https://x.cl", 2027, 2026)).toBe("https://x.cl/2027.php");
  });
});

describe("the years of the monthly check", () => {
  const pageOf = (year: number) => `<title>Feriados de Chile - Año ${year}</title><table><tr><td>Viernes, 01 de Enero</td></tr></table>`;
  /** A site whose front page is `front`'s and that has pages only for the years after it. */
  const site = (front: number) => async (url: string) => {
    if (url === "https://x.cl/") return pageOf(front);
    const year = Number(/(\d{4})\.php$/.exec(url)?.[1]);
    if (year <= front) throw new Error("HTTP 404");
    return pageOf(year);
  };

  it("reads this year and the next two", async () => {
    const years = await readFeriadosClYears("https://x.cl", 2026, site(2026));
    expect(years.map((y) => [y.year, y.error])).toEqual([[2026, null], [2027, null], [2028, null]]);
  });

  it("says this year has no page once the front page shows the next one, and still reads the next two", async () => {
    const years = await readFeriadosClYears("https://x.cl", 2026, site(2027));
    expect(years.map((y) => [y.year, y.error])).toEqual([[2026, expect.stringMatching(/already shows 2027/)], [2027, null], [2028, null]]);
    expect(years[0]?.dates).toBeNull();
  });

  it("states the error of a front page that could not be read, or is of another year", async () => {
    const down = await readFeriadosClYears("https://x.cl", 2026, async (url) => {
      if (url === "https://x.cl/") throw new Error("HTTP 503");
      return site(2026)(url);
    });
    expect(down.map((y) => [y.year, y.error])).toEqual([[2026, "HTTP 503"], [2027, null], [2028, null]]);
    const stale = await readFeriadosClYears("https://x.cl", 2026, site(2025));
    expect(stale[0]).toMatchObject({ year: 2026, dates: null });
  });
});
