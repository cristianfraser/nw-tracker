/**
 * Route-driven favicon: the black rounded square from `public/favicon.svg` plus a
 * per-page overlay (bucket/account diagonal color, flows triangles, settings circle).
 * SVG is generated inline and swapped onto the `<link rel="icon">` as a data URI —
 * no build assets, updates instantly on route change. A theme with `--favicon-image` shows that
 * one file instead.
 */
import { themeStore } from "./themeTraits";

/** The theme's own tab icon (`--favicon-image: url(…)`); null is the drawn one. */
export const faviconTraits = themeStore((get) => ({ image: cssUrl("--favicon-image", get("--favicon-image")) }));

function cssUrl(name: string, raw: string): string | null {
  if (raw === "") return null;
  const url = /^url\((["']?)(.+)\1\)$/.exec(raw)?.[2];
  if (url === undefined) throw new Error(`theme trait: ${name} is «${raw}», expected a url(…)`);
  return url;
}

export type FaviconSpec =
  /** Default: plain black rounded square (same rendering as the static favicon.svg). */
  | { kind: "plain" }
  /** Bucket/account pages: black upper-left half, entity color on the lower-right half. */
  | { kind: "diagonal"; color: string }
  | { kind: "triangle"; direction: "up" | "down" | "up-right"; color: string }
  /** Small square tucked into the top-right corner (wealth percentile). */
  | { kind: "corner-square"; color: string }
  /** Centered circle (settings). */
  | { kind: "circle"; color: string };

/** The expenses pages' icon (a red down-pointing triangle); the sidebar's «Gastos» row shows it too. */
export const EXPENSES_ROUTE = "/flows/expenses";
export const EXPENSES_FAVICON_SPEC = { kind: "triangle", direction: "down", color: "#ef4444" } as const satisfies FaviconSpec;

function overlayShape(spec: FaviconSpec): string {
  switch (spec.kind) {
    case "plain":
      return "";
    case "diagonal":
      return `<path d="M32 0 V32 H0 Z" fill="${spec.color}"/>`;
    case "triangle": {
      const points =
        spec.direction === "up"
          ? "M16 7 L26 25 L6 25 Z"
          : spec.direction === "down"
            ? "M6 7 L26 7 L16 25 Z"
            : "M25 7 L7 13 L19 25 Z";
      return `<path d="${points}" fill="${spec.color}"/>`;
    }
    case "corner-square":
      return `<rect x="18" y="5" width="9" height="9" rx="1.5" fill="${spec.color}"/>`;
    case "circle":
      return `<circle cx="16" cy="16" r="7.5" fill="${spec.color}"/>`;
  }
}

export function faviconSvg(spec: FaviconSpec): string {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">` +
    `<clipPath id="r"><rect width="32" height="32" rx="6"/></clipPath>` +
    `<g clip-path="url(#r)"><rect width="32" height="32" fill="#000000"/>${overlayShape(spec)}</g>` +
    `</svg>`
  );
}

let appliedHref: string | null = null;

/** Swap the document's icon link to the spec's data URI (no-op when unchanged). */
export function applyFavicon(spec: FaviconSpec, image: string | null): void {
  const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (!link) return;
  const href = image ?? `data:image/svg+xml,${encodeURIComponent(faviconSvg(spec))}`;
  if (href === appliedHref) return;
  appliedHref = href;
  link.type = image === null ? "image/svg+xml" : "image/x-icon";
  link.href = href;
}
