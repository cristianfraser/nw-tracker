import { describe, expect, it } from "vitest";
import { feriadosClPageUrl, parseFeriadosClPage } from "./feriadosCl.js";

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
  it("reads the current year from the front page", () => {
    expect(feriadosClPageUrl("https://x.cl", 2026, 2026)).toBe("https://x.cl/");
    expect(feriadosClPageUrl("https://x.cl", 2027, 2026)).toBe("https://x.cl/2027.php");
  });
});
