/**
 * OKLCH: lightness, chroma and hue as the eye reads them, so a step in one is the same step on a
 * yellow and on a blue. Colours come in and go out as sRGB `[r, g, b]`, 0–255.
 */
export type Rgb = readonly [number, number, number];
/** Lightness 0–1, chroma from 0 (grey) to some 0.32, hue in degrees 0–360 (noise when the chroma is near 0). */
export type Oklch = { lightness: number; chroma: number; hue: number };

/** One sRGB channel (0–255) as linear light (0–1). */
export function linearChannel(value: number): number {
  const v = value / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

function channelOfLinear(v: number): number {
  const clamped = Math.min(1, Math.max(0, v));
  return Math.round(255 * (clamped <= 0.0031308 ? clamped * 12.92 : 1.055 * clamped ** (1 / 2.4) - 0.055));
}

export function rgbToOklch(rgb: Rgb): Oklch {
  const [r, g, b] = [linearChannel(rgb[0]), linearChannel(rgb[1]), linearChannel(rgb[2])];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const okA = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const okB = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return {
    lightness: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    chroma: Math.hypot(okA, okB),
    hue: (Math.atan2(okB, okA) * 180) / Math.PI + (okB < 0 ? 360 : 0),
  };
}

function toLinearRgb({ lightness, chroma, hue }: Oklch): Rgb {
  const okA = chroma * Math.cos((hue * Math.PI) / 180);
  const okB = chroma * Math.sin((hue * Math.PI) / 180);
  const l = (lightness + 0.3963377774 * okA + 0.2158037573 * okB) ** 3;
  const m = (lightness - 0.1055613458 * okA - 0.0638541728 * okB) ** 3;
  const s = (lightness - 0.0894841775 * okA - 1.291485548 * okB) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

const onScreen = (color: Oklch): boolean => toLinearRgb(color).every((v) => v >= -1e-4 && v <= 1 + 1e-4);

/** The colour in sRGB. One a screen cannot show loses chroma until it can: its lightness and hue stay. */
export function oklchToRgb(color: Oklch): Rgb {
  let chroma = color.chroma;
  if (!onScreen(color)) {
    let shown = 0;
    for (let i = 0; i < 20; i++) {
      const middle = (shown + chroma) / 2;
      if (onScreen({ ...color, chroma: middle })) shown = middle;
      else chroma = middle;
    }
    chroma = shown;
  }
  const [r, g, b] = toLinearRgb({ ...color, chroma });
  return [channelOfLinear(r), channelOfLinear(g), channelOfLinear(b)];
}

/** The hue families, each from its first hue (degrees) to the next one's: what a person names a colour by. Magenta runs past 360 to red. */
const HUE_FAMILY_STARTS = [
  [8, "red"],
  [45, "orange"],
  [78, "gold"],
  [115, "green"],
  [165, "cyan"],
  [245, "blue"],
  [280, "purple"],
  [325, "magenta"],
] as const;
export type HueFamily = (typeof HUE_FAMILY_STARTS)[number][1];

export function hueFamilyOf(hue: number): HueFamily {
  return [...HUE_FAMILY_STARTS].reverse().find(([from]) => hue >= from)?.[1] ?? "magenta";
}
