import { useState } from "react";
import { FundNamesOnFile } from "../../components/messages/FundNamesOnFile";
import { PageGridTile } from "../../components/layout/PageGridTile";
import { OpenRow, OpenRows, RowFacts } from "../../components/ui/OpenRows";
import { formatDateTimeLabel } from "../../formatDateLabel";
import { formatGroupedDecimal } from "../../format";
import { useTranslation } from "../../i18n";
import { useBrokerCatalogIssuers, useBrokerFundNames } from "../../queries/hooks";
import { queryLoadError, queryShowsLoading } from "../../queries/pageShapeReady";
import type {
  CatalogBuyableFilter,
  CatalogIssuerAsset,
  CatalogIssuerCount,
  CatalogIssuerGroup,
  CatalogIssuerSitus,
  CatalogMarketFilter,
} from "../../types";

const MARKETS: CatalogMarketFilter[] = ["all", "US", "CL"];
const BUYABLE: CatalogBuyableFilter[] = ["all", "buyable"];
const SITUS: Array<CatalogIssuerSitus | "all"> = ["all", "us", "foreign", "unknown", "no_facts"];

/** Literal keys, so the key-integrity test sees each one. */
const SITUS_KEY: Record<CatalogIssuerSitus | "all", string> = {
  all: "catalogs.situs.all",
  us: "catalogs.situs.us",
  foreign: "catalogs.situs.foreign",
  unknown: "catalogs.situs.unknown",
  no_facts: "catalogs.situs.no_facts",
};
const MARKET_KEY: Record<CatalogMarketFilter, string> = { all: "catalogs.markets.all", US: "catalogs.markets.US", CL: "catalogs.markets.CL" };
const BUYABLE_KEY: Record<CatalogBuyableFilter, string> = { all: "catalogs.buyable.all", buyable: "catalogs.buyable.buyable" };
const BROKER_KEY: Record<string, string> = { fintual: "catalogs.brokers.fintual", racional: "catalogs.brokers.racional" };
const BASIS_KEY: Record<NonNullable<CatalogIssuerAsset["basis"]>, string> = {
  override: "catalogs.basis.override",
  fund_list: "catalogs.basis.fund_list",
  us_incorporation: "catalogs.basis.us_incorporation",
  foreign_incorporation: "catalogs.basis.foreign_incorporation",
  foreign_private_issuer: "catalogs.basis.foreign_private_issuer",
  no_incorporation_on_file: "catalogs.basis.no_incorporation_on_file",
  chile_listing: "catalogs.basis.chile_listing",
};

const count = (n: number) => formatGroupedDecimal(n, 0);

/**
 * `/panel/catalogs`: what each broker sells, by its issuer's country of incorporation and US
 * estate-tax situs (server `brokerCatalogIssuers.ts`). The market and buyable filters ask the server;
 * the situs filter picks among the groups it sent. Every count is the server's.
 */
export function BrokerCatalogsPage() {
  const { t } = useTranslation();
  const [market, setMarket] = useState<CatalogMarketFilter>("all");
  const [buyable, setBuyable] = useState<CatalogBuyableFilter>("all");
  const [situs, setSitus] = useState<CatalogIssuerSitus | "all">("all");
  const query = useBrokerCatalogIssuers(market, buyable);
  const fundNames = useBrokerFundNames();
  const data = query.data;
  const loading = queryShowsLoading(query);

  if (queryLoadError(query)) {
    return <p className="error">{query.error instanceof Error ? query.error.message : t("common.loadFailed")}</p>;
  }

  const brokerCounts = (counts: CatalogIssuerCount[]) =>
    counts
      .filter((c) => c.assets > 0)
      .map((c) => t("catalogs.countLine", { broker: t(BROKER_KEY[c.broker] ?? c.broker), count: count(c.assets) }))
      .join(" · ");
  const groups = (data?.groups ?? []).filter((g) => situs === "all" || g.situs === situs);

  return (
    <>
      <PageGridTile id="summary">
        <p className="muted" style={{ margin: 0 }}>
          {t("catalogs.intro")}
        </p>
        <p className="muted">
          {data
            ? t("catalogs.reads", {
                reads: data.reads
                  .map((r) =>
                    t("catalogs.readOne", {
                      broker: t(BROKER_KEY[r.broker] ?? r.broker),
                      date: r.read_at ? formatDateTimeLabel(new Date(r.read_at)) : t("catalogs.neverRead"),
                      count: count(r.assets),
                    })
                  )
                  .join("; "),
                sec: data.sec_read_at ? formatDateTimeLabel(new Date(data.sec_read_at)) : t("catalogs.neverRead"),
              })
            : "\u00a0"}
        </p>
        <div style={{ display: "flex", flexWrap: "wrap", gap: "var(--space-6)" }}>
          <Choice label={t("catalogs.marketLabel")} value={market} options={MARKETS} labelOf={(m) => t(MARKET_KEY[m])} onChange={setMarket} />
          <Choice label={t("catalogs.buyableLabel")} value={buyable} options={BUYABLE} labelOf={(b) => t(BUYABLE_KEY[b])} onChange={setBuyable} />
          <Choice label={t("catalogs.situsLabel")} value={situs} options={SITUS} labelOf={(s) => t(SITUS_KEY[s])} onChange={setSitus} />
        </div>
        {data ? (
          <ul className="muted">
            {data.situs_totals
              .filter((s) => s.total > 0)
              .map((s) => (
                <li key={s.situs}>
                  {t(SITUS_KEY[s.situs])}: <b>{count(s.total)}</b> ({brokerCounts(s.counts)})
                </li>
              ))}
          </ul>
        ) : null}
      </PageGridTile>

      <PageGridTile id="groups">
        <OpenRows loading={loading} empty={!loading && groups.length === 0 ? t("catalogs.empty") : undefined}>
          {groups.map((g) => (
            <GroupRow key={`${g.situs}|${g.country ?? ""}`} group={g} brokerCounts={brokerCounts} />
          ))}
        </OpenRows>
      </PageGridTile>

      <PageGridTile id="fund-names">
        <h2 className="flow-section-title">{t("fundNames.title")}</h2>
        <p className="muted">{t("fundNames.intro")}</p>
        {fundNames.error && !fundNames.data ? <p className="error">{fundNames.error.message}</p> : <FundNamesOnFile names={fundNames.data?.names ?? []} loading={fundNames.isPending} />}
      </PageGridTile>
    </>
  );
}

function Choice<T extends string>({
  label,
  value,
  options,
  labelOf,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly T[];
  labelOf: (v: T) => string;
  onChange: (v: T) => void;
}) {
  return (
    <label style={{ display: "inline-flex", alignItems: "center", gap: "var(--space-3)" }}>
      <span className="muted">{label}</span>
      <select
        value={value}
        onChange={(e) => {
          const hit = options.find((o) => o === e.target.value);
          if (hit !== undefined) onChange(hit);
        }}
      >
        {options.map((o) => (
          <option key={o} value={o}>
            {labelOf(o)}
          </option>
        ))}
      </select>
    </label>
  );
}

function GroupRow({ group, brokerCounts }: { group: CatalogIssuerGroup; brokerCounts: (c: CatalogIssuerCount[]) => string }) {
  const { t } = useTranslation();
  return (
    <OpenRow
      title={group.country ?? t("catalogs.noCountry")}
      status={<span>{count(group.total)}</span>}
      first={`${t(SITUS_KEY[group.situs])} · ${brokerCounts(group.counts)}`}
      copy={[group.country ?? t("catalogs.noCountry"), count(group.total), t(SITUS_KEY[group.situs]), brokerCounts(group.counts)]}
    >
      {group.situs === "us" ? (
        <p className="muted">{t("catalogs.usListedByCount")}</p>
      ) : (
        <RowFacts
          facts={group.assets.map((a): [string, string] => [
            a.symbol,
            [
              a.name,
              a.brokers.map((b) => t(BROKER_KEY[b] ?? b)).join(" + "),
              a.asset_type,
              a.basis ? t(BASIS_KEY[a.basis]) : null,
              a.via_symbol ? t("catalogs.via", { symbol: a.via_symbol }) : null,
            ]
              .filter((x): x is string => x != null)
              .join(" · "),
          ])}
        />
      )}
    </OpenRow>
  );
}
