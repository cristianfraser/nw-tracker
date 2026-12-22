import { describe, expect, it } from "vitest";
import { clockHands } from "./dashboardClocks";
import { pixelClockFace, pixelPath, readClockFaceStyle, type Pixel } from "./pixelClock";

const TIMES = ["03:00", "10:10", "06:30", "11:44"];
const KINDS = ["well", "ring"] as const;
const keys = (pixels: readonly Pixel[]) => new Set(pixels.map(([x, y]) => `${x},${y}`));

describe("pixelClockFace", () => {
  it.each(KINDS.flatMap((kind) => TIMES.map((time) => [kind, time] as const)))("%s at %s: whole pixels inside the face, two hands apart", (kind, time) => {
    const face = pixelClockFace(kind, clockHands(time));
    const all = [...face.minor, ...face.marks, ...face.minuteHand, ...face.hourHand, ...face.hub];
    expect(all.every((p) => p.every((v) => Number.isInteger(v) && v >= 0 && v < face.size))).toBe(true);
    const minute = keys(face.minuteHand);
    const hour = keys(face.hourHand);
    expect([...minute].some((p) => !hour.has(p))).toBe(true);
    expect([...hour].some((p) => !minute.has(p))).toBe(true);
    // The ring is not overwritten by a hand.
    if (kind === "ring") expect([...keys(face.marks)].some((p) => minute.has(p) || hour.has(p))).toBe(false);
  });

  it("points the hands at the time", () => {
    const { minuteHand, hourHand } = pixelClockFace("well", clockHands("03:00"));
    // Centre (15, 15): the minute hand straight up 9, the hour hand right 6, two pixels deep.
    expect(minuteHand.at(-1)).toEqual([15, 6]);
    expect(keys(hourHand).has("21,15") && keys(hourHand).has("21,16")).toBe(true);
    expect(pixelClockFace("ring", clockHands("06:30")).minuteHand.at(-1)).toEqual([5, 9]);
  });

  it("ticks every hour of the well, the quarters longer", () => {
    const { marks, minor } = pixelClockFace("well", clockHands("10:10"));
    expect([keys(marks).size, keys(minor).size]).toEqual([12, 8]);
  });
});

describe("pixelPath", () => {
  it("draws one unit square a pixel", () => {
    expect(pixelPath([[1, 2], [3, 4]])).toBe("M1 2h1v1h-1zM3 4h1v1h-1z");
  });
});

describe("readClockFaceStyle", () => {
  it("is smooth unless the theme asks, and refuses a keyword it does not know", () => {
    expect(readClockFaceStyle(() => "")).toBe("smooth");
    expect(readClockFaceStyle(() => " pixel")).toBe("pixel");
    expect(() => readClockFaceStyle(() => "round")).toThrow("--clock-face");
  });
});
