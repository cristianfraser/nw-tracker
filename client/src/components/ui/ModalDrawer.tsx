import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useNavigate } from "react-router-dom";
import { cn } from "../../cn";
import styles from "./ModalDrawer.module.css";
import { Button } from "@crfrsr/ui";
import { MessageContent, type DialogIconKind } from "./DialogIcon";
import { CloseButton } from "./CloseButton";
import { HeadingLink } from "./HeadingLink";
import { useIsNarrowViewport } from "../../useIsNarrowViewport";
import { prefersReducedMotion } from "../../reducedMotion";
import { mayFlashScreen, TITLE_FLASH_BLINKS, TITLE_FLASH_MS, useModalBehaviour } from "./modalBehaviour";
import { useTitleDrag, type DragHandlers } from "./useTitleDrag";
import { playDialogClosedByApp, playDialogOpened, playUiSound } from "../../uiSounds";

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
  /**
   * The page the window is about; going there closes the dialog. The title is a `HeadingLink` to it,
   * or (`--window-title: plain`) plain text with a button under the bar, captioned `openLabel`.
   */
  titleLink?: { to: string; openLabel: string };
  /** A window about one thing: `--window-title: plain` draws `--window-title-icon` before its caption. */
  windowIcon?: boolean;
  subtitle?: ReactNode;
  /** Pinned below the scrollable body (e.g. bulk actions). */
  footer?: ReactNode;
  /** Layered on the scrollable body (e.g. a document viewer that fills a tall dialog). */
  bodyClassName?: string;
  /** A message box icon at the left of the body; its buttons belong in `footer`, under both. */
  icon?: DialogIconKind;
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
 * titled dialog swallow the backdrop click and flash its title bar (and the whole screen, the
 * dialog too, once) instead, have the centred modal dragged by it, keep the title bar to the
 * caption and ×, and show a `responsive` one as a centred window on a phone too
 * (`modalBehaviour.ts`).
 */
export function ModalDrawer(props: ModalDrawerProps) {
  const { open, onClose, presentation = "responsive", side = "bottom", children, className } = props;
  const narrow = useIsNarrowViewport();
  const behaviour = useModalBehaviour();
  const phoneWindow = narrow && behaviour.phoneDialog === "window";
  const form = presentation === "responsive" ? (narrow && !phoneWindow ? "drawer" : "modal") : presentation;
  const titleId = useId();
  const ref = useRef<HTMLDialogElement>(null);
  /** The press that began on the backdrop (the `<dialog>` itself), if the current one did. */
  const pressStartedOnBackdrop = useRef(false);
  const titled = props.title != null;
  const flash = useTitleFlash(open);
  const screenFlash = useScreenFlash(open);
  const drag = useTitleDrag(ref, behaviour.drag === "titlebar" && titled && form === "modal" && (!narrow || phoneWindow), open);

  /** One closing sound per opening, whichever path closes it. */
  const closeHeard = useRef(false);
  const hearClose = useCallback((byUser = false) => {
    if (closeHeard.current) return;
    closeHeard.current = true;
    if (byUser) playUiSound("dialog-close");
    else playDialogClosedByApp();
  }, []);
  // The ×, Escape, the backdrop and the title's link: heard here, in the input's own handler
  // (the `close` event comes a task later).
  const dismiss = () => {
    const el = ref.current;
    if (!el?.open) return;
    hearClose(true);
    el.close();
  };
  // Leaving for the title's page: a link was heard as a link, a button's click yields to the close.
  const leave = () => {
    const el = ref.current;
    if (!el?.open) return;
    hearClose();
    el.close();
  };

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) {
      closeHeard.current = false;
      // Before `showModal`, whose layout of the whole page would hold the sound back.
      playDialogOpened();
      showModalInPlace(el);
      // Start on the dialog itself, not its first focusable element (a linked title, the ×): nothing
      // shows a focus ring until Tab, and Escape closes it as before.
      el.focus();
    } else if (!open && el.open) {
      hearClose();
      el.close();
    }
  }, [open, hearClose]);

  // A dialog taken off the page while open never fires `close`. StrictMode's extra cleanup runs
  // with it still on the page.
  useEffect(() => {
    const el = ref.current;
    return () => {
      if (el?.open && !el.isConnected) hearClose();
    };
  }, [hearClose]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onDialogClose = () => {
      hearClose();
      onClose();
    };
    el.addEventListener("close", onDialogClose);
    return () => el.removeEventListener("close", onDialogClose);
  }, [onClose, hearClose]);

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
      data-phone-window={phoneWindow && form === "modal" ? "" : undefined}
      data-track-section="dialog"
      className={cn(styles.dialog, className)}
      onCancel={(e) => {
        e.preventDefault();
        dismiss();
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
        if (behaviour.outsideClick === "flash" && titled) {
          playUiSound("dialog-refused");
          flash.start();
          screenFlash.start();
        } else {
          dismiss();
        }
      }}
    >
      {props.title != null ? (
        <Titled
          {...props}
          titleId={titleId}
          captionOnly={behaviour.titleBar === "caption"}
          plainTitle={behaviour.windowTitle === "plain"}
          onDismiss={dismiss}
          onLeave={leave}
          flashed={flash.on}
          dragHandlers={drag}
        />
      ) : (
        children
      )}
      {/* In the top layer as a popover, over the dialog whatever moves or clips it. */}
      {screenFlash.on ? <div popover="manual" aria-hidden="true" className={styles.flash} ref={showInTopLayer} /> : null}
    </dialog>
  );
}

function showInTopLayer(el: HTMLDivElement | null): void {
  el?.showPopover();
}

/** When the screen last flashed, over every dialog: closing one and opening another resets nothing. */
let lastScreenFlashAt: number | null = null;

/** One beat of the whole screen, with the title's first blink; none under reduced motion. */
function useScreenFlash(open: boolean) {
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (!on) return;
    const timer = window.setTimeout(() => setOn(false), TITLE_FLASH_MS);
    return () => window.clearTimeout(timer);
  }, [on]);
  useEffect(() => {
    if (!open) setOn(false);
  }, [open]);
  const start = () => {
    const now = performance.now();
    if (prefersReducedMotion() || !mayFlashScreen(now, lastScreenFlashAt)) return;
    lastScreenFlashAt = now;
    setOn(true);
  };
  return { on, start };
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

/** The plain title's way to the page: sounds and closes as any button of the dialog does. */
function OpenPageButton({ to, label, onLeave }: { to: string; label: string; onLeave: () => void }) {
  const navigate = useNavigate();
  return (
    <Button
      variant="secondary"
      size="sm"
      data-track="dialog-open-page"
      onClick={() => {
        onLeave();
        navigate(to);
      }}
    >
      {label}
    </Button>
  );
}

function Titled({
  title,
  titleLink,
  windowIcon,
  subtitle,
  footer,
  bodyClassName,
  closeAriaLabel = "Close",
  titleNav,
  icon,
  children,
  titleId,
  onDismiss,
  onLeave,
  flashed,
  dragHandlers,
  captionOnly,
  plainTitle,
}: TitledProps & {
  titleId: string;
  captionOnly: boolean;
  plainTitle: boolean;
  onDismiss: () => void;
  onLeave: () => void;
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
      {titleLink && !plainTitle ? (
        <HeadingLink to={titleLink.to} onClick={onLeave}>
          {title}
        </HeadingLink>
      ) : (
        title
      )}
    </h2>
  );

  /** Previous / next: chevrons round the caption, or named buttons in a row of the window's body. */
  const step = (which: "prev" | "next") => {
    if (!titleNav) return null;
    const go = which === "prev" ? titleNav.onPrev : titleNav.onNext;
    const label = which === "prev" ? titleNav.prevAriaLabel : titleNav.nextAriaLabel;
    return (
      <Button variant="outline" size={captionOnly ? "md" : "icon"}
        ref={which === "prev" ? prevBtnRef : nextBtnRef}
        data-track={which}
        aria-label={captionOnly ? undefined : label}
        disabled={!go}
        onClick={() => {
          lastNavClick.current = which;
          go?.();
        }}
      >
        {captionOnly ? label : which === "prev" ? "‹" : "›"}
      </Button>
    );
  };

  const nav = titleNav ? (
    <div className={styles.titleRow}>
      {step("prev")}
      {captionOnly ? null : heading}
      {step("next")}
    </div>
  ) : null;
  const sub = subtitle ? <p className={styles.subtitle}>{subtitle}</p> : null;
  const opener =
    titleLink && plainTitle ? <OpenPageButton to={titleLink.to} label={titleLink.openLabel} onLeave={onLeave} /> : null;
  const icon16 = plainTitle && captionOnly && windowIcon;
  /** Under a caption-only bar: the chevrons, then the subtitle with the page's button at its right. */
  const below = !captionOnly ? (
    opener
  ) : nav || sub || opener ? (
    <>
      {nav}
      {opener ? (
        <div className={styles.openRow}>
          {sub}
          {opener}
        </div>
      ) : (
        sub
      )}
    </>
  ) : null;

  return (
    <>
      <header
        className={styles.header}
        data-title-flash={flashed ? "" : undefined}
        data-title-drag={dragHandlers ? "" : undefined}
        data-caption-only={captionOnly ? "" : undefined}
        data-window-icon={icon16 ? "" : undefined}
        {...dragHandlers}
      >
        <div>
          {icon16 ? <span className={styles.windowIcon} aria-hidden="true" /> : null}
          {captionOnly ? (
            heading
          ) : (
            <>
              {nav ?? heading}
              {sub}
            </>
          )}
        </div>
        <CloseButton ref={closeBtnRef} ariaLabel={closeAriaLabel} onClick={onDismiss} />
      </header>
      {below ? <div className={styles.underTitle}>{below}</div> : null}
      <div className={cn(styles.body, bodyClassName)}>
        <MessageContent icon={icon}>{children}</MessageContent>
      </div>
      {footer ? <footer className={styles.footer}>{footer}</footer> : null}
    </>
  );
}
