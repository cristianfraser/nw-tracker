import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { Button, Input, Textarea } from "@crfrsr/ui";
import type {
  ConditionFindingApplyResponse,
  ConditionFindingDto,
} from "nw-tracker-contracts/dto/conditionFindings";
import type { TriageOption, TriageOptionId, TriageQuestion } from "nw-tracker-contracts/requests/conditionFindings";
import { isFactAction, optionProofCloses } from "nw-tracker-contracts/triageActions";
import type { AppMessageOpenCondition } from "../../types";
import { formatGroupedDecimal } from "../../format";
import { formatWhen } from "../../storedInstant";
import {
  useConditionAnswersMutation,
  useConditionApplyMutation,
  useConditionDismissMutation,
  useConditionFixReviewBuildMutation,
  useConditionDisclosureMutation,
  useConditionTriageNowMutation,
  useConditionUndoMutation,
} from "../../queries/hooks";
import i18n from "../../i18n";
import { apiHref } from "../../api";
import { StatusWord } from "../ui/OpenRows";
import {
  actionSentence,
  factWriteSentence,
  canApply,
  isByHandOption,
  codeFixBrief,
  proofLine,
  triageStatus,
  unansweredQuestions,
} from "./conditionTriage";
import styles from "./TriageBlock.module.css";

/** The verdict word beside a condition's title (and «Needs your input», «Investigating…», «Queued»). */
export function TriageStatusWord({ condition }: { condition: AppMessageOpenCondition }) {
  const { t } = useTranslation();
  const status = triageStatus(condition.finding, condition.triage);
  if (!status) return null;
  const word = t(status.key);
  return (
    <>
      {" "}
      <StatusWord tone={status.tone}>{status.older ? t("activity.triage.status.older", { word }) : word}</StatusWord>
    </>
  );
}

const hasKey = (key: string) => i18n.exists(key);

/** One error line: the server's refusal message as it came (409 `does_not_close`, `changed_since`…). */
function ErrorLine({ error }: { error: Error | null }) {
  return error ? <p className="error">{error.message}</p> : null;
}

function AppliedLine({ finding }: { finding: ConditionFindingDto }) {
  const { t } = useTranslation();
  const when = formatWhen(finding.applied_at);
  let key = finding.applied_by === "auto" ? "activity.triage.option.appliedAuto" : "activity.triage.option.applied";
  if (finding.undone_at) return <p className={styles.applied}>{t("activity.triage.option.undone", { when, undone: formatWhen(finding.undone_at) })}</p>;
  if (finding.confirmed_at) key = "activity.triage.option.confirmed";
  else if (finding.unconfirmed_at) key = "activity.triage.option.unconfirmed";
  return <p className={styles.applied}>{t(key, { when, confirmed: formatWhen(finding.confirmed_at) })}</p>;
}

/** «Review the fix» when the option has a ready review, else a way to build one (§4.7). */
function ReviewControl({
  finding,
  option,
  canWrite,
  build,
}: {
  finding: ConditionFindingDto;
  option: TriageOption;
  canWrite: boolean;
  build: ReturnType<typeof useConditionFixReviewBuildMutation>;
}) {
  const { t } = useTranslation();
  const review = finding.reviews.find((r) => r.option_id === option.id);
  const buildable = finding.verdict === "code_bug" || (finding.verdict === "data_fix" && option.actions.length > 0);
  if (review?.status === "ready") {
    return (
      <p className={styles.hint}>
        <Link to={`/panel/activity/fixes/${finding.id}?option=${option.id}`}>{t("activity.triage.review.link")}</Link>
      </p>
    );
  }
  if (review?.status === "building" || build.isPending) {
    return <p className={styles.hint}>{t("activity.triage.review.building")}</p>;
  }
  if (!buildable || !canWrite) return null;
  return (
    <>
      {review?.status === "failed" ? <p className="error">{t("activity.triage.review.failed")}</p> : null}
      <div className={styles.buttons}>
        <Button variant="secondary" size="sm" onClick={() => build.mutate({ id: finding.id, option: option.id })}>
          {t("activity.triage.review.build")}
        </Button>
      </div>
      <ErrorLine error={build.error} />
    </>
  );
}

function OptionCard({
  finding,
  option,
  canWrite,
  mayApply,
  preview,
  onPreview,
}: {
  finding: ConditionFindingDto;
  option: TriageOption;
  canWrite: boolean;
  mayApply: boolean;
  preview: ConditionFindingApplyResponse | undefined;
  onPreview: (id: TriageOptionId, r: ConditionFindingApplyResponse) => void;
}) {
  const { t } = useTranslation();
  const apply = useConditionApplyMutation();
  const undo = useConditionUndoMutation();
  const buildReview = useConditionFixReviewBuildMutation();
  const [copied, setCopied] = useState<"ok" | "failed" | null>(null);
  // Applied once, undone or not: the finding is settled (the server refuses a second apply).
  const settled = finding.applied_at != null;
  const mine = settled && finding.applied_option === option.id;
  const blocked = unansweredQuestions(finding).some((q) => q.blocks);
  const enabled = canApply(finding, option.id, preview);
  const byHand = isByHandOption(finding, option);
  // An option of facts clears problems one by one: its proof is progress, not a closed difference.
  const facts = option.actions.length > 0 && option.actions.every(isFactAction);
  const busy = apply.isPending || undo.isPending;
  const copyBrief = () => {
    navigator.clipboard.writeText(codeFixBrief(finding, option)).then(
      () => setCopied("ok"),
      () => setCopied("failed")
    );
  };
  return (
    <li className={styles.card}>
      <h5 className={styles.cardTitle}>{option.label}</h5>
      <p className={styles.why}>{option.why}</p>
      {option.actions.length > 0 ? (
        <ul className={styles.plain}>
          {option.actions.map((a, i) => (
            <li key={i}>{actionSentence(a, finding.accounts, i18n.t.bind(i18n), hasKey)}</li>
          ))}
        </ul>
      ) : null}
      {option.code_pointers.length > 0 ? (
        <ul className={styles.plain}>
          {option.code_pointers.map((p, i) => (
            <li key={i}>
              <code>{p.file}{p.line != null ? `:${p.line}` : ""}</code> {p.change}
            </li>
          ))}
        </ul>
      ) : null}
      {byHand ? (
        <p className={styles.proof}>
          <strong>{t("activity.triage.option.byHand")}</strong> {t("activity.triage.option.byHandHint")}
        </p>
      ) : finding.verdict === "data_fix" ? (
        <p className={styles.proof}>{proofLine(option, t)}</p>
      ) : null}
      {preview ? (
        <>
          <p className={styles.proof}>
            {t(facts ? "activity.triage.option.previewResultFacts" : "activity.triage.option.previewResult", {
              before: formatGroupedDecimal(preview.proof.before_diff, 0, 6),
              after: formatGroupedDecimal(preview.proof.after_diff, 0, 6),
            })}{" "}
            {optionProofCloses(option, preview.proof)
              ? ""
              : t(facts ? "activity.triage.option.previewNotClosingFacts" : "activity.triage.option.previewNotClosing")}
          </p>
          {preview.facts.length > 0 ? (
            <ul className={styles.plain}>
              {preview.facts.map((w) => (
                <li key={`${w.action_kind}:${w.subject}`}>{factWriteSentence(w, i18n.t.bind(i18n))}</li>
              ))}
            </ul>
          ) : null}
        </>
      ) : null}
      {mine ? <AppliedLine finding={finding} /> : null}
      {mayApply ? (
        <div className={styles.buttons}>
          {finding.verdict === "data_fix" && !settled && !byHand ? (
            <>
              <Button
                variant="secondary"
                size="sm"
                disabled={busy || finding.dismissed_at != null}
                onClick={() =>
                  apply.mutate(
                    { id: finding.id, option: option.id, dry_run: true },
                    { onSuccess: (r) => onPreview(option.id, r) }
                  )
                }
              >
                {apply.isPending && apply.variables?.dry_run ? t("activity.triage.option.previewPending") : t("activity.triage.option.preview")}
              </Button>
              <Button
                size="sm"
                disabled={busy || !enabled}
                onClick={() => apply.mutate({ id: finding.id, option: option.id, dry_run: false })}
              >
                {apply.isPending && !apply.variables?.dry_run ? t("activity.triage.option.applyPending") : t("activity.triage.option.apply")}
              </Button>
            </>
          ) : null}
          {mine && finding.can_undo ? (
            <Button variant="secondary" size="sm" disabled={busy} onClick={() => undo.mutate(finding.id)}>
              {undo.isPending ? t("activity.triage.option.undoPending") : t("activity.triage.option.undo")}
            </Button>
          ) : null}
          {finding.verdict === "code_bug" ? (
            <Button variant="secondary" size="sm" onClick={copyBrief}>
              {copied === "ok" ? t("activity.triage.option.copied") : t("activity.triage.option.copyBrief")}
            </Button>
          ) : null}
        </div>
      ) : null}
      {settled ? null : <ReviewControl finding={finding} option={option} canWrite={canWrite} build={buildReview} />}
      {finding.verdict === "data_fix" && !settled && !byHand && !enabled ? (
        <p className={styles.hint}>
          {blocked
            ? t("activity.triage.option.blockedByQuestion")
            : t(facts ? "activity.triage.option.needsPreviewFacts" : "activity.triage.option.needsPreview")}
        </p>
      ) : null}
      {copied === "failed" ? <p className="error">{t("activity.triage.option.copyFailed")}</p> : null}
      <ErrorLine error={apply.error} />
      <ErrorLine error={undo.error} />
    </li>
  );
}

function Questions({
  questions,
  answered,
  values,
  other,
  canWrite,
  onValue,
  onOther,
}: {
  questions: TriageQuestion[];
  answered: readonly string[];
  values: Record<string, string>;
  other: Record<string, boolean>;
  canWrite: boolean;
  onValue: (id: string, v: string) => void;
  onOther: (id: string, v: boolean) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className={styles.section}>
      <h5 className={styles.sectionTitle}>{t("activity.triage.questions.title")}</h5>
      <ul className={styles.plain}>
        {questions.map((q) => {
          const done = answered.includes(q.id);
          const showText = q.choices.length === 0 || other[q.id] === true;
          return (
            <li key={q.id} className={styles.question}>
              <p className={styles.questionText}>
                {q.text}
                {q.blocks && !done ? <span className="muted"> · {t("activity.triage.questions.blocking")}</span> : null}
                {done ? <span className="muted"> · {t("activity.triage.questions.answered")}</span> : null}
              </p>
              {!done && canWrite ? (
                <>
                  {q.choices.length > 0 ? (
                    <div className={styles.buttons}>
                      {q.choices.map((c) => (
                        <Button
                          key={c}
                          size="sm"
                          variant={values[q.id] === c && !other[q.id] ? "primary" : "secondary"}
                          aria-pressed={values[q.id] === c && !other[q.id]}
                          onClick={() => {
                            onOther(q.id, false);
                            onValue(q.id, c);
                          }}
                        >
                          {c}
                        </Button>
                      ))}
                      <Button
                        size="sm"
                        variant={other[q.id] ? "primary" : "secondary"}
                        aria-pressed={other[q.id] === true}
                        onClick={() => {
                          onOther(q.id, true);
                          onValue(q.id, "");
                        }}
                      >
                        {t("activity.triage.questions.other")}
                      </Button>
                    </div>
                  ) : null}
                  {showText ? (
                    <Input
                      value={values[q.id] ?? ""}
                      maxLength={1000}
                      aria-label={q.text}
                      placeholder={t("activity.triage.questions.placeholder")}
                      onChange={(e) => onValue(q.id, e.target.value)}
                    />
                  ) : null}
                </>
              ) : null}
              {!done && !canWrite && q.choices.length > 0 ? (
                <p className={styles.hint}>{t("activity.triage.questions.choicesReadOnly", { choices: q.choices.join(" · ") })}</p>
              ) : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/**
 * The «Triage» block of an opened condition (docs/condition-triage-plan.md §3.5, §3.6): what the
 * investigation found, its questions, its options, and the reply box. On the demo (`canWrite` false)
 * only the fix's own buttons show (`mayApply`): the reply box, answers and the disclosure are left out,
 * as «Resolve» is.
 */
export function TriageBlock({
  condition,
  canWrite,
  mayApply = canWrite,
}: {
  condition: AppMessageOpenCondition;
  canWrite: boolean;
  /** Preview, Apply, Undo and «Not right»: open on the demo, where `canWrite` is not. */
  mayApply?: boolean;
}) {
  const { t } = useTranslation();
  const finding = condition.finding;
  const key = condition.message.condition_key;
  const [previews, setPreviews] = useState<Partial<Record<TriageOptionId, ConditionFindingApplyResponse>>>({});
  const [values, setValues] = useState<Record<string, string>>({});
  const [other, setOther] = useState<Record<string, boolean>>({});
  const [note, setNote] = useState("");
  const answers = useConditionAnswersMutation();
  const again = useConditionTriageNowMutation();
  const dismiss = useConditionDismissMutation();
  const disclosure = useConditionDisclosureMutation();
  if (key == null || (finding == null && condition.triage == null && !condition.triageable)) return null;

  const open = finding ? unansweredQuestions(finding) : [];
  const payload = [
    ...open.flatMap((q) => {
      const text = (values[q.id] ?? "").trim();
      return text !== "" ? [{ question_id: q.id, text }] : [];
    }),
    ...(note.trim() !== "" ? [{ question_id: null, text: note.trim() }] : []),
  ];
  const send = () =>
    answers.mutate(
      { condition_key: key, finding_id: finding?.id ?? null, answers: payload },
      {
        onSuccess: () => {
          setValues({});
          setOther({});
          setNote("");
        },
      }
    );
  const seenKey = finding ? (finding.disclosure === "real" ? "real" : finding.disclosure === "none" ? "none" : "synthetic") : null;
  const failedToReproduce = finding != null && finding.disclosure !== "none" && finding.reproduced === false;

  return (
    <section className={styles.block} key={finding?.id ?? "none"}>
      <h4 className={styles.title}>{t("activity.triage.title")}</h4>
      {finding ? (
        <>
          <p className={styles.summary}>{finding.summary}</p>
          <p className={styles.meta}>
            {t("activity.triage.summaryMeta", { model: finding.model, when: formatWhen(finding.snapshot_at) })}
            {seenKey ? ` · ${t(`activity.triage.seen.${seenKey}`, { when: formatWhen(finding.created_at) })}` : ""}
          </p>
          {finding.dismissed_at ? <p className={styles.meta}>{t("activity.triage.dismissed", { when: formatWhen(finding.dismissed_at) })}</p> : null}
          {failedToReproduce ? (
            <div className={styles.section}>
              <h5 className={styles.sectionTitle}>{t("activity.triage.reproduction.failedTitle")}</h5>
              {finding.reproduction && finding.reproduction.differs_in.length > 0 ? (
                <p>{t("activity.triage.reproduction.differsIn", { parts: finding.reproduction.differs_in.join(", ") })}</p>
              ) : null}
              {finding.disclosure_choice === "local" ? <p className={styles.hint}>{t("activity.triage.reproduction.keptLocal")}</p> : null}
              {finding.disclosure_choice === "real" ? <p className={styles.hint}>{t("activity.triage.reproduction.realRequested")}</p> : null}
              {canWrite && finding.disclosure_choice == null ? (
                <div className={styles.buttons}>
                  <Button variant="secondary" size="sm" disabled={disclosure.isPending} onClick={() => disclosure.mutate({ id: finding.id, level: "local" })}>
                    {t("activity.triage.reproduction.keepLocal")}
                  </Button>
                  <Button variant="secondary" size="sm" disabled={disclosure.isPending} onClick={() => disclosure.mutate({ id: finding.id, level: "real" })}>
                    {t("activity.triage.reproduction.investigateReal")}
                  </Button>
                </div>
              ) : null}
              <ErrorLine error={disclosure.error} />
            </div>
          ) : null}
          {finding.evidence.length > 0 ? (
            <div className={styles.section}>
              <h5 className={styles.sectionTitle}>{t("activity.triage.evidence.title")}</h5>
              <ul className={styles.plain}>
                {finding.evidence.map((e, i) => (
                  <li key={i}>
                    <span className="muted">{t(`activity.triage.evidence.${e.kind}`)}</span> <code>{e.ref}</code> {e.note}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {open.length > 0 || finding.questions.length > 0 ? (
            <Questions
              questions={finding.questions}
              answered={finding.answered_question_ids}
              values={values}
              other={other}
              canWrite={canWrite}
              onValue={(id, v) => setValues((s) => ({ ...s, [id]: v }))}
              onOther={(id, v) => setOther((s) => ({ ...s, [id]: v }))}
            />
          ) : null}
          {finding.options.length > 0 ? (
            <div className={styles.section}>
              <h5 className={styles.sectionTitle}>{t("activity.triage.option.title")}</h5>
              <ul className={styles.options}>
                {finding.options.map((o) => (
                  <OptionCard
                    key={o.id}
                    finding={finding}
                    option={o}
                    canWrite={canWrite}
                    mayApply={mayApply}
                    preview={previews[o.id]}
                    onPreview={(id, r) => setPreviews((s) => ({ ...s, [id]: r }))}
                  />
                ))}
              </ul>
            </div>
          ) : null}
          {finding.verdict === "transient" && finding.expect_by ? (
            <p>{t("activity.triage.expectedBy", { date: finding.expect_by })}</p>
          ) : null}
          {finding.verdict === "unknown" && finding.missing_evidence ? (
            <p>{t("activity.triage.missingEvidence", { what: finding.missing_evidence })}</p>
          ) : null}
          {finding.shadow ? (
            <p className={styles.hint}>
              <a href={apiHref(`/api/conditions/triage/shadow/${finding.shadow.job_id}/${encodeURIComponent(finding.shadow.name)}/prompt.md`)} target="_blank" rel="noreferrer">
                {finding.model === "rules" ? t("activity.triage.shadow.templateLink") : t("activity.triage.shadow.link")}
              </a>{" "}
              {/* A rules finding's only shadow record is a broker mail's template fix (its prompt, never a model's answer). */}
              {finding.model === "rules" ? t("activity.triage.shadow.templateNote") : t("activity.triage.shadow.note", { model: finding.model })}
            </p>
          ) : null}
        </>
      ) : null}
      {canWrite ? (
        <div className={styles.section}>
          <label className={styles.sectionTitle} htmlFor={`triage-note-${condition.message.id}`}>
            {t("activity.triage.reply.label")}
          </label>
          <Textarea
            id={`triage-note-${condition.message.id}`}
            rows={3}
            maxLength={1000}
            value={note}
            placeholder={t("activity.triage.reply.placeholder")}
            onChange={(e) => setNote(e.target.value)}
          />
          <div className={styles.buttons}>
            <Button size="sm" disabled={answers.isPending || payload.length === 0} onClick={send}>
              {answers.isPending ? t("activity.triage.reply.sending") : t("activity.triage.reply.send")}
            </Button>
            <Button variant="secondary" size="sm" disabled={again.isPending} onClick={() => again.mutate(key)}>
              {again.isPending ? t("activity.triage.investigateAgainPending") : t("activity.triage.investigateAgain")}
            </Button>
            {finding && finding.dismissed_at == null ? (
              <Button variant="secondary" size="sm" disabled={dismiss.isPending} onClick={() => dismiss.mutate(finding.id)}>
                {dismiss.isPending ? t("activity.triage.notRightPending") : t("activity.triage.notRight")}
              </Button>
            ) : null}
          </div>
          <ErrorLine error={answers.error} />
          <ErrorLine error={again.error} />
          <ErrorLine error={dismiss.error} />
        </div>
      ) : mayApply && finding && finding.dismissed_at == null ? (
        <div className={styles.section}>
          <div className={styles.buttons}>
            <Button variant="secondary" size="sm" disabled={dismiss.isPending} onClick={() => dismiss.mutate(finding.id)}>
              {dismiss.isPending ? t("activity.triage.notRightPending") : t("activity.triage.notRight")}
            </Button>
          </div>
          <ErrorLine error={dismiss.error} />
        </div>
      ) : null}
    </section>
  );
}
