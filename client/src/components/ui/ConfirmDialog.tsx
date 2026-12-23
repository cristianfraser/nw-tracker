import { useEffect, useRef } from "react";
import { ModalDrawer } from "./ModalDrawer";
import { useMessageBoxStyle } from "./messageBox";
import { MessageActions } from "./MessageActions";
import styles from "./ConfirmDialog.module.css";
import { Button } from "@crfrsr/ui";
import { MessageContent, type DialogIconKind } from "./DialogIcon";

export type ConfirmDialogProps = {
  open: boolean;
  title: string;
  message: string;
  /** A message box icon beside the text; a destructive confirm says `warning`. */
  icon?: DialogIconKind;
  confirmLabel: string;
  cancelLabel: string;
  confirmDisabled?: boolean;
  /** A failed confirm's message, shown in the dialog above the buttons. */
  error?: string | null;
  onConfirm: () => void;
  onCancel: () => void;
};

export function ConfirmDialog({
  open,
  title,
  message,
  icon,
  confirmLabel,
  cancelLabel,
  confirmDisabled = false,
  error = null,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  // A message box opens on its default button, so Enter answers it (after the dialog's own open).
  const boxed = useMessageBoxStyle() === "app";
  const confirmRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (open && boxed) confirmRef.current?.focus();
  }, [open, boxed]);
  return (
    <ModalDrawer open={open} onClose={onCancel} title={title} closeAriaLabel={cancelLabel}>
      {icon == null ? (
        <p className={styles.message}>{message}</p>
      ) : (
        <div className={styles.withIcon}>
          <MessageContent icon={icon}>
            <p className={styles.message}>{message}</p>
          </MessageContent>
        </div>
      )}
      {error ? <p className="error" role="alert">{error}</p> : null}
      <MessageActions>
        <Button variant="secondary" size="sm" onClick={onCancel}>
          {cancelLabel}
        </Button>
        <Button ref={confirmRef} variant="danger" size="sm"
          data-default=""
          disabled={confirmDisabled}
          onClick={onConfirm}
        >
          {confirmLabel}
        </Button>
      </MessageActions>
    </ModalDrawer>
  );
}
