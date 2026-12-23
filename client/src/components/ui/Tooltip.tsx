import {
  cloneElement,
  type ComponentProps,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type PointerEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
  type RefCallback,
} from "react";
import { OverlayArrow, Popover, type PopoverProps } from "react-aria-components";
import { cn } from "../../cn";
import { BELOW_POINTER_PX, tooltipTraits } from "../../tooltipTraits";
import { useHoverCard } from "./useHoverCard";
import styles from "./Tooltip.module.css";

/** The first tooltip's wait; once one is open (or just closed) the next opens at once. */
const TOOLTIP_DELAY_MS = 250;

/** Elements that take focus without a `tabIndex`. */
const NATIVELY_FOCUSABLE = new Set(["button", "a", "input", "select", "textarea", "summary"]);

/** Props the tooltip adds to its trigger; the trigger's own handlers still run first. */
type TriggerProps = {
  ref?: Ref<HTMLElement>;
  tabIndex?: number;
  onClick?: unknown;
  onPointerEnter?: (e: PointerEvent<HTMLElement>) => void;
  onPointerMove?: (e: PointerEvent<HTMLElement>) => void;
  onPointerLeave?: (e: PointerEvent<HTMLElement>) => void;
  onPointerUp?: (e: PointerEvent<HTMLElement>) => void;
  onPointerDown?: (e: PointerEvent<HTMLElement>) => void;
  onFocus?: (e: FocusEvent<HTMLElement>) => void;
  onBlur?: (e: FocusEvent<HTMLElement>) => void;
  onKeyDown?: (e: KeyboardEvent<HTMLElement>) => void;
  "aria-describedby"?: string;
};

/**
 * The app's tooltip: a small box with an arrow pointing at its trigger, above it by default
 * (react-aria flips it below when there is no room); under `--tooltip-placement: pointer` it opens
 * below the pointer instead (the trigger's left edge for focus or a tap) and `placement` is not
 * read. It wraps one element — a DOM element, or a
 * component that passes `ref` and the pointer, focus and key handlers on to one — and adds to it:
 *
 * - mouse hover opens it after a short wait (`delay`, 0 = at once); while one is open, or just
 *   closed, the next opens at once; the pointer can move onto the box (its text can be selected)
 *   and the box closes once the pointer has left both;
 * - keyboard focus opens it, and the trigger gets `aria-describedby` naming the box, so a screen
 *   reader reads it; a trigger that is not focusable by nature gets `tabIndex={0}`;
 * - a tap toggles it (touch screens have no hover), unless the trigger is a link, has its own
 *   `onClick` or sits inside a button or link (the tap does that); a tap elsewhere or Escape
 *   closes it.
 *
 * `content` is any node (empty → the child alone, no tooltip). Nothing in it can be clicked: a
 * card with controls is an `AnchoredPopover`. Inside a native `<dialog>` the box renders in the
 * dialog (the top layer would cover it otherwise).
 */
export function Tooltip({
  content,
  children,
  placement = "top",
  delay = TOOLTIP_DELAY_MS,
  focusable: makeFocusable = true,
  repeatsTrigger = false,
  className,
}: {
  content: ReactNode;
  children: ReactElement<TriggerProps>;
  placement?: PopoverProps["placement"];
  /** Ms before the first tooltip opens on hover; 0 opens at once. */
  delay?: number;
  /**
   * false: no `tabIndex` is added — for a trigger inside a button or link (focus can't nest),
   * whose own label must then say what the tooltip says. Hover and tap still open it.
   */
  focusable?: boolean;
  /**
   * true: the trigger already holds the content (visually hidden), so the box only shows it: it
   * names nothing and is hidden from a screen reader, which would read the text twice.
   */
  repeatsTrigger?: boolean;
  className?: string;
}) {
  const triggerRef = useRef<HTMLElement | null>(null);
  const boxRef = useRef<HTMLDivElement | null>(null);
  /** Set by a press, so the focus that press gives is not read as keyboard focus. */
  const pressed = useRef(false);
  /** The native `<dialog>` around the trigger, if any: the box renders in it (the top layer would cover it otherwise). */
  const [dialog, setDialog] = useState<Element | undefined>(undefined);
  const { open, setOpen, schedule, cancel, toggle } = useHoverCard({ openDelayMs: delay });
  const id = useId();
  const atPointer = tooltipTraits.use().placement === "pointer";
  /** The mouse's last place over the trigger; null once it has left (a focus or a tap opened the box). */
  const pointer = useRef<{ x: number; y: number } | null>(null);
  /** Under `--tooltip-placement: pointer`: the box's offsets from the trigger's bottom left corner. */
  const [shift, setShift] = useState({ offset: 2, crossOffset: 0 });
  useLayoutEffect(() => {
    if (!open || !atPointer) return;
    const rect = triggerRef.current?.getBoundingClientRect();
    const at = pointer.current;
    setShift(
      rect && at
        ? { offset: Math.max(2, at.y + BELOW_POINTER_PX - rect.bottom), crossOffset: at.x - rect.left }
        : { offset: 2, crossOffset: 0 }
    );
  }, [open, atPointer]);

  // A tap elsewhere, or Escape (focus may be anywhere), closes it.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: globalThis.PointerEvent) => {
      const target = e.target as Node | null;
      if (target && (triggerRef.current?.contains(target) || boxRef.current?.contains(target))) return;
      setOpen(false);
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, setOpen]);

  const empty = content == null || content === false || content === "";
  if (empty) return children;

  const own = children.props;
  const tag = typeof children.type === "string" ? children.type : null;
  const tapIsOwn = own.onClick != null || tag === "a";
  const focusable = own.tabIndex != null || (tag != null && NATIVELY_FOCUSABLE.has(tag)) || tag == null;
  const ownRef = own.ref;
  const setRef: RefCallback<HTMLElement> = (el) => {
    triggerRef.current = el;
    if (el) setDialog(el.closest("dialog") ?? undefined);
    assignRef(ownRef, el);
  };

  const trigger = cloneElement(children, {
    ref: setRef,
    ...(focusable || !makeFocusable ? {} : { tabIndex: 0 }),
    "aria-describedby": cn(own["aria-describedby"], open && !repeatsTrigger && id) || undefined,
    onPointerEnter: (e: PointerEvent<HTMLElement>) => {
      own.onPointerEnter?.(e);
      if (e.pointerType !== "mouse") return;
      pointer.current = { x: e.clientX, y: e.clientY };
      schedule(true);
    },
    onPointerMove: (e: PointerEvent<HTMLElement>) => {
      own.onPointerMove?.(e);
      if (e.pointerType === "mouse") pointer.current = { x: e.clientX, y: e.clientY };
    },
    onPointerLeave: (e: PointerEvent<HTMLElement>) => {
      own.onPointerLeave?.(e);
      if (e.pointerType !== "mouse") return;
      pointer.current = null;
      schedule(false);
    },
    onPointerDown: (e: PointerEvent<HTMLElement>) => {
      own.onPointerDown?.(e);
      pressed.current = true;
    },
    onPointerUp: (e: PointerEvent<HTMLElement>) => {
      own.onPointerUp?.(e);
      // A tap on a trigger inside a button or link is that control's (a row that opens).
      const el = e.currentTarget;
      const insideControl =
        el.closest("a[href]") != null || el.parentElement?.closest("button, [role=button]") != null;
      if (e.pointerType !== "mouse" && !tapIsOwn && !insideControl) toggle();
    },
    onFocus: (e: FocusEvent<HTMLElement>) => {
      own.onFocus?.(e);
      // Keyboard (or programmatic) focus only: a press focuses too, and hover / its pointer-up
      // decide for it.
      if (pressed.current) {
        pressed.current = false;
        return;
      }
      cancel();
      setOpen(true);
    },
    onBlur: (e: FocusEvent<HTMLElement>) => {
      own.onBlur?.(e);
      pressed.current = false;
      schedule(false);
    },
  });

  return (
    <>
      {trigger}
      {open ? (
        <Popover
          triggerRef={triggerRef}
          isOpen
          onOpenChange={setOpen}
          isNonModal
          placement={atPointer ? "bottom start" : placement}
          offset={atPointer ? shift.offset : 8}
          crossOffset={atPointer ? shift.crossOffset : 0}
          containerPadding={8}
          className={cn(styles.tooltip, className)}
          UNSTABLE_portalContainer={dialog}
        >
          <OverlayArrow className={styles.arrow}>
            <svg width={14} height={8} viewBox="-1 0 14 8" aria-hidden>
              <path className={styles.edge} d="M0 0 L6 7 L12 0" />
              <path d="M0 0 L6 7 L12 0 Z" />
            </svg>
          </OverlayArrow>
          <div
            ref={boxRef}
            id={id}
            {...(repeatsTrigger ? { "aria-hidden": true } : { role: "tooltip" })}
            className={styles.body}
            onPointerEnter={(e) => {
              if (e.pointerType === "mouse") cancel();
            }}
            onPointerLeave={(e) => {
              if (e.pointerType === "mouse") schedule(false);
            }}
          >
            {content}
          </div>
        </Popover>
      ) : null}
    </>
  );
}

/** Hands the trigger's element to the child's own ref too. */
function assignRef(ref: Ref<HTMLElement> | undefined, el: HTMLElement | null): void {
  if (typeof ref === "function") ref(el);
  else if (ref) ref.current = el;
}

/**
 * A bare icon button to put under a `Tooltip` (an ⓘ, a dot, a tick): muted until pointed at, a
 * help cursor, no action of its own, so a tap opens the tooltip.
 */
export function TooltipIconButton({ className, ...rest }: ComponentProps<"button">) {
  return <button type="button" className={cn(styles.iconTrigger, className)} {...rest} />;
}
