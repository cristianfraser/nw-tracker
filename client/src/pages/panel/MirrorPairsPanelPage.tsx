import { useEffect, useRef, useState, type ReactNode } from "react";
import { invalidateResources, resources } from "../../queries/resources";
import { Link } from "react-router-dom";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { api } from "../../api";
import { cn } from "../../cn";
import { formatGroupedDecimalTrimmed, formatMoney } from "../../format";
import { formatCheckingPesos } from "../../formatNative";
import { shownNameText } from "../../i18n";
import { useMovementMirrorCandidates } from "../../queries/hooks";
import { PageGridTile } from "../../components/layout/PageGridTile";
import { ConfirmDialog } from "../../components/ui/ConfirmDialog";
import { loadableClass } from "../../components/ui/Loadable";
import { Pill } from "../../components/ui/Pill";
import { Button } from "@crfrsr/ui";
import type {
  CcPaymentMirrorCandidateDto,
  CcPaymentMirrorRefDto,
  ConfirmedMirrorPair,
  MergedMirrorPair,
  MirrorLegDto,
  MirrorPairCandidate,
  MirrorPairRef,
  MirrorPairSection,
  MirrorRouteGroup,
} from "../../types";
import styles from "./MirrorPairsPanelPage.module.css";
import { LoadError } from "../../components/ui/LoadError";

function ccPairKey(p: CcPaymentMirrorCandidateDto): string {
  return `cc|${p.out.movement_id}|${p.evidence.statement_line_id ?? ""}|${p.evidence.statement_id ?? ""}`;
}

function ccPairRef(p: CcPaymentMirrorCandidateDto): CcPaymentMirrorRefDto {
  return {
    out_movement_id: p.out.movement_id,
    statement_line_id: p.evidence.statement_line_id,
    statement_id: p.evidence.statement_id,
  };
}

function pairKey(p: { out: MirrorLegDto; in: MirrorLegDto }): string {
  return `${p.out.movement_id}|${p.in.movement_id}`;
}

function pairRef(p: { out: MirrorLegDto; in: MirrorLegDto }): MirrorPairRef {
  return { out_movement_id: p.out.movement_id, in_movement_id: p.in.movement_id };
}

type MirrorPairLegs = { out: MirrorLegDto; in: MirrorLegDto };

const EMPTY_SECTION = { count: 0, routes: [] };

function sectionPairs<P>(section: MirrorPairSection<P>): P[] {
  return section.routes.flatMap((r) => r.pairs);
}

function AccountLink({ id, name }: { id: number; name: string }) {
  return <Link to={`/account/${id}`}>{name}</Link>;
}

/** A pair's flags, worded. Month-precision and linked pairs convert on the real-day checking
 * leg's date, so the bank-window re-import caveat does not apply to them. */
function pairFlags(p: MirrorPairCandidate, t: (k: string, o?: Record<string, unknown>) => string): string[] {
  const flags: string[] = [];
  if (p.linked) flags.push(t("mirrorPairs.badgeLinked"));
  if (p.own_traspaso) flags.push(t("mirrorPairs.badgeOwnTraspaso"));
  if (p.bank_prints_apart) flags.push(t("mirrorPairs.badgeBankPrintsApart"));
  if (p.renewed_amount != null) flags.push(t("mirrorPairs.badgeRenewal", { amount: formatMoney({ value: p.renewed_amount, currency: p.out.currency }) }));
  if (p.month_precision) flags.push(t("mirrorPairs.badgeMonthPrecision"));
  if (p.month_straddle) flags.push(t("mirrorPairs.badgeMonthStraddle"));
  if (!p.within_business_day_window && !p.month_precision && !p.linked) {
    flags.push(t("mirrorPairs.badgeWideGap"));
  }
  if (p.out_candidate_count > 1 || p.in_candidate_count > 1) {
    flags.push(
      t("mirrorPairs.badgeMultiCandidate", { n: Math.max(p.out_candidate_count, p.in_candidate_count) })
    );
  }
  return flags;
}

/** A leg's amount, unsigned, in the currency the pair moves. */
function legAmountText(leg: MirrorLegDto): string {
  return formatMoney({ value: Math.abs(leg.amount), currency: leg.currency });
}

/**
 * What names the pair's two rows: plain text, so assistive tech reads it whole (it is what tells same-day
 * siblings apart). On the one-line layout it is cut with an ellipsis; a click (or the tooltip)
 * shows it whole. Below the breakpoint it always wraps in full.
 */
function NamesText({ text }: { text: string | null }) {
  const [open, setOpen] = useState(false);
  if (!text) return <span className={cn(styles.note, styles.noteNone)}>—</span>;
  return (
    // The full text is always in the DOM for assistive tech; the click only unfolds the visual cut.
    // react-doctor-disable-next-line react-doctor/click-events-have-key-events
    // react-doctor-disable-next-line react-doctor/no-static-element-interactions
    <span
      className={cn(styles.note, open && styles.noteOpen)}
      title={open ? undefined : text}
      onClick={() => setOpen((o) => !o)}
    >
      {text}
    </span>
  );
}

function SelectionCheckbox({
  keys,
  unchecked,
  onSet,
  label,
}: {
  keys: string[];
  unchecked: Set<string>;
  onSet: (keys: string[], on: boolean) => void;
  label: string;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const selected = keys.filter((k) => !unchecked.has(k)).length;
  const all = selected === keys.length;
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = selected > 0 && !all;
  }, [selected, all]);
  return (
    <input
      ref={ref}
      type="checkbox"
      checked={all}
      onChange={() => onSet(keys, !all)}
      aria-label={label}
    />
  );
}

/** Selects or clears every pair of a section (shown when it has more than one route). */
function SectionSelectAll(props: { keys: string[]; unchecked: Set<string>; onSet: (keys: string[], on: boolean) => void }) {
  const { t } = useTranslation();
  return (
    <label className={styles.selectAll}>
      <SelectionCheckbox {...props} label={t("mirrorPairs.selectAll")} />
      <span data-focus-label="">{t("mirrorPairs.selectAll")}</span>
    </label>
  );
}

/** One pair as the list draws it (every field already rendered). */
type PairRowItem = {
  key: string;
  check: ReactNode | null;
  from: string;
  to: string | null;
  amount: string;
  /** Units the pair moves («12,3 cuotas»), in the flexible column so the amount column stays narrow. */
  units: string | null;
  flags: string[];
  names: string | null;
  actions: ReactNode | null;
  alternatives: ReactNode | null;
};

function PairRow({ item }: { item: PairRowItem }) {
  return (
    <li className={styles.row}>
        {item.check != null ? <span className={styles.check}>{item.check}</span> : null}
        <span className={cn("mono", styles.dates)}>
          {item.from}
          {item.to != null ? <span className={styles.datesTo}> → {item.to}</span> : null}
        </span>
        <span className={cn("mono", styles.amount)}>{item.amount}</span>
        <span className={styles.info}>
          {item.units != null ? <span className={styles.units}>{item.units}</span> : null}
          {item.flags.map((f) => (
            <Pill key={f} size="small" uppercase={false} label={f} />
          ))}
          <NamesText text={item.names} />
        </span>
        {item.actions != null ? <span className={styles.actions}>{item.actions}</span> : null}
        {item.alternatives}
      </li>
  );
}

function RouteBlock<P>({
  route,
  check,
  actions,
  rows,
}: {
  route: MirrorRouteGroup<P>;
  check: ReactNode | null;
  actions: boolean;
  rows: PairRowItem[];
}) {
  return (
    <div className={cn(styles.route, actions ? styles.routeActions : styles.routeChecks)}>
      <div className={styles.routeHead}>
        {check}
        <AccountLink id={route.from.account_id} name={route.from.account_name} />
        <span className={styles.arrow}>→</span>
        <AccountLink id={route.to.account_id} name={route.to.account_name} />
        <span className={styles.routeCount}>· {route.count}</span>
      </div>
      <ul
        data-select-list=""
        role="list"
        className={cn(styles.list, check != null && styles.listCheck, actions && styles.listActions)}
      >
        {rows.map((r) => (
          <PairRow key={r.key} item={r} />
        ))}
      </ul>
    </div>
  );
}

export function MirrorPairsPanelPage() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { data, error, isPending } = useMovementMirrorCandidates();
  const [unchecked, setUnchecked] = useState<Set<string>>(new Set());
  const [ccUnchecked, setCcUnchecked] = useState<Set<string>>(new Set());
  const [confirmBatch, setConfirmBatch] = useState(false);
  const [confirmCcBatch, setConfirmCcBatch] = useState(false);
  const [confirmSingle, setConfirmSingle] = useState<MirrorPairLegs | null>(null);
  const [showConfirmed, setShowConfirmed] = useState(false);
  /** A confirmed pair to undo; `with` is the credit its withdrawal is paired with instead. */
  const [confirmUndo, setConfirmUndo] = useState<{ pair: ConfirmedMirrorPair; with: MirrorLegDto | null } | null>(null);
  const [confirmUnlink, setConfirmUnlink] = useState<{ out: MirrorLegDto; deposit: MirrorLegDto } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // Conversion rewrites movements — balances, flows, reconciliation, and dashboards all shift.
  const invalidateAll = () => invalidateResources(queryClient, resources.everything());

  const convert = useMutation({
    mutationFn: (pairs: MirrorPairRef[]) => api.convertMovementMirrors(pairs),
    onSuccess: (result) => {
      const n = result.refused.length;
      setActionError(n === 0 ? null : n === 1 ? t("mirrorPairs.refusedSomeOne") : t("mirrorPairs.refusedSome", { n }));
      invalidateAll();
    },
    onError: (e) => setActionError(e instanceof Error ? e.message : String(e)),
  });
  const reject = useMutation({
    mutationFn: (pairs: MirrorPairRef[]) => api.rejectMovementMirrors(pairs),
    onSuccess: () => {
      setActionError(null);
      invalidateResources(queryClient, resources.movementMirrors());
    },
    onError: (e) => setActionError(e instanceof Error ? e.message : String(e)),
  });
  const undoAutomatic = useMutation({
    mutationFn: (transferMovementId: number) => api.undoAutomaticMovementMirror(transferMovementId),
    onSuccess: () => {
      setActionError(null);
      invalidateAll();
    },
    onError: (e) => setActionError(e instanceof Error ? e.message : String(e)),
  });
  const undoConfirmed = useMutation({
    mutationFn: (u: { transfer: number; pairWith: number | null }) => api.undoConfirmedMovementMirror(u.transfer, u.pairWith),
    onSuccess: () => {
      setActionError(null);
      invalidateAll();
    },
    onError: (e) => setActionError(e instanceof Error ? e.message : String(e)),
  });
  const unlinkDeposit = useMutation({
    mutationFn: (l: { debit: number; deposit: number }) => api.unlinkHandDeposit(l.debit, l.deposit),
    onSuccess: () => {
      setActionError(null);
      invalidateAll();
    },
    onError: (e) => setActionError(e instanceof Error ? e.message : String(e)),
  });
  const unreject = useMutation({
    mutationFn: (pairs: MirrorPairRef[]) => api.unrejectMovementMirrors(pairs),
    onSuccess: () => invalidateResources(queryClient, resources.movementMirrors()),
    onError: (e) => setActionError(e instanceof Error ? e.message : String(e)),
  });
  const convertCc = useMutation({
    mutationFn: (pairs: CcPaymentMirrorRefDto[]) => api.convertCcPaymentMirrors(pairs),
    onSuccess: () => {
      setActionError(null);
      invalidateAll();
    },
    onError: (e) => setActionError(e instanceof Error ? e.message : String(e)),
  });

  if (error) {
    return <LoadError error={error} />;
  }

  const high: MirrorPairSection<MirrorPairCandidate> = data?.high ?? EMPTY_SECTION;
  const ambiguous: MirrorPairSection<MirrorPairCandidate> = data?.ambiguous ?? EMPTY_SECTION;
  const blocked: MirrorPairSection<MirrorPairCandidate> = data?.blocked ?? EMPTY_SECTION;
  const cc: MirrorPairSection<CcPaymentMirrorCandidateDto> = data?.cc_payments ?? EMPTY_SECTION;
  const automatic: MirrorPairSection<MergedMirrorPair> = data?.automatic ?? EMPTY_SECTION;
  const confirmed: MirrorPairSection<ConfirmedMirrorPair> = data?.confirmed ?? EMPTY_SECTION;
  const rejected = data?.rejected ?? [];

  const selectedHigh = sectionPairs(high).filter((p) => !unchecked.has(pairKey(p)));
  const selectedCc = sectionPairs(cc).filter((p) => !ccUnchecked.has(ccPairKey(p)));
  const busy = convert.isPending || reject.isPending || unreject.isPending || convertCc.isPending || undoAutomatic.isPending || undoConfirmed.isPending || unlinkDeposit.isPending;

  const setKeys =
    (set: (f: (prev: Set<string>) => Set<string>) => void) => (keys: string[], on: boolean) =>
      set((prev) => {
        const next = new Set(prev);
        for (const k of keys) {
          if (on) next.delete(k);
          else next.add(k);
        }
        return next;
      });
  const setHigh = setKeys(setUnchecked);
  const setCc = setKeys(setCcUnchecked);

  const pairCheckbox = (
    key: string,
    set: Set<string>,
    onSet: (keys: string[], on: boolean) => void,
    pair: string
  ) => (
    <input
      type="checkbox"
      checked={!set.has(key)}
      onChange={() => onSet([key], set.has(key))}
      aria-label={t("mirrorPairs.selectPair", { pair })}
    />
  );

  /** What names a pair to assistive tech: its date, amount and accounts. */
  const pairName = (date: string, amount: string, from: string, to: string) =>
    t("mirrorPairs.pairName", { date, amount, from, to });
  const routeName = (r: MirrorRouteGroup<unknown>) =>
    t("mirrorPairs.routeName", { from: r.from.account_name, to: r.to.account_name });

  const legUnits = (p: MirrorPairCandidate) => {
    const units = p.out.units_delta;
    return units != null && units !== 0
      ? t("mirrorPairs.units", { n: formatGroupedDecimalTrimmed(units) })
      : null;
  };

  const legNames = (p: MirrorPairLegs) => {
    const parts = [p.out.name, p.in.name].flatMap((n) => (n == null ? [] : [shownNameText(n)]));
    return parts.length === 0 ? null : parts.join(" · ");
  };

  const legRow = (p: MirrorPairCandidate, mode: "high" | "ambiguous" | "blocked"): PairRowItem => {
    const alts = [
      ...p.out_alternatives.map((a) => ({ alt: a, side: "out" as const })),
      ...p.in_alternatives.map((a) => ({ alt: a, side: "in" as const })),
    ];
    const name = pairName(p.out.occurred_on, legAmountText(p.out), p.out.account_name, p.in.account_name);
    return {
      key: pairKey(p),
      check: mode === "high" ? pairCheckbox(pairKey(p), unchecked, setHigh, name) : null,
      from: p.out.occurred_on,
      to: p.gap_days > 0 ? p.in.occurred_on : null,
      amount: legAmountText(p.out),
      units: legUnits(p),
      flags: p.blocked_reason ? [t(`mirrorPairs.blockedReason.${p.blocked_reason}`), ...pairFlags(p, t)] : pairFlags(p, t),
      names: legNames(p),
      actions:
        mode === "blocked" ? (
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            aria-label={t("mirrorPairs.rejectPair", { pair: name })}
            onClick={() => reject.mutate([pairRef(p)])}
          >
            {t("mirrorPairs.reject")}
          </Button>
        ) : mode === "ambiguous" ? (
          <>
            <Button
              size="sm"
              disabled={busy}
              aria-label={t("mirrorPairs.approvePair", { pair: name })}
              onClick={() => setConfirmSingle(p)}
            >
              {t("mirrorPairs.approve")}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              aria-label={t("mirrorPairs.rejectPair", { pair: name })}
              onClick={() => reject.mutate([pairRef(p)])}
            >
              {t("mirrorPairs.reject")}
            </Button>
          </>
        ) : null,
      alternatives:
        mode === "blocked"
          ? p.hand_linked_deposits.length === 0
            ? null
            : p.hand_linked_deposits.map((leg) => (
                <div key={leg.movement_id} className={styles.alt}>
                  <span className={styles.altLabel}>{t("mirrorPairs.linkedDeposit")}</span>
                  <span className="mono">{leg.occurred_on}</span>
                  <AccountLink id={leg.account_id} name={leg.account_name} />
                  <span className="mono">{legAmountText(leg)}</span>
                  <NamesText text={leg.name && shownNameText(leg.name)} />
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busy}
                    aria-label={t("mirrorPairs.unlinkDepositFor", { leg: `${leg.occurred_on} ${leg.account_name}`, pair: name })}
                    onClick={() => setConfirmUnlink({ out: p.out, deposit: leg })}
                  >
                    {t("mirrorPairs.unlinkDeposit")}
                  </Button>
                </div>
              ))
          : alts.length === 0
          ? null
          : alts.map(({ alt, side }) => (
              <div key={`${side}|${alt.leg.movement_id}`} className={styles.alt}>
                <span className={styles.altLabel}>
                  {t(side === "out" ? "mirrorPairs.altOut" : "mirrorPairs.altIn")}
                </span>
                <span className="mono">{alt.leg.occurred_on}</span>
                {/* Only a deposit's renewal is offered lines of other pesos. */}
                {p.renewed_amount != null ? <span className="mono">{legAmountText(alt.leg)}</span> : null}
                <AccountLink id={alt.leg.account_id} name={alt.leg.account_name} />
                <NamesText text={alt.leg.name && shownNameText(alt.leg.name)} />
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  aria-label={t("mirrorPairs.useAlternativeFor", {
                    leg: `${alt.leg.occurred_on} ${alt.leg.account_name}`,
                    pair: name,
                  })}
                  onClick={() =>
                    setConfirmSingle(side === "out" ? { out: alt.leg, in: p.in } : { out: p.out, in: alt.leg })
                  }
                >
                  {t("mirrorPairs.useAlternative")}
                </Button>
              </div>
            )),
    };
  };

  const automaticRow = (p: MergedMirrorPair): PairRowItem => ({
    key: String(p.transfer_movement_id),
    check: null,
    from: p.out.occurred_on,
    to: null,
    amount: legAmountText(p.out),
    units: null,
    flags: [],
    names: legNames(p),
    actions: (
      <Button
        size="sm"
        variant="secondary"
        disabled={busy}
        aria-label={t("mirrorPairs.undoPair", {
          pair: pairName(p.out.occurred_on, legAmountText(p.out), p.out.account_name, p.in.account_name),
        })}
        onClick={() => undoAutomatic.mutate(p.transfer_movement_id)}
      >
        {t("mirrorPairs.undo")}
      </Button>
    ),
    alternatives: null,
  });

  const confirmedRow = (p: ConfirmedMirrorPair): PairRowItem => {
    const name = pairName(p.out.occurred_on, legAmountText(p.out), p.out.account_name, p.in.account_name);
    return {
      key: String(p.transfer_movement_id),
      check: null,
      from: p.out.occurred_on,
      to: p.in.occurred_on !== p.out.occurred_on ? p.in.occurred_on : null,
      amount: legAmountText(p.out),
      units: null,
      flags: [],
      names: legNames(p),
      actions: (
        <Button
          size="sm"
          variant="secondary"
          disabled={busy}
          aria-label={t("mirrorPairs.undoPair", { pair: name })}
          onClick={() => setConfirmUndo({ pair: p, with: null })}
        >
          {t("mirrorPairs.undo")}
        </Button>
      ),
      alternatives:
        p.other_inflows.length === 0
          ? null
          : p.other_inflows.map((leg) => (
              <div key={leg.movement_id} className={styles.alt}>
                <span className={styles.altLabel}>{t("mirrorPairs.altCredit")}</span>
                <span className="mono">{leg.occurred_on}</span>
                <AccountLink id={leg.account_id} name={leg.account_name} />
                <NamesText text={leg.name && shownNameText(leg.name)} />
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  aria-label={t("mirrorPairs.repairWithFor", { leg: `${leg.occurred_on} ${leg.account_name}`, pair: name })}
                  onClick={() => setConfirmUndo({ pair: p, with: leg })}
                >
                  {t("mirrorPairs.repairWith")}
                </Button>
              </div>
            )),
    };
  };

  const ccRow = (p: CcPaymentMirrorCandidateDto): PairRowItem => ({
    key: ccPairKey(p),
    check: pairCheckbox(
      ccPairKey(p),
      ccUnchecked,
      setCc,
      pairName(
        p.out.occurred_on,
        formatCheckingPesos(p.evidence.amount_clp),
        p.out.account_name,
        p.evidence.cc_account_name
      )
    ),
    from: p.out.occurred_on,
    to: p.skew_days !== 0 ? p.evidence.pago_iso : null,
    amount: formatCheckingPesos(p.evidence.amount_clp),
    units: null,
    flags: p.skew_days !== 0 ? [t("mirrorPairs.badgeSkew", { n: Math.abs(p.skew_days) })] : [],
    names: p.out.name ? `${shownNameText(p.out.name)} · ${p.evidence.label}` : p.evidence.label,
    actions: null,
    alternatives: null,
  });

  return (
    <PageGridTile id="mirror-pairs" className={loadableClass(isPending)}>
      <h2>{t("mirrorPairs.title")}</h2>
      {actionError ? <p className="error">{actionError}</p> : null}

      <h3>{t("mirrorPairs.highTitle", { n: high.count })}</h3>
      {high.count === 0 && !isPending ? (
        <p className="muted">{t("mirrorPairs.emptyHigh")}</p>
      ) : (
        <>
          {high.routes.length > 1 ? (
            <SectionSelectAll keys={sectionPairs(high).map(pairKey)} unchecked={unchecked} onSet={setHigh} />
          ) : null}
          {high.routes.map((route) => (
            <RouteBlock
              key={`${route.from.account_id}|${route.to.account_id}`}
              route={route}
              check={
                <SelectionCheckbox
                  keys={route.pairs.map(pairKey)}
                  unchecked={unchecked}
                  onSet={setHigh}
                  label={t("mirrorPairs.selectRoute", { route: routeName(route) })}
                />
              }
              actions={false}
              rows={route.pairs.map((p) => legRow(p, "high"))}
            />
          ))}
          <p>
            <Button disabled={busy || selectedHigh.length === 0} onClick={() => setConfirmBatch(true)}>
              {t("mirrorPairs.convertSelected", { n: selectedHigh.length })}
            </Button>
          </p>
        </>
      )}

      <h3>{t("mirrorPairs.ambiguousTitle", { n: ambiguous.count })}</h3>
      {ambiguous.count === 0 && !isPending ? (
        <p className="muted">{t("mirrorPairs.emptyAmbiguous")}</p>
      ) : (
        ambiguous.routes.map((route) => (
          <RouteBlock
            key={`${route.from.account_id}|${route.to.account_id}`}
            route={route}
            check={null}
            actions
            rows={route.pairs.map((p) => legRow(p, "ambiguous"))}
          />
        ))
      )}

      {blocked.count > 0 ? (
        <>
          <h3>{t("mirrorPairs.blockedTitle", { n: blocked.count })}</h3>
          <p className="muted">{t("mirrorPairs.blockedHint")}</p>
          {blocked.routes.map((route) => (
            <RouteBlock
              key={`${route.from.account_id}|${route.to.account_id}`}
              route={route}
              check={null}
              actions
              rows={route.pairs.map((p) => legRow(p, "blocked"))}
            />
          ))}
        </>
      ) : null}

      <h3>{t("mirrorPairs.ccTitle", { n: cc.count })}</h3>
      {cc.count === 0 && !isPending ? (
        <p className="muted">{t("mirrorPairs.emptyCc")}</p>
      ) : (
        <>
          {cc.routes.length > 1 ? (
            <SectionSelectAll keys={sectionPairs(cc).map(ccPairKey)} unchecked={ccUnchecked} onSet={setCc} />
          ) : null}
          {cc.routes.map((route) => (
            <RouteBlock
              key={`${route.from.account_id}|${route.to.account_id}`}
              route={route}
              check={
                <SelectionCheckbox
                  keys={route.pairs.map(ccPairKey)}
                  unchecked={ccUnchecked}
                  onSet={setCc}
                  label={t("mirrorPairs.selectRoute", { route: routeName(route) })}
                />
              }
              actions={false}
              rows={route.pairs.map(ccRow)}
            />
          ))}
          <p>
            <Button disabled={busy || selectedCc.length === 0} onClick={() => setConfirmCcBatch(true)}>
              {t("mirrorPairs.convertSelected", { n: selectedCc.length })}
            </Button>
          </p>
        </>
      )}

      {automatic.count > 0 ? (
        <>
          <h3>{t("mirrorPairs.automaticTitle", { n: automatic.count })}</h3>
          <p className="muted">{t("mirrorPairs.automaticHint")}</p>
          {automatic.routes.map((route) => (
            <RouteBlock
              key={`${route.from.account_id}|${route.to.account_id}`}
              route={route}
              check={null}
              actions
              rows={route.pairs.map(automaticRow)}
            />
          ))}
        </>
      ) : null}

      {confirmed.count > 0 ? (
        <>
          <h3>{t("mirrorPairs.confirmedTitle", { n: confirmed.count })}</h3>
          <p className="muted">{t("mirrorPairs.confirmedHint")}</p>
          <p>
            <Button size="sm" variant="secondary" aria-expanded={showConfirmed} onClick={() => setShowConfirmed((v) => !v)}>
              {t(showConfirmed ? "mirrorPairs.hideConfirmed" : "mirrorPairs.showConfirmed")}
            </Button>
          </p>
          {showConfirmed
            ? confirmed.routes.map((route) => (
                <RouteBlock
                  key={`${route.from.account_id}|${route.to.account_id}`}
                  route={route}
                  check={null}
                  actions
                  rows={route.pairs.map(confirmedRow)}
                />
              ))
            : null}
        </>
      ) : null}

      {rejected.length > 0 ? (
        <>
          <h3>{t("mirrorPairs.rejectedTitle", { n: rejected.length })}</h3>
          <ul className={styles.rejected}>
            {rejected.map((p) => (
              <li key={pairKey(p)}>
                <span className="mono">{p.out.occurred_on}</span>
                <span>
                  {p.out.account_name} → {p.in.account_name}
                </span>
                <span className="mono">{legAmountText(p.out)}</span>
                <Button size="sm" variant="secondary" disabled={busy} onClick={() => unreject.mutate([pairRef(p)])}>
                  {t("mirrorPairs.restore")}
                </Button>
              </li>
            ))}
          </ul>
        </>
      ) : null}

      <ConfirmDialog
        open={confirmCcBatch}
        title={t("mirrorPairs.confirmCcBatchTitle")}
        message={t("mirrorPairs.confirmCcBatchMessage", { n: selectedCc.length })}
        confirmLabel={t("mirrorPairs.confirmConvert")}
        cancelLabel={t("mirrorPairs.confirmCancel")}
        confirmDisabled={busy}
        onConfirm={() => {
          setConfirmCcBatch(false);
          convertCc.mutate(selectedCc.map(ccPairRef));
        }}
        onCancel={() => setConfirmCcBatch(false)}
      />
      <ConfirmDialog
        open={confirmBatch}
        title={t("mirrorPairs.confirmBatchTitle")}
        message={t("mirrorPairs.confirmBatchMessage", { n: selectedHigh.length })}
        confirmLabel={t("mirrorPairs.confirmConvert")}
        cancelLabel={t("mirrorPairs.confirmCancel")}
        confirmDisabled={busy}
        onConfirm={() => {
          setConfirmBatch(false);
          convert.mutate(selectedHigh.map(pairRef));
        }}
        onCancel={() => setConfirmBatch(false)}
      />
      <ConfirmDialog
        open={confirmSingle != null}
        title={t("mirrorPairs.confirmSingleTitle")}
        message={
          confirmSingle
            ? t("mirrorPairs.confirmSingleMessage", {
                from: confirmSingle.out.account_name,
                to: confirmSingle.in.account_name,
                amount: legAmountText(confirmSingle.out),
              })
            : ""
        }
        confirmLabel={t("mirrorPairs.confirmConvert")}
        cancelLabel={t("mirrorPairs.confirmCancel")}
        confirmDisabled={busy}
        onConfirm={() => {
          if (confirmSingle) convert.mutate([pairRef(confirmSingle)]);
          setConfirmSingle(null);
        }}
        onCancel={() => setConfirmSingle(null)}
      />
      <ConfirmDialog
        open={confirmUnlink != null}
        title={t("mirrorPairs.confirmUnlinkTitle")}
        message={
          confirmUnlink
            ? t("mirrorPairs.confirmUnlinkMessage", {
                amount: legAmountText(confirmUnlink.out),
                date: confirmUnlink.out.occurred_on,
                depositAmount: legAmountText(confirmUnlink.deposit),
                depositDate: confirmUnlink.deposit.occurred_on,
                to: confirmUnlink.deposit.account_name,
              })
            : ""
        }
        confirmLabel={t("mirrorPairs.unlinkDeposit")}
        cancelLabel={t("mirrorPairs.confirmCancel")}
        confirmDisabled={busy}
        onConfirm={() => {
          if (confirmUnlink) unlinkDeposit.mutate({ debit: confirmUnlink.out.movement_id, deposit: confirmUnlink.deposit.movement_id });
          setConfirmUnlink(null);
        }}
        onCancel={() => setConfirmUnlink(null)}
      />
      <ConfirmDialog
        open={confirmUndo != null}
        title={t(confirmUndo?.with != null ? "mirrorPairs.confirmRepairTitle" : "mirrorPairs.confirmUndoTitle")}
        message={
          confirmUndo
            ? t(confirmUndo.with != null ? "mirrorPairs.confirmRepairMessage" : "mirrorPairs.confirmUndoMessage", {
                from: confirmUndo.pair.out.account_name,
                to: (confirmUndo.with ?? confirmUndo.pair.in).account_name,
                amount: legAmountText(confirmUndo.pair.out),
                date: confirmUndo.pair.in.occurred_on,
                newDate: confirmUndo.with?.occurred_on ?? "",
              })
            : ""
        }
        confirmLabel={t(confirmUndo?.with != null ? "mirrorPairs.repairWith" : "mirrorPairs.undo")}
        cancelLabel={t("mirrorPairs.confirmCancel")}
        confirmDisabled={busy}
        onConfirm={() => {
          if (confirmUndo) {
            undoConfirmed.mutate({ transfer: confirmUndo.pair.transfer_movement_id, pairWith: confirmUndo.with?.movement_id ?? null });
          }
          setConfirmUndo(null);
        }}
        onCancel={() => setConfirmUndo(null)}
      />
    </PageGridTile>
  );
}
