/**
 * The open / close chevron (points down: open); a closed state rotates it −90° in the caller's CSS
 * (a quarter turn of an 11 × 11 grid lands every cell on a pixel again). `ChevronIcon` is the plain
 * drawing (a picker's arrow); `DisclosureChevron` is the one that shows whether something is open,
 * marked `data-disclosure` so a theme can draw its own expander over it (the contract in
 * `styles/tokens.css`; the open state is read from `aria-expanded` on it or above it).
 */
import { ChevronPixelIcon } from "../icons/pixelIcons";
import type { PixelIconProps } from "../icons/pixelIcon";

export { ChevronPixelIcon as ChevronIcon };

export function DisclosureChevron(props: PixelIconProps) {
  return <ChevronPixelIcon {...props} data-disclosure="" />;
}
