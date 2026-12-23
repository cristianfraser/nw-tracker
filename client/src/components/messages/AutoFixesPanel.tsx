import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Input } from "@crfrsr/ui";
import type { ConditionAutoFixesResponse, TriageFixPatternDto } from "nw-tracker-contracts/dto/conditionFindings";
import { DEMO_BUILD } from "../../dashboardPath";
import { formatGroupedDecimal, formatMoney, formatNumberInput, parseNumberInput } from "../../format";
import i18n from "../../i18n";
import { formatWhen } from "../../storedInstant";
import { useConditionFixPatternMutation, useConditionUndoMutation } from "../../queries/hooks";
import { OpenRow, OpenRows, StatusWord, type StatusTone } from "../ui/OpenRows";
import { actionSentence, FIX_PATTERN_KEY } from "./conditionTriage";
import styles from "./TriageBlock.module.css";

const OUTCOME_TONE: Record<ConditionAutoFixesResponse["fixes"][number]["outcome"], StatusTone> = {
  confirmed: "ok",
  waiting: "active",
  unconfirmed: "bad",
  undone: "muted",
};

/** A positive number typed in the active convention, or null. */
function positive(raw: string): number | null {
  const parsed = parseNumberInput(raw);
  return parsed.ok && parsed.value != null && parsed.value > 0 ? parsed.value : null;
}

function PatternRow({ pattern, canWrite }: { pattern: TriageFixPatternDto; canWrite: boolean }) {
  const { t } = useTranslation();
  const mutation = useConditionFixPatternMutation();
  // Prefilled with the caps on file, else the ones the server proposes from the kind's last confirmed
  // fixes; the amount cap is in that cap's currency (the server refuses an amount that is no whole coin).
  const startAmount = pattern.max_amount ?? pattern.proposed_max_amount;
  const startShares = pattern.max_shares ?? pattern.proposed_max_shares;
  const [amount, setAmount] = useState(startAmount != null ? formatNumberInput(startAmount.amount) : "");
  const [shares, setShares] = useState(startShares != null ? formatNumberInput(startShares) : "");
  const capCurrency = startAmount?.currency ?? null;
  const amountValue = positive(amount);
  const sharesValue = positive(shares);
  // A kind of fix that sets facts moves no amount or shares: nothing to cap.
  const capsOk = !pattern.capped || (amountValue != null && capCurrency != null && sharesValue != null);
  const auto = pattern.mode === "auto";
  return (
    <li className={styles.card}>
      <h5 className={styles.cardTitle}>
        {t(FIX_PATTERN_KEY[pattern.pattern])}{" "}
        <StatusWord tone={auto ? "active" : "muted"}>
          {auto ? t("activity.triage.auto.modeAuto") : t("activity.triage.auto.modeAsk")}
        </StatusWord>
      </h5>
      <p className={styles.meta}>{t("activity.triage.auto.inARow", { count: pattern.confirmed_in_a_row })}</p>
      {auto && pattern.max_amount != null && pattern.max_shares != null ? (
        <p className={styles.meta}>
          {t("activity.triage.auto.caps", {
            amount: formatMoney({ value: pattern.max_amount.amount, currency: pattern.max_amount.currency }, { precision: "full" }),
            shares: formatGroupedDecimal(pattern.max_shares, 0, 6),
          })}
        </p>
      ) : null}
      {!auto && pattern.demoted_reason ? (
        <p className={styles.meta}>{t("activity.triage.auto.demoted", { reason: pattern.demoted_reason })}</p>
      ) : null}
      {canWrite && !auto && pattern.eligible ? (
        <>
          <p>{t("activity.triage.auto.offer")}</p>
          {pattern.capped && capCurrency != null ? (
            <label className={styles.sectionTitle}>
              {t("activity.triage.auto.capAmount", { currency: capCurrency.toUpperCase() })}
              <Input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" />
            </label>
          ) : null}
          {pattern.capped ? (
            <>
              <label className={styles.sectionTitle}>
                {t("activity.triage.auto.capShares")}
                <Input value={shares} onChange={(e) => setShares(e.target.value)} inputMode="decimal" />
              </label>
              {!capsOk ? <p className={styles.hint}>{t("activity.triage.auto.capsNeeded")}</p> : null}
              <p className={styles.hint}>{t("activity.triage.auto.capOtherCurrency")}</p>
            </>
          ) : null}
          <div className={styles.buttons}>
            <Button
              size="sm"
              disabled={mutation.isPending || !capsOk}
              onClick={() =>
                mutation.mutate({
                  pattern: pattern.pattern,
                  body: pattern.capped
                    ? {
                        mode: "auto",
                        max_amount: amountValue != null && capCurrency != null ? { amount: amountValue, currency: capCurrency } : null,
                        max_shares: sharesValue,
                      }
                    : { mode: "auto" },
                })
              }
            >
              {mutation.isPending ? t("activity.triage.auto.switching") : t("activity.triage.auto.switchAuto")}
            </Button>
          </div>
        </>
      ) : null}
      {canWrite && auto ? (
        <div className={styles.buttons}>
          <Button
            variant="secondary"
            size="sm"
            disabled={mutation.isPending}
            onClick={() => mutation.mutate({ pattern: pattern.pattern, body: { mode: "ask" } })}
          >
            {mutation.isPending ? t("activity.triage.auto.switching") : t("activity.triage.auto.switchAsk")}
          </Button>
        </div>
      ) : null}
      {mutation.error ? <p className="error">{mutation.error.message}</p> : null}
    </li>
  );
}

/**
 * «Automatic fixes»: the fixes applied on their own in the last 30 days with their outcome (and Undo
 * while possible), and each kind of fix with its mode, its counter and, once earned, the offer to
 * switch it to automatic (docs/condition-triage-plan.md §3.5, §4.4). Shown once any kind is
 * automatic or eligible, or a fix was applied on its own.
 */
export function AutoFixesPanel({ data, loading }: { data: ConditionAutoFixesResponse | undefined; loading: boolean }) {
  const { t } = useTranslation();
  const undo = useConditionUndoMutation();
  const canWrite = !DEMO_BUILD;
  if (!data) return null;
  const relevant = data.patterns.filter((p) => p.mode === "auto" || p.eligible);
  if (relevant.length === 0 && data.fixes.length === 0) return null;
  return (
    <>
      <h2 className="flow-section-title">{t("activity.triage.auto.title")}</h2>
      <OpenRows loading={loading} empty={data.fixes.length === 0 ? t("activity.triage.auto.noFixes") : undefined}>
        {data.fixes.map(({ finding, outcome }) => {
          const option = finding.options.find((o) => o.id === finding.applied_option);
          const sentence = option?.actions[0] ? actionSentence(option.actions[0], finding.accounts, i18n.t.bind(i18n), (k) => i18n.exists(k)) : "";
          return (
            <OpenRow
              key={finding.id}
              copy={null}
              lead={formatWhen(finding.applied_at)}
              title={finding.condition_key}
              status={<StatusWord tone={OUTCOME_TONE[outcome]}>{t(`activity.triage.auto.outcome.${outcome}`)}</StatusWord>}
              first={sentence}
              action={
                canWrite && finding.can_undo ? (
                  <Button variant="secondary" size="sm" disabled={undo.isPending} onClick={() => undo.mutate(finding.id)}>
                    {undo.isPending ? t("activity.triage.option.undoPending") : t("activity.triage.option.undo")}
                  </Button>
                ) : undefined
              }
            />
          );
        })}
      </OpenRows>
      {undo.error ? <p className="error">{undo.error.message}</p> : null}
      {relevant.length > 0 ? (
        <>
          <h3>{t("activity.triage.auto.kindsTitle")}</h3>
          <ul className={styles.options}>
            {relevant.map((p) => (
              <PatternRow key={p.pattern} pattern={p} canWrite={canWrite} />
            ))}
          </ul>
        </>
      ) : null}
    </>
  );
}
