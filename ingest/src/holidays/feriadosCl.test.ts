import { describe, expect, it } from "vitest";
import { parseFeriadosClPage } from "./feriadosCl.js";

const PAGE = `<body><table><tr><td>Todos los Días Domingos</td></tr>
<tr><td>Viernes, 01 de Enero</td><td>Año Nuevo</td></tr>
<tr><td>Sábado, 27 de Marzo</td><td>Sábado Santo</td></tr>
<tr><td>Sábado, 25 de Diciembre</td><td>Navidad</td></tr>
<tr><td>Feriados específicos</td></tr>
<tr><td>Lunes, 07 de Junio</td><td>Arica</td></tr></table><script>var x = "Lunes, 02 de Enero";</script></body>`;

describe("feriados.cl page", () => {
  it("lists the national days only, as ISO dates", () => {
    expect(parseFeriadosClPage(PAGE, 2027)).toEqual(["2027-01-01", "2027-03-27", "2027-12-25"]);
  });
  it("throws on a page with no holiday", () => {
    expect(() => parseFeriadosClPage("<body>nada</body>", 2030)).toThrow(/no holiday/);
  });
});
