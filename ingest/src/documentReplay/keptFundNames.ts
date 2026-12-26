/**
 * A document replay's fund names: nobody is asked, and each name's answer is the one an earlier import kept
 * (`cfraser/fund-name-readings/`). A name with none is a failed lookup, so its trades wait.
 */
import type { BrokerNotificationsApplyDetails } from "nw-tracker-contracts";
import { fundNamesToLookUp, lookUpFundName, type SendWithLookups } from "../brokers/tickerLookup.js";

/**
 * Each answer goes first with only the mails that had arrived when it was given, and every mail last. A
 * replay has every mail at once, and a trade made after the lookup is on a day its prices do not reach:
 * with it the server would ask about a name it had settled.
 */
export const sendWithKeptLookups: SendWithLookups = async (mails, send) => {
  const first = await send(mails);
  const lookups = [];
  for (const [name, days] of fundNamesToLookUp(first.planned)) lookups.push(await lookUpFundName(name, days, { stored: true }));
  if (lookups.length === 0) return { first, second: null };
  const parts: BrokerNotificationsApplyDetails[] = [];
  for (const lookup of lookups) {
    const arrived = mails.notifications.filter((n) => Date.parse(n.occurred_at) <= Date.parse(lookup.looked_up_at));
    parts.push(await send({ ...mails, notifications: arrived, fund_name_lookups: [lookup] }));
  }
  const last = await send(mails);
  const resolved = parts.flatMap((p) => p.fund_names_resolved ?? []);
  const created = [...parts, last].flatMap((p) => p.accounts_created ?? []);
  const details = {
    ...last,
    written: [...parts, last].reduce((n, p) => n + p.written, 0),
    ...(resolved.length > 0 ? { fund_names_resolved: resolved } : {}),
    ...(created.length > 0 ? { accounts_created: created } : {}),
  };
  return { first, second: { details, lookups } };
};
