-- The Lider fetch no longer answers the site's bot check: what latched it as `turnstile` for 20 hours
-- now waits for a person as `hand_check` (LIDER_LATCHES, contracts runs.ts). The latest stored state
-- decides the next read, so the reports on file say it in the new word.
UPDATE ingest_runs
SET lider_state_json = json_set(lider_state_json, '$.latched', 'hand_check')
WHERE lider_state_json IS NOT NULL AND json_extract(lider_state_json, '$.latched') = 'turnstile';
