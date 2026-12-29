import { expect, it } from "vitest";
import { addDecimals, compareDecimals, decimalTextSchema, divideDecimals, multiplyDecimals, subtractDecimals } from "./decimal.js";

it("keeps every printed digit", () => {
  expect(addDecimals("0.1", "0.2")).toBe("0.3");
  expect(subtractDecimals("0.3", "0.1")).toBe("0.2");
  expect(subtractDecimals("1", "0.000000001")).toBe("0.999999999");
  expect(multiplyDecimals("0.084", "0.06")).toBe("0.00504");
  expect(multiplyDecimals("2", "3")).toBe("6");
  expect(divideDecimals("2", "3", 4)).toBe("0.6667");
  expect(divideDecimals("19937.5", "1", 0)).toBe("19938");
  expect(() => divideDecimals("1", "0", 2)).toThrow(/÷ 0/);
  expect(compareDecimals("0.10", "0.1")).toBe(0);
  expect(compareDecimals("0.09", "0.1")).toBe(-1);
});

it("refuses what is no plain decimal, and a result below zero", () => {
  for (const text of ["1,5", "-1", ".5", "1e-7", "01", ""]) expect(decimalTextSchema.safeParse(text).success).toBe(false);
  expect(() => subtractDecimals("0.1", "0.2")).toThrow(/below zero/);
  expect(() => compareDecimals("x", "1")).toThrow(/not a plain decimal/);
});
