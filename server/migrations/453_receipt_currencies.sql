-- The currencies payment receipts abroad are in (docs/next-wave-plan.md §1 R3): a combined order's
-- amount adds its receipts as counts of their currency's coins (`sumStoredIn`), which reads the
-- currency's `minor_digits` from this table. Brazilian real, New Zealand dollar, pound sterling,
-- Argentine peso and Croatian kuna (retired 2023, kept for the receipts that name it), each two
-- decimals by ISO 4217. On demand: never a display unit, and no Yahoo pair, so no rate is loaded for
-- them. A currency's minor digits cannot change once set (migration 441).
INSERT INTO currencies (code, symbol, minor_digits, tier, yahoo_pair_symbol, pair_base, pair_quote, symbol_after, display_digits) VALUES ('brl', 'R$', 2, 'on_demand', NULL, NULL, NULL, 0, NULL);
INSERT INTO currencies (code, symbol, minor_digits, tier, yahoo_pair_symbol, pair_base, pair_quote, symbol_after, display_digits) VALUES ('nzd', 'NZ$', 2, 'on_demand', NULL, NULL, NULL, 0, NULL);
INSERT INTO currencies (code, symbol, minor_digits, tier, yahoo_pair_symbol, pair_base, pair_quote, symbol_after, display_digits) VALUES ('gbp', '£', 2, 'on_demand', NULL, NULL, NULL, 0, NULL);
INSERT INTO currencies (code, symbol, minor_digits, tier, yahoo_pair_symbol, pair_base, pair_quote, symbol_after, display_digits) VALUES ('ars', 'AR$', 2, 'on_demand', NULL, NULL, NULL, 0, NULL);
INSERT INTO currencies (code, symbol, minor_digits, tier, yahoo_pair_symbol, pair_base, pair_quote, symbol_after, display_digits) VALUES ('hrk', 'kn', 2, 'on_demand', NULL, NULL, NULL, 1, NULL);
