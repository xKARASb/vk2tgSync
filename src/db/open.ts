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
  media         TEXT,
  UNIQUE (peer_id, vk_message_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS messages_tg
  ON messages (tg_chat_id, tg_message_id)
  WHERE tg_message_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS messages_peer_time
  ON messages (peer_id, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS message_tg (
  tg_chat_id    INTEGER NOT NULL,
  tg_message_id INTEGER NOT NULL,
  message_id    INTEGER NOT NULL REFERENCES messages(id),
  PRIMARY KEY (tg_chat_id, tg_message_id)
);

CREATE INDEX IF NOT EXISTS message_tg_message
  ON message_tg (message_id);

CREATE TABLE IF NOT EXISTS media_files (
  message_id    INTEGER NOT NULL REFERENCES messages(id),
  attach_index  INTEGER NOT NULL,
  rel_path      TEXT    NOT NULL,
  byte_size     INTEGER NOT NULL,
  content_type  TEXT    NOT NULL,
  stored_at     INTEGER NOT NULL,
  PRIMARY KEY (message_id, attach_index)
);

CREATE INDEX IF NOT EXISTS media_files_stored
  ON media_files (stored_at, message_id, attach_index);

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

/**
 * CREATE TABLE IF NOT EXISTS does not add a column to a messages table that
 * already exists. Production files gain media on the next open.
 */
function ensureMediaColumn(db: Database.Database): void {
  const columns = db.pragma("table_info(messages)");
  const hasMedia =
    Array.isArray(columns) &&
    columns.some(
      (column) =>
        typeof column === "object" &&
        column !== null &&
        "name" in column &&
        column.name === "media",
    );
  if (!hasMedia) {
    db.exec("ALTER TABLE messages ADD COLUMN media TEXT");
  }
}

export function openDatabase(filename: string): Database.Database {
  if (filename !== ":memory:") {
    mkdirSync(dirname(filename), { recursive: true });
  }
  const db = new Database(filename);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  db.exec(schemaSql);
  ensureMediaColumn(db);
  return db;
}
