-- A coin that arrived from outside the exchange with no purchase on file (`coin_in`): units, no pesos and a tax lot of
-- unknown cost. The hook (`migrationHooks/cryptoCoinsReceived606.ts`) puts back the write triggers.
CREATE TABLE crypto_movement_kinds_new (
  movement_id INTEGER PRIMARY KEY REFERENCES movements(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('buy', 'sell', 'swap_out', 'swap_in', 'coin_out', 'coin_in', 'send_fee', 'round_trip_return'))
);
INSERT INTO crypto_movement_kinds_new (movement_id, kind) SELECT movement_id, kind FROM crypto_movement_kinds;
DROP TABLE crypto_movement_kinds;
ALTER TABLE crypto_movement_kinds_new RENAME TO crypto_movement_kinds;
