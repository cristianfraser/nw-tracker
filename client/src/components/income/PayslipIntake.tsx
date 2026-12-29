import { useEffect, useRef, useState } from "react";
import { Button, Field, Input } from "@crfrsr/ui";
import { useLocation } from "react-router-dom";
import type { PayslipPageAnswer, PayslipPageDraft } from "nw-tracker-contracts/payslipUpload";
import { DEMO_BUILD } from "../../dashboardPath";
import { formatYearMonthLabel } from "../../formatDateLabel";
import { formatPayslipPesos } from "../../formatNative";
import { useTranslation } from "../../i18n";
import { programmaticScrollBehavior } from "../../motion";
import { useDiscardPayslipMutation, usePayslipsWaiting, useUploadPayslipMutation } from "../../queries/hooks";
import { queryLoadError } from "../../queries/pageShapeReady";
import { PageGridTile } from "../layout/PageGridTile";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { FileField } from "../ui/FileField";
import { PayslipFormDialog, payslipProblemText } from "./PayslipFormDialog";
import styles from "./PayslipIntake.module.css";

/** How long the page may still grow under a link to this tile. */
const LANDING_MS = 8_000;

type Handed = { name: string; /** To send again with its password. */ file: File | null; answer: PayslipPageAnswer | null; error: string | null };

/**
 * «Agregar liquidación»: a payslip PDF of any employer, or one typed by hand, and the ones that wait for the person.
 * The page's `#payslips` leads here (the notice of payslips not booked names it). Not drawn on the demo, which takes none.
 */
export function PayslipIntake() {
  const { t } = useTranslation();
  const { hash, key: visit } = useLocation();
  const waiting = usePayslipsWaiting(!DEMO_BUILD);
  const upload = useUploadPayslipMutation();
  const discard = useDiscardPayslipMutation();
  const [files, setFiles] = useState<File[]>([]);
  const [inputKey, setInputKey] = useState(0);
  const [password, setPassword] = useState("");
  const [handed, setHanded] = useState<Handed[]>([]);
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState<{ draft: PayslipPageDraft | null } | null>(null);
  const [leaving, setLeaving] = useState<PayslipPageDraft | null>(null);
  const top = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (hash !== "#payslips") return;
    const land = () => top.current?.scrollIntoView({ block: "center", behavior: programmaticScrollBehavior() });
    top.current?.focus({ preventScroll: true });
    land();
    // The tiles above grow as they load and push this one off: it is brought back until the person takes over.
    const grown = new ResizeObserver(land);
    grown.observe(document.body);
    const done = new AbortController();
    const stop = () => {
      grown.disconnect();
      done.abort();
    };
    for (const act of ["wheel", "touchstart", "pointerdown", "keydown"]) window.addEventListener(act, stop, { signal: done.signal, passive: true });
    const timer = window.setTimeout(stop, LANDING_MS);
    return () => {
      window.clearTimeout(timer);
      stop();
    };
  }, [hash, visit]);

  if (DEMO_BUILD) return null;

  const locked = handed.filter((h) => h.answer?.status === "password");
  const drafts = waiting.data?.drafts ?? [];
  const loadError = queryLoadError(waiting);

  // One after the other: each is held to the ones booked before it.
  const send = async () => {
    const batch = files.length > 0 ? files : locked.flatMap((h) => h.file ?? []);
    setBusy(true);
    const done: Handed[] = [];
    for (const file of batch) {
      try {
        done.push({ name: file.name, file, answer: await upload.mutateAsync({ file, password }), error: null });
      } catch (e) {
        done.push({ name: file.name, file, answer: null, error: e instanceof Error ? e.message : t("common.loadFailed") });
      }
      setHanded([...done]);
    }
    setBusy(false);
    setFiles([]);
    setPassword("");
    setInputKey((k) => k + 1);
    const [only] = done;
    if (done.length === 1 && only?.answer?.status === "review") setDialog({ draft: only.answer.draft });
  };

  const answerText = ({ answer, error }: Handed): string => {
    if (!answer) return error ?? "";
    switch (answer.status) {
      case "booked":
      case "duplicate":
        return t(`payslipIntake.answer.${answer.status}`, { month: formatYearMonthLabel(answer.period_month), employer: answer.employer_name, net: formatPayslipPesos(answer.net_pay) });
      case "review":
        return t("payslipIntake.answer.review");
      case "password":
        return t(answer.wrong ? "payslipIntake.answer.passwordWrong" : "payslipIntake.answer.password");
    }
  };
  const draftName = ({ form }: PayslipPageDraft): string =>
    [form.period_month ? formatYearMonthLabel(form.period_month) : null, form.employer_name].filter(Boolean).join(" · ") || t("payslipIntake.unnamed");

  return (
    <PageGridTile id="payslip-intake">
      <h3 ref={top} tabIndex={-1}>
        {t("payslipIntake.title")}
      </h3>
      <div className={styles.body}>
        <p className="muted">{t("payslipIntake.hint")}</p>
        <form
          className={styles.controls}
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
          <Field label={t("payslipIntake.file")}>
            <FileField key={inputKey} accept=".pdf,application/pdf" multiple onChange={(e) => setFiles([...(e.target.files ?? [])])} />
          </Field>
          {locked.length > 0 ? (
            <Field label={t("payslipIntake.password")}>
              <Input type="password" autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} />
            </Field>
          ) : null}
          <Button type="submit" disabled={busy || (files.length === 0 && (locked.length === 0 || password === ""))}>
            {busy ? t("payslipIntake.reading") : t("payslipIntake.upload")}
          </Button>
          <Button type="button" variant="secondary" onClick={() => setDialog({ draft: null })}>
            {t("payslipIntake.typeByHand")}
          </Button>
        </form>
        <ul className={styles.list} aria-live="polite">
          {handed.map((h, i) => (
            // A finished batch: its files have no identity (two may share a name) and never reorder.
            // react-doctor-disable-next-line react-doctor/no-array-index-as-key
            <li key={i} className={h.error ? "error" : undefined}>
              {h.name === "" ? null : `${h.name}: `}{answerText(h)}
            </li>
          ))}
        </ul>
        {loadError ? <p className="error">{loadError instanceof Error ? loadError.message : t("common.loadFailed")}</p> : null}
        {drafts.length > 0 ? (
          <>
            <h4>{t("payslipIntake.waiting", { count: drafts.length })}</h4>
            <ul className={styles.list}>
              {drafts.map((d) => (
                <li key={d.id} className={styles.waiting}>
                  <span>
                    <strong>{draftName(d)}</strong>{" "}
                    <span className="muted">{d.problems.map((p) => payslipProblemText(t, p)).join(" ")}</span>
                  </span>
                  <span className={styles.actions}>
                    <Button variant="secondary" size="sm" aria-label={`${t("payslipIntake.review")}: ${draftName(d)}`} onClick={() => setDialog({ draft: d })}>
                      {t("payslipIntake.review")}
                    </Button>
                    {d.discardable ? (
                      <Button variant="danger" size="sm" aria-label={`${t("payslipIntake.discard")}: ${draftName(d)}`} onClick={() => { discard.reset(); setLeaving(d); }}>
                        {t("payslipIntake.discard")}
                      </Button>
                    ) : null}
                  </span>
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </div>
      {dialog ? (
        <PayslipFormDialog
          key={dialog.draft?.id ?? "typed"}
          draft={dialog.draft}
          onClose={() => setDialog(null)}
          onBooked={(answer) => {
            setDialog(null);
            // What the row of the file said («it waits») is no longer so.
            setHanded([{ name: "", file: null, answer, error: null }]);
          }}
        />
      ) : null}
      <ConfirmDialog
        open={leaving !== null}
        icon="warning"
        title={t("payslipIntake.discardTitle")}
        message={t("payslipIntake.discardMessage")}
        confirmLabel={t("payslipIntake.discard")}
        cancelLabel={t("common.cancel")}
        confirmDisabled={discard.isPending}
        error={discard.error instanceof Error ? discard.error.message : null}
        onConfirm={() => {
          if (leaving?.id) discard.mutate(leaving.id, { onSuccess: () => setLeaving(null) });
        }}
        onCancel={() => setLeaving(null)}
      />
    </PageGridTile>
  );
}
