import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";

/** File name of the bridge database inside DATA_DIR. */
export const BRIDGE_DB_FILENAME = "bridge.sqlite";

export function bridgeDbPath(dataDir: string): string {
  return join(dataDir, BRIDGE_DB_FILENAME);
}

/**
 * Same text as schema.sql. tsc does not copy .sql files into dist/, so the
 * compiled program applies this copy. Tests require the two to stay identical.
 */
export const schemaSql = `CREATE TABLE IF NOT EXISTS peers (
  peer_id    INTEGER PRIMARY KEY,
  title      TEXT    NOT NULL DEFAULT '',
  kind       TEXT    NOT NULL DEFAULT 'user',
  muted      INTEGER NOT NULL DEFAULT 0,
  excluded   INTEGER NOT NULL DEFAULT 0,
  last_text  TEXT,
  last_at    INTEGER,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id            INTEGER PRIMARY KEY,
  peer_id       INTEGER NOT NULL REFERENCES peers(peer_id),
  vk_message_id INTEGER NOT NULL,
  direction     TEXT    NOT NULL,
  sender_vk_id  INTEGER,
  sender_name   TEXT,
  body          TEXT    NOT NULL,
  extra         TEXT,
  created_at    INTEGER NOT NULL,
  tg_chat_id    INTEGER,
  tg_message_id INTEGER,
  random_id     INTEGER,
  UNIQUE (peer_id, vk_message_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS messages_tg
  ON messages (tg_chat_id, tg_message_id)
  WHERE tg_message_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS messages_peer_time
  ON messages (peer_id, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS kv (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS peer_reads (
  peer_id    INTEGER PRIMARY KEY REFERENCES peers(peer_id),
  message_id INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS summaries (
  peer_id          INTEGER NOT NULL REFERENCES peers(peer_id),
  model            TEXT    NOT NULL,
  start_message_id INTEGER NOT NULL,
  end_message_id   INTEGER NOT NULL,
  body             TEXT    NOT NULL,
  created_at       INTEGER NOT NULL,
  PRIMARY KEY (peer_id, model, start_message_id, end_message_id)
);
`;

export function openDatabase(filename: string): Database.Database {
  if (filename !== ":memory:") {
    mkdirSync(dirname(filename), { recursive: true });
  }
  const db = new Database(filename);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  db.exec(schemaSql);
  return db;
}
