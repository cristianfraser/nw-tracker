import { useCallback, useEffect, useRef, useState, type ChangeEvent } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@crfrsr/ui";
import type {
  GroceryReceiptImportStart,
  GroceryReceiptPhoto,
  GroceryReceiptPhotosPayload,
} from "nw-tracker-contracts/groceryReceiptUploads";
import { api } from "../../api";
import { cn } from "../../cn";
import { formatReceiptPesos } from "../../formatNative";
import { PageGridTile } from "../layout/PageGridTile";
import { Pill } from "../ui/Pill";
import { ColumnTable, type TableColumn } from "../ui/ColumnTable";
import styles from "../../pages/GroceriesPage.module.css";

/** How often the tile asks again while an import is queued or running. */
const IMPORT_POLL_MS = 4000;
/** Rows shown before «show all». */
const COLLAPSED_ROWS = 10;

/** A file picked on this page that has not reached the server yet (kept in memory to retry). */
type PendingUpload = { key: string; file: File; state: "uploading" | "failed"; error: string | null };

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Upload receipt photos (or PDFs) and follow them: each is filed by the ingest service and imported
 * at once; a receipt that could not be read waits until it is read again or removed. Not on the demo
 * (the page hides it: there is no ingest service there).
 */
export function ReceiptPhotosTile({ onImported }: { onImported: () => void }) {
  const { t } = useTranslation();
  const [payload, setPayload] = useState<GroceryReceiptPhotosPayload | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [uploads, setUploads] = useState<PendingUpload[]>([]);
  const [note, setNote] = useState<string | null>(null);
  const [busyDir, setBusyDir] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [importNotStarted, setImportNotStarted] = useState(false);
  /** An import was asked for and its end has not been seen yet (it may end between two polls). */
  const awaitingImport = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const reload = useCallback(async () => {
    try {
      const next = await api.groceriesReceiptPhotos();
      setPayload(next);
      setLoadError(null);
      if (next.import.state === "idle" && awaitingImport.current) {
        awaitingImport.current = false;
        onImported();
      }
    } catch (e) {
      setLoadError(errorText(e));
    }
  }, [onImported]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const importing = payload != null && payload.import.state !== "idle";
  useEffect(() => {
    if (!importing && !awaitingImport.current) return;
    const id = window.setInterval(() => void reload(), IMPORT_POLL_MS);
    return () => window.clearInterval(id);
  }, [importing, reload]);

  const importAsked = (start: GroceryReceiptImportStart | null) => {
    if (start == null) return;
    if (start.status === "queued") {
      awaitingImport.current = true;
      setImportNotStarted(false);
    } else {
      setImportNotStarted(true);
    }
  };

  /** One file after another, so a phone on a slow link sends one photo at a time. */
  const send = async (batch: PendingUpload[]) => {
    const duplicates: string[] = [];
    for (const u of batch) {
      setUploads((all) => all.map((x) => (x.key === u.key ? { ...x, state: "uploading", error: null } : x)));
      try {
        const result = await api.groceriesUploadReceiptPhoto(u.file);
        if (result.status === "duplicate") duplicates.push(u.file.name);
        importAsked(result.import);
        setUploads((all) => all.filter((x) => x.key !== u.key));
      } catch (e) {
        setUploads((all) => all.map((x) => (x.key === u.key ? { ...x, state: "failed", error: errorText(e) } : x)));
      }
    }
    setNote(duplicates.length > 0 ? t("groceries.photos.duplicate", { names: duplicates.join(", ") }) : null);
    await reload();
  };

  const onPick = (e: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = "";
    if (files.length === 0) return;
    const batch = files.map((file, i) => ({
      key: `${Date.now()}-${i}-${file.name}`,
      file,
      state: "uploading" as const,
      error: null,
    }));
    setUploads((all) => [...all, ...batch]);
    void send(batch);
  };

  const failedUploads = uploads.filter((u) => u.state === "failed");

  const act = async (dir: string, action: "retry" | "remove") => {
    setBusyDir(dir);
    try {
      if (action === "retry") importAsked((await api.groceriesRetryReceiptPhoto(dir)).import);
      else await api.groceriesRemoveReceiptPhoto(dir);
      setNote(null);
    } catch (e) {
      setNote(errorText(e));
    } finally {
      setBusyDir(null);
    }
    await reload();
  };

  const photos = payload?.photos ?? [];
  const failedCount = photos.filter((p) => p.state === "failed").length;
  const shown = showAll ? photos : photos.slice(0, COLLAPSED_ROWS);

  const thumb = (p: GroceryReceiptPhoto) => (
    <a href={api.groceriesReceiptPhotoThumbnailHref(p.dir)} target="_blank" rel="noreferrer" className={styles.thumbLink}>
      <img
        className={styles.thumb}
        src={api.groceriesReceiptPhotoThumbnailHref(p.dir)}
        alt={t("groceries.photos.thumbAlt", { name: p.original_name ?? p.dir })}
        loading="lazy"
      />
    </a>
  );
  const fileCell = (p: GroceryReceiptPhoto) => (
    <span className={styles.itemName}>
      {p.original_name ?? p.dir}
      {p.staged_at ? (
        <span className={cn("muted", styles.photoWhen)}> · {t("groceries.photos.stagedOn", { at: p.staged_at.slice(0, 10) })}</span>
      ) : null}
    </span>
  );
  const statePill = (p: GroceryReceiptPhoto) => (
    <Pill
      size="small"
      label={t(`groceries.photos.state.${p.state}`)}
      className={p.state === "failed" ? styles.photoFailed : undefined}
    />
  );
  const detail = (p: GroceryReceiptPhoto) => {
    if (p.state === "failed") return <span className={styles.photoError}>{p.error}</span>;
    if (p.receipt) {
      const r = p.receipt;
      return (
        <span>
          {r.purchased_at ? r.purchased_at.slice(0, 16) : "—"} · {r.branch ?? r.store_chain} · {formatReceiptPesos(r.total_clp)}
        </span>
      );
    }
    return null;
  };
  const actions = (p: GroceryReceiptPhoto) => (
    <span className={styles.photoActions}>
      {p.state === "failed" ? (
        <Button variant="link" data-command="" data-face="" disabled={busyDir === p.dir} onClick={() => void act(p.dir, "retry")}>
          {t("groceries.photos.retry")}
        </Button>
      ) : null}
      {p.state !== "imported" ? (
        <Button variant="link" data-command="" data-face="" disabled={busyDir === p.dir} onClick={() => void act(p.dir, "remove")}>
          {t("groceries.photos.remove")}
        </Button>
      ) : null}
    </span>
  );

  const columns: TableColumn<GroceryReceiptPhoto>[] = [
    { key: "photo", header: t("groceries.photos.colPhoto"), cell: thumb },
    { key: "file", header: t("groceries.photos.colFile"), cell: fileCell },
    { key: "state", header: t("groceries.photos.colState"), cell: statePill },
    { key: "receipt", header: t("groceries.photos.colReceipt"), cell: (p) => detail(p) ?? "—" },
    { key: "actions", header: "", cell: actions },
  ];
  // The phone row: thumbnail beside what the photo is, its state, then what it became and the actions.
  const card = (p: GroceryReceiptPhoto) => (
    <div className={styles.photoRow}>
      {thumb(p)}
      <div className={styles.photoBody}>
        <span className={styles.photoHead}>
          {fileCell(p)} {statePill(p)}
        </span>
        <span className={styles.sub}>{detail(p)}</span>
        {actions(p)}
      </div>
    </div>
  );

  let importLine: string | null = null;
  if (payload?.import.state === "running") importLine = t("groceries.photos.importing");
  else if (payload?.import.state === "queued") importLine = t("groceries.photos.importQueued");
  else if (importNotStarted) importLine = t("groceries.photos.importNotStarted");

  return (
    <PageGridTile id="receipt-photos">
      <h3>
        {t("groceries.photos.title")}
        {failedCount > 0 ? <span className={styles.count}> · {t("groceries.photos.failedCount", { count: failedCount })}</span> : null}
      </h3>
      <div className={styles.photoUpload}>
        <input
          ref={inputRef}
          type="file"
          accept="image/*,application/pdf"
          multiple
          hidden
          onChange={onPick}
        />
        <Button onClick={() => inputRef.current?.click()}>{t("groceries.photos.add")}</Button>
        <span className="muted">{t("groceries.photos.hint")}</span>
      </div>
      {uploads.length > 0 ? (
        <ul className={styles.uploadList}>
          {uploads.map((u) => (
            <li key={u.key}>
              {u.state === "uploading" ? (
                <span className="muted">{t("groceries.photos.uploading", { name: u.file.name })}</span>
              ) : (
                <>
                  <span className={styles.photoError}>
                    {t("groceries.photos.uploadFailed", { name: u.file.name })}: {u.error}
                  </span>{" "}
                  <Button variant="link" data-command="" data-face="" onClick={() => void send([u])}>
                    {t("groceries.photos.retryUpload")}
                  </Button>
                  <Button variant="link" data-command="" data-face="" onClick={() => setUploads((all) => all.filter((x) => x.key !== u.key))}>
                    {t("groceries.photos.discardUpload")}
                  </Button>
                </>
              )}
            </li>
          ))}
          {failedUploads.length > 1 ? (
            <li>
              <Button variant="ghost" onClick={() => void send(failedUploads)}>
                {t("groceries.photos.retryUploads", { count: failedUploads.length })}
              </Button>
            </li>
          ) : null}
        </ul>
      ) : null}
      {importLine ? <p className="muted">{importLine}</p> : null}
      {note ? <p className="muted">{note}</p> : null}
      {loadError ? <p className="error">{loadError}</p> : null}
      {payload && photos.length === 0 ? (
        <p className="muted">{t("groceries.photos.none")}</p>
      ) : (
        <>
          <ColumnTable
            rows={shown}
            columns={columns}
            card={card}
            rowKey={(p) => p.dir}
            cardsBelow="34rem"
            tableClassName="data-table"
          />
          {photos.length > COLLAPSED_ROWS ? (
            <Button variant="ghost" onClick={() => setShowAll((v) => !v)}>
              {showAll ? t("table.showLess") : t("groceries.showAll", { count: photos.length })}
            </Button>
          ) : null}
        </>
      )}
    </PageGridTile>
  );
}
