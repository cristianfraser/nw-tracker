import type { MouseEvent } from "react";
import { Link } from "react-router-dom";
import { cn } from "../../cn";
import { mutedPillBackgroundRgb, parseRgbTriplet, tintedTextOnRgb } from "../../chartColors";
import { Pill } from "../ui/Pill";
import { OffHoursMarked, type OffHoursPrice } from "../offHours/OffHoursMark";

type Props = {
  label: string;
  /** When set, the label is a client-side link (e.g. nav child on a group page). */
  titleTo?: string;
  /**
   * The bucket's own colour (`color_rgb` of its nav node, as `r,g,b`): the title is then a pill in
   * that colour (muted: `mutedPillBackgroundRgb`), the same pill the expense categories use. No
   * colour = plain text.
   */
  colorRgb?: string | null;
  /**
   * The card opens its sheet (`useCardSheet`): a plain click on the label opens it — the card's one
   * meaning, with the page reached from the sheet. With `titleTo` the label stays a link to the
   * page, so a modified or middle click (a new tab) still goes there; without, it is a button.
   */
  onOpen?: () => void;
  /** The card's value is priced by an off-hours trade: its session icon after the label. */
  offHours?: OffHoursPrice | null;
};

/** A plain primary click: no modifier asking the browser for a new tab or window. */
function isPlainClick(e: MouseEvent): boolean {
  return e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
}

/** Card title row — the label (and an off-hours session icon); the Δ lives in the metric rows. */
export function DashboardCardTitleRow({ label, titleTo, colorRgb, onOpen, offHours = null }: Props) {
  const rgb = parseRgbTriplet(colorRgb);
  const text = rgb ? (
    <Pill
      size="small"
      uppercase={false}
      // The card title uppercases its text; the pill keeps the label as written.
      style={{ textTransform: "none" }}
      label={label}
      backgroundColor={mutedPillBackgroundRgb(rgb)}
      textColor={tintedTextOnRgb(rgb)}
    />
  ) : (
    label
  );
  const labelNode = onOpen && titleTo ? (
    <Link
      to={titleTo}
      aria-haspopup="dialog"
      onClick={(e) => {
        if (!isPlainClick(e)) return;
        e.preventDefault();
        onOpen();
      }}
    >
      {text}
    </Link>
  ) : onOpen ? (
    <button type="button" className="card-title-row__button" data-track="card-title" aria-haspopup="dialog" onClick={onOpen}>
      {text}
    </button>
  ) : titleTo ? (
    <Link to={titleTo}>{text}</Link>
  ) : (
    text
  );
  return (
    <div className={cn("card-title-row title-container")}>
      <span className="title card-title-row__label">{labelNode}</span>
      {/* Beside the label, outside its truncating box (the label's link is a block). */}
      <OffHoursMarked price={offHours} placement="inline" size={12} markClassName="card-title-row__off-hours">
        {null}
      </OffHoursMarked>
    </div>
  );
}
