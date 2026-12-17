import { describe, expect, it } from "vitest";
import { readSantanderExperiments } from "./experiments.js";

describe("readSantanderExperiments", () => {
  it("leaves both experiments off when nothing is set", () => {
    expect(readSantanderExperiments({})).toEqual({ typing: "fill", engine: "playwright" });
  });

  it("turns each on by its own variable", () => {
    expect(readSantanderExperiments({ SANTANDER_LOGIN_KEYSTROKES: "1" })).toEqual({ typing: "keystrokes", engine: "playwright" });
    expect(readSantanderExperiments({ SANTANDER_BROWSER_PATCHRIGHT: "yes" })).toEqual({ typing: "fill", engine: "patchright" });
  });

  it("refuses a mistyped value instead of running with the experiment off", () => {
    expect(() => readSantanderExperiments({ SANTANDER_LOGIN_KEYSTROKES: "on" })).toThrow(/SANTANDER_LOGIN_KEYSTROKES/);
  });
});
