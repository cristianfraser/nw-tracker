import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useDeferredValue, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@crfrsr/ui";
import { api } from "../../api";
import { formatMoney } from "../../format";
import { queryKeys } from "../../queries/keys";
import { invalidateResources, resources } from "../../queries/resources";
import type { LoanCuotaCandidateLine, LoanCuotaMatcherResult } from "../../types";
import { LoanCapitalPayments } from "./LoanCapitalPayments";
import styles from "./LoanBankPayments.module.css";

/**
 * How a loan's payment shows at the bank (server `loanCuotaLinks.ts`): the matchers the person
 * declared, the bank movements tied to the loan, and the search a matcher is taken from. One list
 * rendering at every width: each row wraps. The component only picks and formats.
 */
export function LoanBankPayments({ accountId }: { accountId: number }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [search, setSearch] = useState("");
  const q = useDeferredValue(search.trim());
  const [picked, setPicked] = useState<LoanCuotaCandidateLine | null>(null);
  const [words, setWords] = useState("");
  const [preview, setPreview] = useState<LoanCuotaMatcherResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const links = useQuery({ queryKey: queryKeys.loanCuotaLinks(accountId), queryFn: () => api.loanCuotaLinks(accountId) });
  const candidates = useQuery({
    queryKey: queryKeys.loanCuotaCandidates(accountId, q),
    queryFn: () => api.loanCuotaCandidates(accountId, q),
    enabled: q.length >= 3,
  });

  const done = () => {
    setError(null);
    setPicked(null);
    setPreview(null);
    void queryClient.invalidateQueries({ queryKey: queryKeys.loanCuotaAll(accountId) });
    void invalidateResources(queryClient, resources.accountPage(accountId), resources.expenseLines(), resources.dashboardAndNav());
  };
  const onError = (e: Error) => setError(e.message);

  const previewMatcher = useMutation({
    mutationFn: (args: { line: LoanCuotaCandidateLine; pattern: string }) =>
      api.previewLoanCuotaMatcher(accountId, { purchase_key: args.line.purchase_key, pattern: args.pattern }),
    onSuccess: (result) => {
      setPreview(result);
      setError(null);
    },
    onError,
  });
  const declare = useMutation({
    mutationFn: () => api.declareLoanCuotaMatcher(accountId, { purchase_key: picked!.purchase_key, pattern: words }),
    onSuccess: done,
    onError,
  });
  const removeMatcher = useMutation({
    mutationFn: (matcherId: number) => api.removeLoanCuotaMatcher(accountId, matcherId),
    onSuccess: done,
    onError,
  });
  const setLink = useMutation({
    mutationFn: (args: { purchase_key: string; status: "linked" | "refused" }) => api.setLoanCuotaLink(accountId, args),
    onSuccess: done,
    onError,
  });
  const pickLine = useMutation({
    mutationFn: (args: { cuota: string; purchase_key: string }) => api.pickLoanCuotaLine(accountId, args),
    onSuccess: done,
    onError,
  });
  const busy = declare.isPending || removeMatcher.isPending || setLink.isPending || pickLine.isPending;
  const loadError = links.error ?? candidates.error;

  const pick = (line: LoanCuotaCandidateLine) => {
    setPicked(line);
    setWords(line.suggested_pattern);
    setPreview(null);
    previewMatcher.mutate({ line, pattern: line.suggested_pattern });
  };
  const sourceLabel = (line: LoanCuotaCandidateLine) =>
    line.source === "card" ? t("accountDetail.depto.bank.sourceCard") : t("accountDetail.depto.bank.sourceAccount");
  const lineCells = (line: LoanCuotaCandidateLine) => (
    <>
      <span>{line.date}</span>
      <span className={styles.text}>
        {line.merchant} <span className="muted">({sourceLabel(line)} · {line.account_name})</span>
      </span>
      <span className={styles.amount}>{formatMoney(line.amount)}</span>
    </>
  );

  const data = links.data;
  return (
    <div>
      <p className="muted">{t("accountDetail.depto.bank.note")}</p>
      {loadError ? <p className="error">{t("accountDetail.depto.bank.loadFailed", { error: loadError.message })}</p> : null}

      {data && data.to_pick.length > 0 ? (
        <div className={styles.block}>
          <h3>{t("accountDetail.depto.bank.toPickTitle")}</h3>
          {data.to_pick.map((p) => (
            <div key={p.cuota}>
              <p>{t("accountDetail.depto.bank.toPickNote", { cuota: p.cuota, date: p.paid_on, amount: formatMoney(p.amount) })}</p>
              <ul className={styles.rows}>
                {p.lines.map((l) => (
                  <li key={l.purchase_key} className={styles.row}>
                    {lineCells(l)}
                    <Button onClick={() => pickLine.mutate({ cuota: p.cuota, purchase_key: l.purchase_key })} disabled={busy}>
                      {t("accountDetail.depto.bank.pickThis")}
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      ) : null}

      {data ? <LoanCapitalPayments accountId={accountId} capital={data.capital} onDone={done} /> : null}

      <div className={styles.block}>
        <h3>{t("accountDetail.depto.bank.rulesTitle")}</h3>
        {data && data.matchers.length === 0 ? <p className="muted">{t("accountDetail.depto.bank.noRules")}</p> : null}
        <ul className={styles.rows}>
          {(data?.matchers ?? []).map((m) => (
            <li key={m.id} className={styles.row}>
              <span className={styles.text}>
                {t("accountDetail.depto.bank.rule", { pattern: m.pattern, account: m.paying_account_name })}
              </span>
              <Button onClick={() => removeMatcher.mutate(m.id)} disabled={busy}>
                {t("accountDetail.depto.bank.removeRule")}
              </Button>
            </li>
          ))}
        </ul>
      </div>

      <div className={styles.block}>
        <h3>{t("accountDetail.depto.bank.linkedTitle")}</h3>
        {data && data.linked.length === 0 ? <p className="muted">{t("accountDetail.depto.bank.noLinked")}</p> : null}
        <ul className={styles.rows}>
          {(data?.linked ?? []).map((l) => (
            <li key={l.purchase_key} className={styles.row}>
              {lineCells(l)}
              <span className={l.cuota == null ? "muted" : undefined}>
                {l.cuota != null
                  ? t("accountDetail.depto.bank.cuota", { cuota: l.cuota })
                  : t("accountDetail.depto.bank.awaitingDetail")}
              </span>
              <Button onClick={() => setLink.mutate({ purchase_key: l.purchase_key, status: "refused" })} disabled={busy}>
                {t("accountDetail.depto.bank.untie")}
              </Button>
            </li>
          ))}
        </ul>
      </div>

      <div className={styles.block}>
        <h3>{t("accountDetail.depto.bank.findTitle")}</h3>
        <div className={styles.search}>
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t("accountDetail.depto.bank.searchPlaceholder")}
            aria-label={t("accountDetail.depto.bank.searchPlaceholder")}
          />
        </div>
        {picked ? (
          <div className={styles.block}>
            <ul className={styles.rows}>
              <li className={styles.row}>{lineCells(picked)}</li>
            </ul>
            <div className={styles.search}>
              <input
                type="text"
                value={words}
                onChange={(e) => setWords(e.target.value)}
                onBlur={() => previewMatcher.mutate({ line: picked, pattern: words })}
                aria-label={t("accountDetail.depto.bank.words")}
              />
              <Button onClick={() => declare.mutate()} disabled={busy || words.trim() === ""}>
                {t("accountDetail.depto.bank.confirm")}
              </Button>
              <Button onClick={() => setLink.mutate({ purchase_key: picked.purchase_key, status: "linked" })} disabled={busy}>
                {t("accountDetail.depto.bank.tieOne")}
              </Button>
              <Button onClick={() => setPicked(null)} disabled={busy}>
                {t("common.cancel")}
              </Button>
            </div>
            {preview ? (
              <>
                <p className="muted">
                  {t("accountDetail.depto.bank.previewTitle", { account: picked.account_name, count: preview.lines.length })}
                </p>
                <ul className={styles.rows}>
                  {preview.lines.map((l) => (
                    <li key={l.purchase_key} className={styles.row}>
                      {lineCells(l)}
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
          </div>
        ) : (
          <>
            {candidates.data && candidates.data.lines.length === 0 ? (
              <p className="muted">{t("accountDetail.depto.bank.noCandidates")}</p>
            ) : null}
            <ul className={styles.rows}>
              {(candidates.data?.lines ?? []).map((l) => (
                <li key={l.purchase_key} className={styles.row}>
                  {lineCells(l)}
                  <Button onClick={() => pick(l)} disabled={busy}>
                    {t("accountDetail.depto.bank.pick")}
                  </Button>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
      {error ? <p className="error">{error}</p> : null}
    </div>
  );
}
