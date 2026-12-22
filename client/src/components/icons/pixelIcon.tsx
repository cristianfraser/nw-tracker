import type { CSSProperties } from "react";

export type PixelIconProps = { className?: string; style?: CSSProperties; "aria-label"?: string; "data-disclosure"?: "" };

/**
 * A pixel icon: `cells` is a path of unit squares on a `width` × `height` grid, drawn at exactly
 * that many pixels with hard edges, in currentColor. It has no size prop on purpose.
 */
export function pixelIcon(width: number, height: number, cells: string) {
  return function PixelIcon({ className, style, "aria-label": ariaLabel, "data-disclosure": disclosure }: PixelIconProps) {
    return (
      <svg
        className={className}
        style={style}
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        shapeRendering="crispEdges"
        fill="currentColor"
        role={ariaLabel ? "img" : undefined}
        aria-label={ariaLabel}
        aria-hidden={ariaLabel ? undefined : true}
        focusable={false}
        data-disclosure={disclosure}
      >
        <path d={cells} />
      </svg>
    );
  };
}

/** A pixel icon from its rows, one character a cell: `#` filled, `.` empty. Every row has the same length. */
export function pixelIconFromRows(rows: readonly string[]) {
  const cells = rows.flatMap((row, y) => [...row].map((c, x) => (c === "#" ? `M${x} ${y}h1v1h-1z` : ""))).join("");
  const first = rows[0];
  if (first === undefined) throw new Error("pixelIconFromRows: no rows");
  return pixelIcon(first.length, rows.length, cells);
}
