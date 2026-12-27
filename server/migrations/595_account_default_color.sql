-- The colour the app gave an account when it created it (`defaultColors.ts`), so that one a document re-keys later is
-- re-coloured only while it is still on it. The accounts on file keep NULL: nothing says who chose their colour.
-- The hook (`migrationHooks/accountDefaultColor595.ts`) adds the column to the update trigger.
ALTER TABLE accounts ADD COLUMN default_color_rgb TEXT;
