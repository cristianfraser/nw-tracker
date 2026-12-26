import type { BrokerFundNameDto } from "../../types";
import { formatMoney } from "../../format";
import { useTranslation } from "../../i18n";
import { OpenRow, OpenRows, StatusWord } from "../ui/OpenRows";
import { FundNameAnswerForm } from "./FundNameQuestion";

const ORIGIN_KEY: Record<BrokerFundNameDto["origin"], string> = {
  person: "fundNames.originPerson",
  public_lookup: "fundNames.originLookup",
  booked_trades: "fundNames.originBooked",
};

/**
 * The company names of the brokers' mails and the ticker each one is on file as: who settled it, what
 * proved the ones nobody confirmed, and the form that confirms or corrects it.
 */
export function FundNamesOnFile({ names, loading }: { names: readonly BrokerFundNameDto[]; loading: boolean }) {
  const { t } = useTranslation();
  return (
    <OpenRows loading={loading} empty={!loading && names.length === 0 ? t("fundNames.none") : undefined}>
      {names.map((n) => {
        const origin = t(ORIGIN_KEY[n.origin]);
        const proof =
          n.evidence == null
            ? null
            : t("fundNames.evidence", {
                listing: n.evidence.listing_name,
                exchange: n.evidence.exchange,
                day: n.evidence.day,
                price: formatMoney({ value: n.evidence.price, currency: n.currency }),
                low: formatMoney({ value: n.evidence.low, currency: n.currency }),
                high: formatMoney({ value: n.evidence.high, currency: n.currency }),
              });
        return (
          <OpenRow
            key={`${n.broker}|${n.name}`}
            title={n.name}
            status={<StatusWord tone={n.origin === "public_lookup" ? "active" : "ok"}>{n.symbol}</StatusWord>}
            first={origin}
            copy={[n.name, n.symbol, origin]}
          >
            {proof != null ? <p className="muted">{proof}</p> : null}
            <FundNameAnswerForm question={{ broker: n.broker, name: n.name, candidates: [{ symbol: n.symbol, name: null, exchange: null }] }} />
          </OpenRow>
        );
      })}
    </OpenRows>
  );
}
