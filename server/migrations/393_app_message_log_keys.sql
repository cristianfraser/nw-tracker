-- A condition is a notification's: only notifications are resolved, so a `log` carrying a
-- `condition_key` stayed «open» for ever. An hourly poll's unbadged failure was written that way
-- (`recordHourlyEmailRun`); it is now keyless, and `insertAppMessage` refuses a keyed log.
UPDATE app_messages SET condition_key = NULL WHERE kind = 'log' AND condition_key IS NOT NULL
