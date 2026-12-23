import { Children, type ReactNode } from "react";
import { oneOf, themeStore, type TraitReader } from "../../themeTraits";
import { cn } from "../../cn";
import styles from "./MessageActions.module.css";

export type DialogButtonOrder = "cancel-first" | "ok-first";
const buttonOrder = themeStore((get: TraitReader): DialogButtonOrder =>
  oneOf("--dialog-button-order", get("--dialog-button-order"), ["cancel-first", "ok-first"])
);
export const useDialogButtonOrder = buttonOrder.use;

/**
 * A message box's row of buttons, laid out by the theme (`--message-box-actions-*`).
 * Call sites write Cancel first; a theme with OK first (`--dialog-button-order`) gets them reversed,
 * in the document too, so Tab goes the way they read.
 */
export function MessageActions({ className, children }: { className?: string; children: ReactNode }) {
  const okFirst = useDialogButtonOrder() === "ok-first";
  return <div className={cn(styles.actions, className)}>{okFirst ? Children.toArray(children).reverse() : children}</div>;
}
