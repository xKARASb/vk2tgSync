import type Database from "better-sqlite3";

/**
 * String key-value rows. lp_ts and lp_pts stay text so a large pts is not
 * rounded through a JavaScript number. The long-poll key itself is not stored.
 */

type Sqlite = Database.Database;

export const LP_TS_KEY = "lp_ts";
export const LP_PTS_KEY = "lp_pts";

export function getLpTs(db: Sqlite): string | null {
  return getKv(db, LP_TS_KEY);
}

export function setLpTs(db: Sqlite, ts: string): void {
  setKv(db, LP_TS_KEY, ts);
}

export function getLpPts(db: Sqlite): string | null {
  return getKv(db, LP_PTS_KEY);
}

export function setLpPts(db: Sqlite, pts: string): void {
  setKv(db, LP_PTS_KEY, pts);
}

/** Missing keys are null. The stored text is returned unchanged. */
export function getKv(db: Sqlite, key: string): string | null {
  assertKey(key);
  const row = db
    .prepare<[string], { value: unknown }>("SELECT value FROM kv WHERE key = ?")
    .get(key);
  if (!row) return null;
  if (typeof row.value !== "string") {
    throw new TypeError(`kv ${key} is not stored as text`);
  }
  return row.value;
}

/**
 * Insert or replace a text value.
 * A number is rejected so a cursor cannot lose digits on the way in.
 */
export function setKv(db: Sqlite, key: string, value: string): void {
  assertKey(key);
  if (typeof value !== "string") throw new TypeError("kv value must be a string");
  db.prepare(
    `INSERT INTO kv (key, value) VALUES (?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
  ).run(key, value);
}

function assertKey(key: string): void {
  if (typeof key !== "string" || key === "") {
    throw new TypeError("kv key must be a non-empty string");
  }
}
