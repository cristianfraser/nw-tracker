import { useRef, type ReactNode } from "react";
import { cn } from "../../cn";
import { AnchoredPopover } from "./AnchoredPopover";
import { useHoverCard } from "./useHoverCard";
import styles from "./HoverPopover.module.css";

/**
 * A small trigger (an icon) whose detail card opens on hover — and on tap, since touch screens
 * have no hover. The card stays open while the pointer is over it, so its text can be selected.
 */
export function HoverPopover({
  trigger,
  ariaLabel,
  children,
  className,
}: {
  trigger: ReactNode;
  ariaLabel: string;
  children: ReactNode;
  className?: string;
}) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const { open, setOpen, schedule, cancel, toggle } = useHoverCard();

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={cn(styles.trigger, className)}
        aria-label={ariaLabel}
        aria-expanded={open}
        onMouseEnter={() => schedule(true)}
        onMouseLeave={() => schedule(false)}
        onFocus={() => schedule(true)}
        onBlur={() => schedule(false)}
        onClick={toggle}
      >
        {trigger}
      </button>
      <AnchoredPopover
        triggerRef={triggerRef}
        isOpen={open}
        onOpenChange={setOpen}
        ariaLabel={ariaLabel}
        interactive={false}
        placement="bottom"
        onMouseEnter={cancel}
        onMouseLeave={() => schedule(false)}
      >
        {children}
      </AnchoredPopover>
    </>
  );
}
