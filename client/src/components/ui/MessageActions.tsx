import type { ReactNode } from "react";
import { cn } from "../../cn";
import styles from "./MessageActions.module.css";

/** A message box's row of buttons, laid out by the theme (`--message-box-actions-*`). */
export function MessageActions({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cn(styles.actions, className)}>{children}</div>;
}
