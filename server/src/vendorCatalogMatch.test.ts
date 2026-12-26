import { describe, expect, it } from "vitest";
import { vendorCatalogFromEntries } from "./vendorCatalogMatch.js";

describe("a carried spelling in the vendor catalog", () => {
  it("is consulted only when no other entry matches: a user's prefix or exact entry wins", () => {
    const catalog = vendorCatalogFromEntries([
      { kind: "exact", pattern: "TIENDA EJEMPLO CENTRO", display: "Tienda Vieja", source: "spelling" },
      { kind: "prefix", pattern: "TIENDA EJEMPLO", display: "Tienda Nueva", source: "user" },
      { kind: "exact", pattern: "OTRA TIENDA", display: "Otra (usuario)", source: "user" },
      { kind: "exact", pattern: "OTRA TIENDA", display: "Otra (deletreo)", source: "spelling" },
      { kind: "exact", pattern: "SOLO DELETREO", display: "Solo Deletreo", source: "spelling" },
    ]);
    expect(catalog.lookup("Tienda Ejemplo Centro")).toBe("Tienda Nueva");
    expect(catalog.lookup("Otra Tienda")).toBe("Otra (usuario)");
    expect(catalog.lookup("Solo Deletreo")).toBe("Solo Deletreo");
  });
});

describe("a branch a listing cut at 15 characters", () => {
  const catalog = vendorCatalogFromEntries([{ kind: "branch", pattern: "SALCOBRAND", display: "Salcobrand", source: "seed" }]);

  it("offers the places it could be, where a statement name that short is read as printed", () => {
    expect(catalog.match("SALCOBRAND LOS")).toEqual({ display: "Salcobrand (Los)", brand: "Salcobrand", branchChoices: null });
    const listed = catalog.match("SALCOBRAND LOS", "listing");
    expect(listed?.display).toBe("Salcobrand (Los)");
    expect(listed?.branchChoices).toContain("Salcobrand (Los Presidentes)");
    expect(listed?.branchChoices).toContain("Salcobrand (Los Dominicos)");
    // A whole place stays itself.
    expect(catalog.match("SALCOBRAND LOS PRESIDENTES", "listing")).toEqual({
      display: "Salcobrand (Los Presidentes)",
      brand: "Salcobrand",
      branchChoices: null,
    });
  });
});
