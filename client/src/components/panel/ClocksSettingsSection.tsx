import { useId, useRef, useState, type KeyboardEvent } from "react";
import { DASHBOARD_CLOCKS_MAX } from "nw-tracker-contracts/requests/dashboardClocks";
import { cn } from "../../cn";
import {
  clocksPutBody,
  draftsFromClocks,
  moveClock,
  searchClockCities,
  type ClockCity,
  type ClockDraft,
} from "../../clockCities";
import { formatUtcOffset } from "../../formatDateLabel";
import { useTranslation } from "../../i18n";
import { useDashboardClocks, useMarkets, useSaveDashboardClocks } from "../../queries/hooks";
import { queryLoadError, queryShowsLoading } from "../../queries/pageShapeReady";
import type { MarketOptionDto } from "../../types";
import { useMinuteNow } from "../../useMinuteNow";
import { loadableClass } from "../ui/Loadable";
import styles from "./ClocksSettingsSection.module.css";

/** How many cities the search lists at once. */
const CITY_RESULTS = 8;

/**
 * Settings «Clocks» (docs/history/dashboard-mobile-redesign-plan.md phase 4): the dashboard's world clocks
 * as rows — order (up / down), name, UTC offset now, the market it follows (dims while closed) and
 * whether it shows, or removed — and «Add a city» from a fixed list (`CLOCK_CITIES`). Every change
 * is saved at once (`PUT /api/dashboard/clocks`, the whole list), one request at a time: a change
 * made while one is out is sent after it, so the last one wins. The list on screen is the change
 * until the server answers; an error shows and the list goes back to the server's. The demo is
 * read-only: the section is left out there (its caller).
 */
export function ClocksSettingsSection() {
  const { t } = useTranslation();
  const clocksQuery = useDashboardClocks();
  const marketsQuery = useMarkets();
  const save = useSaveDashboardClocks();
  const now = new Date(useMinuteNow());
  /** The list being saved (shown instead of the server's until the last save settles). */
  const [pending, setPending] = useState<ClockDraft[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const queued = useRef<ClockDraft[] | null>(null);
  const [query, setQuery] = useState("");
  const searchId = useId();
  /** Keys of the rows added since the page opened (a stored row's key is its id). */
  const addedCount = useRef(0);

  const rows = pending ?? (clocksQuery.data ? draftsFromClocks(clocksQuery.data.clocks) : []);
  const markets = marketsQuery.data?.markets ?? [];
  const loadError = queryLoadError(clocksQuery) ?? queryLoadError(marketsQuery);
  const loading = queryShowsLoading(clocksQuery) || queryShowsLoading(marketsQuery);

  const send = (list: ClockDraft[]) => {
    if (inFlight.current) {
      queued.current = list;
      return;
    }
    inFlight.current = true;
    save.mutate(clocksPutBody(list), {
      onSuccess: () => setError(null),
      onError: (e) => {
        queued.current = null;
        setError(e instanceof Error ? e.message : String(e));
      },
      onSettled: () => {
        inFlight.current = false;
        const next = queued.current;
        queued.current = null;
        if (next) send(next);
        else setPending(null);
      },
    });
  };
  const change = (list: ClockDraft[]) => {
    setPending(list);
    send(list);
  };
  const update = (index: number, patch: Partial<ClockDraft>) =>
    change(rows.map((r, i) => (i === index ? { ...r, ...patch } : r)));

  /** « · NYSE» for a city whose default market the server has; nothing otherwise. */
  const marketLabel = (id: string | null) => {
    const m = id == null ? undefined : markets.find((x) => x.id === id);
    return m ? ` · ${m.label}` : "";
  };
  const cityName = (c: ClockCity) => t(`panelSettings.clocks.cities.${c.id}`);
  const results = query.trim() === "" ? [] : searchClockCities(query, cityName).slice(0, CITY_RESULTS);
  const full = rows.length >= DASHBOARD_CLOCKS_MAX;
  const addCity = (c: ClockCity) => {
    if (full) return;
    const marketId = c.marketId != null && markets.some((m) => m.id === c.marketId) ? c.marketId : null;
    change([
      ...rows,
      { key: `new:${c.id}:${++addedCount.current}`, label: cityName(c), time_zone: c.timeZone, market_id: marketId, shown: true },
    ]);
    setQuery("");
  };

  return (
    <section className={styles.frame}>
      <h2>{t("panelSettings.clocks.title")}</h2>
      <p className={cn("muted", styles.what)}>{t("panelSettings.clocks.what")}</p>
      {loadError ? (
        <p className="error">{loadError instanceof Error ? loadError.message : t("common.loadFailed")}</p>
      ) : (
        <div className={loadableClass(loading)}>
          {rows.length === 0 && !loading ? <p className="muted">{t("panelSettings.clocks.empty")}</p> : null}
          {rows.length > 0 ? (
            <ul className={styles.rows}>
              <li className={cn(styles.row, styles.head)} aria-hidden="true">
                <span />
                <span>{t("panelSettings.clocks.city")}</span>
                <span>{t("panelSettings.clocks.utc")}</span>
                <span>{t("panelSettings.clocks.market")}</span>
                <span>{t("panelSettings.clocks.show")}</span>
                <span />
              </li>
              {rows.map((row, i) => (
                <ClockRow
                  key={row.key}
                  row={row}
                  offset={formatUtcOffset(now, row.time_zone)}
                  markets={markets}
                  first={i === 0}
                  last={i === rows.length - 1}
                  onMove={(step) => change(moveClock(rows, i, step))}
                  onChange={(patch) => update(i, patch)}
                  onRemove={() => change(rows.filter((_, j) => j !== i))}
                />
              ))}
            </ul>
          ) : null}
          <div className={styles.add}>
            <label className={styles.addLabel} htmlFor={searchId}>
              {t("panelSettings.clocks.add")}
            </label>
            <input
              id={searchId}
              type="search"
              className={styles.search}
              value={query}
              disabled={full}
              placeholder={t("panelSettings.clocks.searchPlaceholder")}
              autoComplete="off"
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                const firstResult = results[0];
                if (e.key === "Enter" && firstResult) {
                  e.preventDefault();
                  addCity(firstResult);
                }
              }}
            />
            {full ? <span className="muted">{t("panelSettings.clocks.max", { n: DASHBOARD_CLOCKS_MAX })}</span> : null}
          </div>
          {query.trim() !== "" ? (
            results.length > 0 ? (
              <ul className={styles.results} aria-label={t("panelSettings.clocks.results")}>
                {results.map((c) => (
                  <li key={c.id}>
                    <button type="button" className={styles.result} onClick={() => addCity(c)}>
                      <span>{cityName(c)}</span>
                      <span className="muted mono">
                        {formatUtcOffset(now, c.timeZone)}
                        {marketLabel(c.marketId)}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted">{t("panelSettings.clocks.noMatch")}</p>
            )
          ) : null}
          {error ? <p className="error">{error}</p> : null}
        </div>
      )}
    </section>
  );
}

function ClockRow({
  row,
  offset,
  markets,
  first,
  last,
  onMove,
  onChange,
  onRemove,
}: {
  row: ClockDraft;
  offset: string;
  markets: readonly MarketOptionDto[];
  first: boolean;
  last: boolean;
  onMove: (step: -1 | 1) => void;
  onChange: (patch: Partial<ClockDraft>) => void;
  onRemove: () => void;
}) {
  const { t } = useTranslation();
  // The name is typed here and saved on blur or Enter; an empty name goes back to the stored one.
  const [text, setText] = useState(row.label);
  const [seen, setSeen] = useState(row.label);
  if (row.label !== seen) {
    setSeen(row.label);
    setText(row.label);
  }
  const commit = () => {
    const label = text.trim();
    if (label === "" || label === row.label) {
      setText(row.label);
      return;
    }
    onChange({ label });
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") e.currentTarget.blur();
    if (e.key === "Escape") {
      setText(row.label);
      e.currentTarget.blur();
    }
  };
  const city = row.label;
  return (
    <li className={styles.row}>
      <span className={styles.order}>
        <button
          type="button"
          className={styles.iconButton}
          disabled={first}
          aria-label={t("panelSettings.clocks.moveUp", { city })}
          onClick={() => onMove(-1)}
        >
          ↑
        </button>
        <button
          type="button"
          className={styles.iconButton}
          disabled={last}
          aria-label={t("panelSettings.clocks.moveDown", { city })}
          onClick={() => onMove(1)}
        >
          ↓
        </button>
      </span>
      <input
        className={styles.label}
        value={text}
        maxLength={60}
        aria-label={t("panelSettings.clocks.labelAria", { city })}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={onKey}
      />
      <span className={cn("mono muted", styles.offset)}>{offset}</span>
      <select
        className={styles.market}
        value={row.market_id ?? ""}
        aria-label={t("panelSettings.clocks.marketAria", { city })}
        onChange={(e) => onChange({ market_id: e.target.value === "" ? null : e.target.value })}
      >
        <option value="">{t("panelSettings.clocks.noMarket")}</option>
        {markets.map((m) => (
          <option key={m.id} value={m.id}>
            {m.label}
          </option>
        ))}
      </select>
      <input
        type="checkbox"
        role="switch"
        className={styles.switch}
        checked={row.shown}
        aria-label={t("panelSettings.clocks.showAria", { city })}
        onChange={(e) => onChange({ shown: e.target.checked })}
      />
      <button type="button" className={styles.iconButton} aria-label={t("panelSettings.clocks.remove", { city })} onClick={onRemove}>
        ×
      </button>
    </li>
  );
}
