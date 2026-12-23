import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { AppMessageDto } from "../../types";
import { formatWhen } from "../../storedInstant";
import { loadableClass } from "../ui/Loadable";
import { OpenRow, OpenRows, StatusWord } from "../ui/OpenRows";
import { Button } from "@crfrsr/ui";
import styles from "./MessageList.module.css";

/** Messages shown before «Mostrar más…». */
const COLLAPSED_ROWS = 5;

function firstLine(body: string): string {
  return body.split(/\r?\n/, 1)[0] ?? "";
}

/**
 * A notification's state as its status word: a condition is open until it ends, then resolved; a
 * one-shot finding is a notice. A log line has none.
 */
function MessageStatus({ row }: { row: AppMessageDto }) {
  const { t } = useTranslation();
  if (row.kind !== "notification") return null;
  if (row.condition_key == null) return <StatusWord tone="active">{t("messages.status.notice")}</StatusWord>;
  if (row.resolved_at == null) return <StatusWord tone="bad">{t("messages.status.open")}</StatusWord>;
  return <StatusWord tone="ok">{t("messages.status.resolved")}</StatusWord>;
}

function MessageRow({ row, extra, statusExtra }: { row: AppMessageDto; extra: ReactNode; statusExtra: ReactNode }) {
  const { t } = useTranslation();
  // An unread notification's title is bold; an open one never says «unread», only when it was read.
  const isNew = row.kind === "notification" && !row.read_at;
  return (
    <OpenRow
      lead={formatWhen(row.created_at)}
      title={
        <>
          {row.title}
          {isNew ? <span className="visually-hidden">{` (${t("messages.new")})`}</span> : null}
        </>
      }
      titleStrong={isNew}
      status={
        row.kind === "notification" ? (
          <>
            <MessageStatus row={row} />
            {statusExtra}
          </>
        ) : undefined
      }
      first={firstLine(row.body)}
      // Open, the whole detail is right below: the first line would show twice.
      hideFirstWhenOpen
      copy={[
        formatWhen(row.created_at),
        row.title,
        row.kind !== "notification"
          ? null
          : t(row.condition_key == null ? "messages.status.notice" : row.resolved_at == null ? "messages.status.open" : "messages.status.resolved"),
        firstLine(row.body),
      ]}
    >
      <pre className={styles.pre}>{row.body}</pre>
      {row.resolved_at || row.read_at ? (
        <div className={styles.meta}>
          {row.resolved_at ? <span>{t("messages.resolvedAt", { when: formatWhen(row.resolved_at) })}</span> : null}
          {row.read_at ? <span>{t("messages.readAt", { when: formatWhen(row.read_at) })}</span> : null}
        </div>
      ) : null}
      {extra}
    </OpenRow>
  );
}

/**
 * App messages: one line per message — date, title, a notification's state (open, resolved, a
 * notice), the detail's first line — that opens into its whole detail. The rows are the shared
 * `OpenRows` (one rendering at every width), which the Activity panels use too. `extra` adds to a
 * message's opened detail (a link to the job that caused it).
 */
export function MessageList({
  rows,
  emptyLabel,
  showAll,
  extra,
  statusExtra,
  loading,
}: {
  rows: readonly AppMessageDto[];
  emptyLabel: string;
  /** Every row at once: no «Show more…» fold. */
  showAll?: boolean;
  extra?: (row: AppMessageDto) => ReactNode;
  /** A second status word beside a notification's own (the triage verdict of an open condition). */
  statusExtra?: (row: AppMessageDto) => ReactNode;
  loading?: boolean;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const hasHidden = !showAll && rows.length > COLLAPSED_ROWS;
  const shown = hasHidden && !expanded ? rows.slice(0, COLLAPSED_ROWS) : rows;
  return (
    <div className={loadableClass(loading)} aria-busy={loading || undefined}>
      <OpenRows leadInline empty={rows.length === 0 && !loading ? emptyLabel : undefined}>
        {shown.map((r) => (
          <MessageRow key={r.id} row={r} extra={extra?.(r) ?? null} statusExtra={statusExtra?.(r) ?? null} />
        ))}
      </OpenRows>
      {hasHidden ? (
        <Button variant="ghost" onClick={() => setExpanded((e) => !e)}>
          {expanded ? t("table.showLess") : t("table.showMore")}
        </Button>
      ) : null}
    </div>
  );
}
