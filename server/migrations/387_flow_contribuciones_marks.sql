-- What the contribuciones task (`contribucionesAutoBills.ts`) did with a Tesorería payment, on the
-- payment's flow (a re-import or a cuota plan keeps the flow, never the key): `filed` — it wrote a
-- place's bill from the payment (kept when the bill is deleted, so a deleted bill stays deleted);
-- `noticed` — it left the payment for a person and said so once. Flow merges carry the marks.
CREATE TABLE flow_contribuciones_marks (
  flow_id INTEGER NOT NULL REFERENCES flows(id) ON DELETE CASCADE,
  mark TEXT NOT NULL CHECK (mark IN ('filed', 'noticed')),
  marked_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (flow_id, mark)
);
