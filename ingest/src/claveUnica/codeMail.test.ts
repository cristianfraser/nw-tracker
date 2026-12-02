import { describe, expect, it } from "vitest";
import { extractClaveUnicaCode } from "./codeMail.js";

// The mail as `mimeBodyToText` renders it (tags stripped, whitespace collapsed); the code is synthetic.
const BODY =
  "ClaveÚnica Código de validación de autenticación Hola Persona De Prueba, Recibimos una solicitud de " +
  "autenticación con ClaveÚnica. Para continuar debes ingresar el siguiente código y así acceder a la " +
  "plataforma solicitada: 7QX2ZK Te recordamos que este código tiene una vigencia de 5 minutos, pasado " +
  "ese tiempo debes solicitar uno nuevo. Si no has sido tú quien realizó esta solicitud, llámanos al 600 360 33 03.";

describe("extractClaveUnicaCode", () => {
  it("reads the code after «plataforma solicitada»", () => {
    expect(extractClaveUnicaCode(BODY)).toBe("7QX2ZK");
  });
  it("tolerates Gmail's markdown heading marks and line breaks", () => {
    expect(extractClaveUnicaCode("… la plataforma solicitada:\n\n## 7QX2ZK\n\nTe recordamos …")).toBe("7QX2ZK");
  });
  it("is null on any other mail", () => {
    expect(extractClaveUnicaCode("Tu sesión en ClaveÚnica fue cerrada.")).toBeNull();
    expect(extractClaveUnicaCode("plataforma solicitada: ABCDEFG más texto")).toBeNull();
  });
});
