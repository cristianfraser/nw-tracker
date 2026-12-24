import { describe, expect, it } from "vitest";
import { accountSpellings, canonicalAccount } from "./identifiers.js";

describe("canonicalAccount", () => {
  it("is one spelling per account: e-mail in lower case, RUT without dots, its verifier in upper case", () => {
    for (const written of ["Me@Example.COM", " me@example.com "]) expect(canonicalAccount(written)).toBe("me@example.com");
    for (const written of ["12345670-k", "12.345.670-K", "12345670K"]) expect(canonicalAccount(written)).toBe("12345670-K");
    // Not a RUT: the name of an item, or digits whose verifier does not hold.
    for (const written of ["cookie", "api", "12.345.678-9"]) expect(canonicalAccount(written)).toBe(written);
  });

  it("lists the given spelling first, then every way a RUT is written", () => {
    expect(accountSpellings("12345670-k")).toEqual(["12345670-k", "12345670-K", "12.345.670-K", "12.345.670-k", "12345670K", "12345670k"]);
    expect(accountSpellings("Me@Example.com")).toEqual(["Me@Example.com", "me@example.com"]);
    expect(accountSpellings("cookie")).toEqual(["cookie"]);
  });
});
