import { useState, type ReactNode, type RefObject } from "react";
import { Dialog, Popover, type PopoverProps } from "react-aria-components";
import { cn } from "../../cn";
import styles from "./AnchoredPopover.module.css";

/**
 * A react-aria popover anchored to `triggerRef`, rendered inside the trigger's enclosing native
 * `<dialog>` when there is one: `ModalDrawer` opens with `showModal()`, which puts the dialog in the top
 * layer, so a popover portaled to `<body>` would sit underneath it.
 *
 * `interactive` (default) wraps the content in a react-aria `Dialog` (focus moves in, Escape and
 * an outside press close it) and grows in from its trigger and fades out (react-aria keeps it
 * mounted while its exit animation runs); `interactive={false}` is a non-modal hover card
 * (tooltips), opened tens of times while scanning, so it appears and goes at once.
 */
export function AnchoredPopover({
  triggerRef,
  isOpen,
  onOpenChange,
  ariaLabel,
  interactive = true,
  placement,
  className,
  children,
  onMouseEnter,
  onMouseLeave,
}: {
  triggerRef: RefObject<HTMLElement | null>;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  ariaLabel: string;
  interactive?: boolean;
  /** Default: below the trigger, aligned to its start or end, whichever side has room. */
  placement?: PopoverProps["placement"];
  className?: string;
  children: ReactNode;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
}) {
  // Where it opens is read once per opening (the trigger's side, its dialog) and kept through the
  // exit, so a closing popover does not jump, and a closed one never measures the page.
  const [opened, setOpened] = useState<Opened | null>(() => (isOpen ? openedAt(triggerRef, placement) : null));
  const [wasOpen, setWasOpen] = useState(isOpen);
  if (isOpen !== wasOpen) {
    setWasOpen(isOpen);
    if (isOpen) setOpened(openedAt(triggerRef, placement));
  }
  // A hover card unmounts at once; a click-opened popover stays for react-aria to run its exit.
  if (!isOpen && (!interactive || opened == null)) return null;
  const { container, placement: resolvedPlacement } = opened ?? openedAt(triggerRef, placement);
  return (
    <Popover
      triggerRef={triggerRef}
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      isNonModal={!interactive}
      placement={resolvedPlacement}
      offset={6}
      className={cn(styles.popover, interactive && styles.animated, className)}
      UNSTABLE_portalContainer={container}
      boundaryElement={container}
    >
      <div onMouseEnter={onMouseEnter} onMouseLeave={onMouseLeave}>
        {interactive ? (
          <Dialog aria-label={ariaLabel} className={styles.dialog}>
            {children}
          </Dialog>
        ) : (
          <div role="tooltip" aria-label={ariaLabel} className={styles.dialog}>
            {children}
          </div>
        )}
      </div>
    </Popover>
  );
}

type Opened = { container: Element | undefined; placement: PopoverProps["placement"] };

/** Inside a dialog the popover also stays within it: the dialog clips what overflows it. */
function openedAt(triggerRef: RefObject<HTMLElement | null>, placement: PopoverProps["placement"] | undefined): Opened {
  const container = triggerRef.current?.closest("dialog") ?? undefined;
  return { container, placement: placement ?? roomyBottomPlacement(triggerRef.current, container) };
}

/**
 * «bottom start» when the trigger sits in the left half of its container (the dialog, else the
 * viewport), «bottom end» in the right half — so the card opens toward the free side. react-aria's
 * own shift does not keep a popover inside a dialog boundary.
 */
function roomyBottomPlacement(
  trigger: HTMLElement | null,
  container: Element | undefined
): PopoverProps["placement"] {
  if (!trigger) return "bottom start";
  const t = trigger.getBoundingClientRect();
  const c = container?.getBoundingClientRect() ?? { left: 0, right: window.innerWidth };
  return t.left + t.width / 2 > (c.left + c.right) / 2 ? "bottom end" : "bottom start";
}
