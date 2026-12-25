-- `source_switches` without a row now means ingest has reported nothing yet, and the server signs in to
-- no site until it has (sourceSwitches.ts). Until this migration it also meant an installation set up by
-- hand, with no setup file, whose sources are all on. Such an installation has a run on file that
-- reported; it gets the rows a report without a setup file stores from now on.
INSERT INTO source_switches (source, enabled, reported_at)
SELECT s.source, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM (
  SELECT 'mail' AS source UNION ALL SELECT 'santander' UNION ALL SELECT 'lider' UNION ALL SELECT 'fintual'
  UNION ALL SELECT 'racional' UNION ALL SELECT 'afp-uno' UNION ALL SELECT 'afc' UNION ALL SELECT 'buk' UNION ALL SELECT 'metlife'
) AS s
WHERE NOT EXISTS (SELECT 1 FROM source_switches)
  AND EXISTS (SELECT 1 FROM ingest_runs WHERE status IN ('done', 'failed'));
