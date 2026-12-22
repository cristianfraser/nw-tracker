import {
  useEffect,
  useId,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { cn } from "../../cn";
import styles from "./ModalDrawer.module.css";
import { Button } from "@crfrsr/ui";
import { CloseButton } from "./CloseButton";
import { HeadingLink } from "./HeadingLink";
import { useIsNarrowViewport } from "../../useIsNarrowViewport";
import { clampDragOffset, TITLE_FLASH_BLINKS, TITLE_FLASH_MS, useModalBehaviour, type Offset } from "./modalBehaviour";

export type ModalTitleNav = {
  /** Go to the older period; null = already at oldest (button disabled). */
  onPrev: (() => void) | null;
  /** Go to the newer period; null = already at newest (button disabled). */
  onNext: (() => void) | null;
  prevAriaLabel: string;
  nextAriaLabel: string;
};

/**
 * How it shows: `responsive` (default) is a centred modal from 880 and a drawer from `side` below
 * it; `modal` is always the centred modal; `drawer` always the drawer.
 */
export type ModalDrawerPresentation = "responsive" | "modal" | "drawer";

/** The edge a drawer comes from (the bottom by default: a sheet). */
export type ModalDrawerSide = "bottom" | "left" | "right";

type CommonProps = {
  open: boolean;
  onClose: () => void;
  presentation?: ModalDrawerPresentation;
  side?: ModalDrawerSide;
  children: ReactNode;
  className?: string;
};

type TitledProps = CommonProps & {
  title: string;
  /** The page the title opens (as a `HeadingLink`); following it closes the dialog. */
  titleTo?: string;
  subtitle?: ReactNode;
  /** Pinned below the scrollable body (e.g. bulk actions). */
  footer?: ReactNode;
  /** Layered on the scrollable body (e.g. a document viewer that fills a tall dialog). */
  bodyClassName?: string;
  closeAriaLabel?: string;
  /** Prev/next period chevrons flanking the title (period-detail modals). */
  titleNav?: ModalTitleNav;
  ariaLabel?: never;
};

/** No header, body or footer: the children are the whole dialog (the phone's nav drawer). */
type BareProps = CommonProps & {
  ariaLabel: string;
  title?: never;
};

export type ModalDrawerProps = TitledProps | BareProps;

/**
 * Opens it, first measuring how much wider locking the page's scroll made the page: the padding
 * that holds it still (ModalDrawer.module.css). One already open has locked it, and set it.
 */
function showModalInPlace(el: HTMLDialogElement) {
  const root = document.documentElement;
  if (document.querySelector("dialog:modal")) {
    el.showModal();
    return;
  }
  root.style.removeProperty("--modal-scroll-gap");
  const width = root.clientWidth;
  el.showModal();
  root.style.setProperty("--modal-scroll-gap", `${root.clientWidth - width}px`);
}

/**
 * The app's one overlay: a native `<dialog>` opened with `showModal()`, so focus stays inside,
 * Escape and a backdrop tap close it and the page behind is inert, under one backdrop (a dim and a
 * small blur, fading in and out). It shows as a centred modal or as a drawer from an edge
 * (`presentation`, `side`); `data-form` on the element is the form it takes now. A theme may have a
 * titled dialog swallow the backdrop click and flash its title bar instead, and have the centred
 * modal dragged by it (`modalBehaviour.ts`).
 */
export function ModalDrawer(props: ModalDrawerProps) {
  const { open, onClose, presentation = "responsive", side = "bottom", children, className } = props;
  const narrow = useIsNarrowViewport();
  const form = presentation === "responsive" ? (narrow ? "drawer" : "modal") : presentation;
  const titleId = useId();
  const ref = useRef<HTMLDialogElement>(null);
  /** The press that began on the backdrop (the `<dialog>` itself), if the current one did. */
  const pressStartedOnBackdrop = useRef(false);
  const behaviour = useModalBehaviour();
  const titled = props.title != null;
  const flash = useTitleFlash(open);
  const drag = useTitleDrag(ref, behaviour.drag === "titlebar" && titled && form === "modal" && !narrow, open);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) {
      showModalInPlace(el);
      // Start on the dialog itself, not its first focusable element (a linked title, the ×): nothing
      // shows a focus ring until Tab, and Escape closes it as before.
      el.focus();
    } else if (!open && el.open) {
      el.close();
    }
  }, [open]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onDialogClose = () => onClose();
    el.addEventListener("close", onDialogClose);
    return () => el.removeEventListener("close", onDialogClose);
  }, [onClose]);

  return (
    // The backdrop click is a pointer convenience: Escape and the close button close the dialog by keyboard.
    // react-doctor-disable-next-line react-doctor/no-noninteractive-element-interactions
    <dialog
      ref={ref}
      aria-labelledby={props.title != null ? titleId : undefined}
      aria-label={props.title != null ? undefined : props.ariaLabel}
      tabIndex={-1}
      data-form={form}
      data-side={form === "drawer" ? side : undefined}
      className={cn(styles.dialog, className)}
      onCancel={(e) => {
        e.preventDefault();
        ref.current?.close();
      }}
      // Close on a backdrop click only when the press also began there. A click whose target is
      // the dialog can come from elsewhere: a react-aria popover's underlay (rendered inside the
      // dialog) unmounts on pointerdown, so the click lands on the dialog; a text selection
      // dragged out of the content ends on the backdrop.
      onPointerDown={(e) => {
        pressStartedOnBackdrop.current = e.target === ref.current;
      }}
      onClick={(e) => {
        const startedOnBackdrop = pressStartedOnBackdrop.current;
        pressStartedOnBackdrop.current = false;
        if (!startedOnBackdrop || e.target !== ref.current) return;
        // A dialog with no title bar (the nav drawer) has nothing to flash: it closes.
        if (behaviour.outsideClick === "flash" && titled) flash.start();
        else ref.current.close();
      }}
    >
      {props.title != null ? (
        <Titled {...props} titleId={titleId} dialogRef={ref} flashed={flash.on} dragHandlers={drag} />
      ) : (
        children
      )}
    </dialog>
  );
}

/** The title bar's blink: inactive and active by turns, one short burst. */
function useTitleFlash(open: boolean) {
  /** Changes of state still to come; odd = inactive now. */
  const [left, setLeft] = useState(0);
  useEffect(() => {
    if (left === 0) return;
    const timer = window.setTimeout(() => setLeft(left - 1), TITLE_FLASH_MS);
    return () => window.clearTimeout(timer);
  }, [left]);
  useEffect(() => {
    if (!open) setLeft(0);
  }, [open]);
  return { on: left % 2 === 1, start: () => setLeft((n) => (n === 0 ? 2 * TITLE_FLASH_BLINKS - 1 : n)) };
}

type DragHandlers = {
  onPointerDown: (e: ReactPointerEvent<HTMLElement>) => void;
  onPointerMove: (e: ReactPointerEvent<HTMLElement>) => void;
  onLostPointerCapture: () => void;
};

/**
 * Moves the dialog by its title bar (`translate`, so its own transform and centring are left
 * alone), back at the centre on each open. Null when it does not move. The keyboard has nothing to
 * do here: focus, Escape and the × are as they were.
 */
function useTitleDrag(ref: RefObject<HTMLDialogElement | null>, enabled: boolean, open: boolean): DragHandlers | null {
  const offset = useRef<Offset>({ x: 0, y: 0 });
  const grab = useRef<{ x: number; y: number; from: Offset } | null>(null);
  const moveTo = useRef((wanted: Offset) => {
    const el = ref.current;
    const header = el?.querySelector("header");
    if (!el || !header) return;
    const box = el.getBoundingClientRect();
    offset.current = clampDragOffset(
      wanted,
      { left: box.left - offset.current.x, top: box.top - offset.current.y, width: box.width },
      header.getBoundingClientRect().bottom - box.top,
      { width: window.innerWidth, height: window.innerHeight }
    );
    el.style.translate = `${offset.current.x}px ${offset.current.y}px`;
  }).current;

  useEffect(() => {
    const el = ref.current;
    if (!el || !enabled || !open) return;
    offset.current = { x: 0, y: 0 };
    // A moved dialog stays reachable when the window or its own content changes size.
    const keepInView = () => {
      if (offset.current.x !== 0 || offset.current.y !== 0) moveTo(offset.current);
    };
    window.addEventListener("resize", keepInView);
    const resized = new ResizeObserver(keepInView);
    resized.observe(el);
    return () => {
      window.removeEventListener("resize", keepInView);
      resized.disconnect();
      el.style.translate = "";
      grab.current = null;
    };
  }, [ref, enabled, open, moveTo]);

  if (!enabled) return null;
  return {
    onPointerDown: (e) => {
      if (e.button !== 0 || (e.target as Element).closest("button, a, input, select, textarea")) return;
      // No text selection while dragging.
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      grab.current = { x: e.clientX, y: e.clientY, from: offset.current };
    },
    onPointerMove: (e) => {
      const g = grab.current;
      if (g) moveTo({ x: g.from.x + e.clientX - g.x, y: g.from.y + e.clientY - g.y });
    },
    onLostPointerCapture: () => {
      grab.current = null;
    },
  };
}

function Titled({
  title,
  titleTo,
  subtitle,
  footer,
  bodyClassName,
  closeAriaLabel = "Close",
  titleNav,
  children,
  titleId,
  dialogRef,
  flashed,
  dragHandlers,
}: TitledProps & {
  titleId: string;
  dialogRef: RefObject<HTMLDialogElement | null>;
  flashed: boolean;
  dragHandlers: DragHandlers | null;
}) {
  const prevBtnRef = useRef<HTMLButtonElement>(null);
  const nextBtnRef = useRef<HTMLButtonElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const lastNavClick = useRef<"prev" | "next" | null>(null);

  // A chevron that disables under focus would drop focus to <body>; hand it to the
  // opposite chevron (or close) instead so keyboard browsing keeps flowing.
  useEffect(() => {
    if (!titleNav || !lastNavClick.current) return;
    if (lastNavClick.current === "prev" && !titleNav.onPrev) {
      (titleNav.onNext ? nextBtnRef : closeBtnRef).current?.focus();
    } else if (lastNavClick.current === "next" && !titleNav.onNext) {
      (titleNav.onPrev ? prevBtnRef : closeBtnRef).current?.focus();
    }
    lastNavClick.current = null;
  }, [titleNav]);

  const heading = (
    <h2 id={titleId} className={styles.title} aria-live={titleNav ? "polite" : undefined}>
      {titleTo ? (
        <HeadingLink to={titleTo} onClick={() => dialogRef.current?.close()}>
          {title}
        </HeadingLink>
      ) : (
        title
      )}
    </h2>
  );

  return (
    <>
      <header
        className={styles.header}
        data-title-flash={flashed ? "" : undefined}
        data-title-drag={dragHandlers ? "" : undefined}
        {...dragHandlers}
      >
        <div>
          {titleNav ? (
            <div className={styles.titleRow}>
              <Button variant="outline" size="icon"
                ref={prevBtnRef}
                aria-label={titleNav.prevAriaLabel}
                disabled={!titleNav.onPrev}
                onClick={() => {
                  lastNavClick.current = "prev";
                  titleNav.onPrev?.();
                }}
              >
                ‹
              </Button>
              {heading}
              <Button variant="outline" size="icon"
                ref={nextBtnRef}
                aria-label={titleNav.nextAriaLabel}
                disabled={!titleNav.onNext}
                onClick={() => {
                  lastNavClick.current = "next";
                  titleNav.onNext?.();
                }}
              >
                ›
              </Button>
            </div>
          ) : (
            heading
          )}
          {subtitle ? <p className={styles.subtitle}>{subtitle}</p> : null}
        </div>
        <CloseButton ref={closeBtnRef} ariaLabel={closeAriaLabel} onClick={() => dialogRef.current?.close()} />
      </header>
      <div className={cn(styles.body, bodyClassName)}>{children}</div>
      {footer ? <footer className={styles.footer}>{footer}</footer> : null}
    </>
  );
}
