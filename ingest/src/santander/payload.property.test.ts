import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { decodesOrThrowsOwnError, mutated } from "../test/jsonMutation.js";
import { assertApiOk, innerResultCode, isSaldoInicialRow, pick, pickString } from "./payload.js";

// Allowed errors: assertApiOk's own, naming the endpoint (a `ClassifiedStepError` for the gateway's
// unreachable status). The readers around it
// (pick, pickString, innerResultCode, isSaldoInicialRow) never throw at all.

const GATEWAY_ENVELOPE = {
  METADATA: { STATUS: "0", DESCRIPCION: "OK" },
  DATA: { Informacion: { Codigo: "00", Mensaje: "Sin error" }, Detalle: [{ Fecha: "04/08/2026" }] },
};
const TIB_ENVELOPE = {
  METADATA: { STATUS: "0", DESCRIPCION: "OK" },
  DATA: { AS_TIB_WM03_SYNTHETIC: { INFO: { CODERR: "0", MSGUSUARIO: "" }, OUTPUT: {} } },
};

const anyJson = fc.jsonValue();
const anyEnvelope = fc.oneof(anyJson, mutated(GATEWAY_ENVELOPE), mutated(TIB_ENVELOPE));

describe("Santander payload readers", () => {
  it("pick and pickString never throw and answer a value or null", () => {
    fc.assert(
      fc.property(anyEnvelope, fc.array(fc.string(), { maxLength: 3 }), (doc, keys) => {
        expect(() => pick(doc, ...keys)).not.toThrow();
        const text = pickString(doc, ...keys);
        expect(text === null || typeof text === "string").toBe(true);
      })
    );
  });

  it("assertApiOk returns or throws its own error, and returns only for a gateway STATUS of 0", () => {
    fc.assert(
      fc.property(anyEnvelope, (doc) => {
        let returned = false;
        decodesOrThrowsOwnError(() => {
          assertApiOk(doc, "synthetic");
          returned = true;
        });
        if (returned) expect(pickString(pick(doc, "METADATA"), "STATUS")).toBe("0");
      })
    );
  });

  it("assertApiOk never lets a non-zero backend code through", () => {
    fc.assert(
      fc.property(anyEnvelope, (doc) => {
        let returned = false;
        decodesOrThrowsOwnError(() => {
          assertApiOk(doc, "synthetic");
          returned = true;
        });
        const inner = innerResultCode(doc);
        if (returned && inner) expect(["0", "00"]).toContain(inner.code);
      })
    );
  });

  it("innerResultCode answers null or a code with a message, whatever DATA holds", () => {
    fc.assert(
      fc.property(anyEnvelope, (doc) => {
        const inner = innerResultCode(doc);
        if (inner === null) return;
        expect(typeof inner.code).toBe("string");
        expect(typeof inner.message).toBe("string");
      })
    );
  });

  it("isSaldoInicialRow answers a boolean for any row", () => {
    fc.assert(
      fc.property(anyJson, mutated({ Descripcion: "SALDO INICIAL", Importe: "1" }), (a, b) => {
        expect(typeof isSaldoInicialRow(a)).toBe("boolean");
        expect(typeof isSaldoInicialRow(b)).toBe("boolean");
      })
    );
  });
});
