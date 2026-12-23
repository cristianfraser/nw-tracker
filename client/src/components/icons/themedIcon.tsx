import type { ComponentType } from "react";
import { useIconSet } from "../ui/iconSet";
import type { IconProps } from "./iconProps";
import { PIXEL_FILLS, PIXEL_MARKS, SMALL_PIXEL_ART, type SmallPixelArtName } from "./smallPixelArt";

const INK = "var(--pixel-ink, currentColor)";

type Drawing = { size: number; paths: [key: string, fill: string, d: string][] };

/** One path a colour, a unit square a pixel. Throws on a drawing that is not square or uses an unknown letter. */
function toDrawing(name: string, rows: readonly string[]): Drawing {
  const cells = new Map<string, string>();
  rows.forEach((row, y) => {
    if (row.length !== rows.length) throw new Error(`pixel icon ${name}: row ${y} is ${row.length} wide, not ${rows.length}`);
    [...row].forEach((c, x) => {
      if (c !== ".") cells.set(c, `${cells.get(c) ?? ""}M${x} ${y}h1v1h-1z`);
    });
  });
  return {
    size: rows.length,
    paths: [...cells].map(([c, d]) => {
      if (c === "K") return [c, INK, d];
      // --pixel-fill / --pixel-mark: a selected or disabled control drops the fills and draws the
      // marks in its ink (the theme's rules).
      if (c in PIXEL_MARKS) return [c, `var(--pixel-mark, ${PIXEL_MARKS[c as keyof typeof PIXEL_MARKS]})`, d];
      if (c in PIXEL_FILLS) return [c, `var(--pixel-fill, ${PIXEL_FILLS[c as keyof typeof PIXEL_FILLS]})`, d];
      throw new Error(`pixel icon ${name}: unknown letter «${c}»`);
    }),
  };
}

const drawings = new Map<SmallPixelArtName, Drawing[]>();

/** The largest drawing that fits `box`; a box smaller than all of them takes the smallest. */
function drawingFor(name: SmallPixelArtName, box: number): Drawing {
  let all = drawings.get(name);
  if (!all) {
    all = SMALL_PIXEL_ART[name].map((rows) => toDrawing(name, rows)).sort((a, b) => b.size - a.size);
    drawings.set(name, all);
  }
  return all.find((d) => d.size <= box) ?? all[all.length - 1]!;
}

/**
 * The pixel drawing in a box of `size` px (centred on whole pixels), so the layout is the line
 * icon's. The box is set inline too: a module's CSS size would scale the pixels.
 */
export function PixelArtIcon({ name, size = 16, className, style, "aria-label": ariaLabel }: IconProps & { name: SmallPixelArtName }) {
  const art = drawingFor(name, size);
  const box = Math.max(size, art.size);
  const offset = Math.floor((box - art.size) / 2);
  return (
    <svg
      className={className}
      style={{ ...style, width: box, height: box, flex: "none" }}
      width={box}
      height={box}
      viewBox={`${-offset} ${-offset} ${box} ${box}`}
      shapeRendering="crispEdges"
      role={ariaLabel ? "img" : undefined}
      aria-label={ariaLabel}
      aria-hidden={ariaLabel ? undefined : true}
      focusable={false}
      data-pixel-icon={name}
    >
      {art.paths.map(([key, fill, d]) => (
        <path key={key} style={{ fill }} d={d} />
      ))}
    </svg>
  );
}

/** An icon that is its line drawing, or under `--icon-set: pixel` the pixel drawing `name`. */
export function themedIcon(Line: ComponentType<IconProps>, name: SmallPixelArtName) {
  return function ThemedIcon(props: IconProps) {
    return useIconSet() === "pixel" ? <PixelArtIcon {...props} name={name} /> : <Line {...props} />;
  };
}
