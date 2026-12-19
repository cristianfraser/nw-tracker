import { useEffect, useId, useRef, type ReactNode } from "react";
import { cn } from "../../cn";
import styles from "./Modal.module.css";
import { Button } from "@crfrsr/ui";
import { CloseButton } from "./CloseButton";
import { HeadingLink } from "./HeadingLink";

export type ModalTitleNav = {
  /** Go to the older period; null = already at oldest (button disabled). */
  onPrev: (() => void) | null;
  /** Go to the newer period; null = already at newest (button disabled). */
  onNext: (() => void) | null;
  prevAriaLabel: string;
  nextAriaLabel: string;
};

export type ModalProps = {
  open: boolean;
  onClose: () => void;
  title: string;
  /** The page the title opens (as a `HeadingLink`); following it closes the dialog. */
  titleTo?: string;
  subtitle?: ReactNode;
  children: ReactNode;
  /** Pinned below the scrollable body (e.g. bulk actions). */
  footer?: ReactNode;
  className?: string;
  /** Layered on the scrollable body (e.g. a document viewer that fills a tall dialog). */
  bodyClassName?: string;
  closeAriaLabel?: string;
  /** Prev/next period chevrons flanking the title (period-detail modals). */
  titleNav?: ModalTitleNav;
};

/** Modal dialog using the native HTML dialog element (`showModal` / `close`). */
export function Modal({
  open,
  onClose,
  title,
  titleTo,
  subtitle,
  children,
  footer,
  className,
  bodyClassName,
  closeAriaLabel = "Close",
  titleNav,
}: ModalProps) {
  const titleId = useId();
  const ref = useRef<HTMLDialogElement>(null);
  const prevBtnRef = useRef<HTMLButtonElement>(null);
  const nextBtnRef = useRef<HTMLButtonElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const lastNavClick = useRef<"prev" | "next" | null>(null);
  /** The press that began on the backdrop (the `<dialog>` itself), if the current one did. */
  const pressStartedOnBackdrop = useRef(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) {
      el.showModal();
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
        <HeadingLink to={titleTo} onClick={() => ref.current?.close()}>
          {title}
        </HeadingLink>
      ) : (
        title
      )}
    </h2>
  );

  return (
    // The backdrop click is a pointer convenience: Escape and the close button close the dialog by keyboard.
    // react-doctor-disable-next-line react-doctor/no-noninteractive-element-interactions
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      tabIndex={-1}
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
        if (startedOnBackdrop && e.target === ref.current) ref.current.close();
      }}
    >
      <header className={styles.header}>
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
        <CloseButton ref={closeBtnRef} ariaLabel={closeAriaLabel} onClick={() => ref.current?.close()} />
      </header>
      <div className={cn(styles.body, bodyClassName)}>{children}</div>
      {footer ? <footer className={styles.footer}>{footer}</footer> : null}
    </dialog>
  );
}
