/** The attention list's triage fields (docs/condition-triage-plan.md §3.4): each open condition's newest finding and its job state. */
import type { AppMessagesAttentionResponse } from "nw-tracker-contracts/dto";
import { CONDITION_TRIAGE_CONDITION_KEY, triageFamilyOf } from "nw-tracker-contracts/requests/conditionFindings";
import { latestFindingOfEpisode, openEpisode } from "./findings.js";
import { settleFixOutcomes } from "./ladder.js";
import { triageStateOfKey } from "./triageQueue.js";

export function withTriage(body: AppMessagesAttentionResponse): AppMessagesAttentionResponse {
  settleFixOutcomes();
  return {
    ...body,
    open: body.open.map((entry) => {
      const key = entry.message.condition_key;
      const episode = key == null ? null : openEpisode(key);
      return {
        ...entry,
        finding: episode == null ? null : latestFindingOfEpisode(episode.episode_message_id),
        triageable: key != null && key !== CONDITION_TRIAGE_CONDITION_KEY && triageFamilyOf(key) != null,
        triage: key == null ? null : triageStateOfKey(key),
      };
    }),
  };
}
