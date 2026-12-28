-- The colour the app gave a group, as `accounts.default_color_rgb` (595): the defaults are dealt again over the groups still
-- on theirs (`defaultColors.ts`). The groups on file keep NULL: nothing says who chose their colour.
-- The hook (`migrationHooks/groupDefaultColor601.ts`) adds the column to the update triggers.
ALTER TABLE portfolio_groups ADD COLUMN default_color_rgb TEXT;
ALTER TABLE liability_groups ADD COLUMN default_color_rgb TEXT;
