import { Button } from "@crfrsr/ui";
import { forwardRef } from "react";
import styles from "./CloseButton.module.css";

/** The overlays' close ×: small and light (`ModalDrawer`, the notice toast); muted until hovered. */
export const CloseButton = forwardRef<
  HTMLButtonElement,
  { ariaLabel: string; onClick: () => void }
>(function CloseButton({ ariaLabel, onClick }, ref) {
  return (
    <Button
      variant="ghost"
      data-track="close"
      size="icon"
      ref={ref}
      className={styles.close}
      aria-label={ariaLabel}
      onClick={onClick}
    >
      ×
    </Button>
  );
});
