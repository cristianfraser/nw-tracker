import { describe, expect, it } from "vitest";
import { formatLiveInputs, parseLiveInputs } from "./liveInputs.js";

describe("X-Live-Inputs", () => {
  it("round-trips what the server writes", () => {
    const header = formatLiveInputs({ tickers: ["VEA", "BTC-USD"], fx: ["USD_CLP"], dimming: true });
    expect(header).toBe("$dimming,$fx,BTC-USD,VEA");
    expect(parseLiveInputs(header)).toEqual({ tickers: new Set(["BTC-USD", "VEA"]), fx: new Set(["USD_CLP"]), dimming: true, mode: false, anchors: new Set() });
  });

  it("names every live rate by its pair, the dollar first", () => {
    const header = formatLiveInputs({ tickers: ["SPY"], fx: ["EUR_USD", "USD_CLP"], dimming: false });
    expect(header).toBe("$fx,$fx:EUR_USD,SPY");
    expect(parseLiveInputs(header)?.fx).toEqual(new Set(["USD_CLP", "EUR_USD"]));
    expect(formatLiveInputs({ tickers: [], fx: ["EUR_USD"], dimming: false })).toBe("$fx:EUR_USD");
  });

  it("names the markets whose live day anchor was read, and refuses a token that is no market id", () => {
    const header = formatLiveInputs({ tickers: ["SPY"], fx: [], dimming: false, anchors: ["santiago", "nyse"] });
    expect(header).toBe("$anchor:nyse,$anchor:santiago,SPY");
    expect(parseLiveInputs(header)?.anchors).toEqual(new Set(["nyse", "santiago"]));
    expect(parseLiveInputs("$anchor:tokyo")?.anchors).toEqual(new Set(["tokyo"]));
    expect(() => parseLiveInputs("$anchor:Tokyo-1")).toThrow();
  });

  it("names the off-hours mode as its own token", () => {
    const header = formatLiveInputs({ tickers: ["SPY"], fx: [], dimming: false, mode: true });
    expect(header).toBe("$mode,SPY");
    expect(parseLiveInputs(header)?.mode).toBe(true);
  });

  it("reads none as no input and no header as unknown", () => {
    expect(formatLiveInputs({ tickers: [], fx: [], dimming: false })).toBe("none");
    expect(parseLiveInputs("none")).toEqual({ tickers: new Set(), fx: new Set(), dimming: false, mode: false, anchors: new Set() });
    expect(parseLiveInputs(null)).toBeNull();
  });
});
