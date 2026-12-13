import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import {
  BRIDGE_DB_FILENAME,
  bridgeDbPath,
  openDatabase,
  schemaSql,
} from "./open.js";

/** Tables already present on a bridge database from before summaries. */
const previousSchemaSql = `CREATE TABLE IF NOT EXISTS peers (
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
`;

type Bridge = ReturnType<typeof openDatabase>;

function withMemory(run: (db: Bridge) => void): void {
  const db = openDatabase(":memory:");
  try {
    run(db);
  } finally {
    db.close();
  }
}

function columnNames(db: Bridge, table: string): string[] {
  return db
    .prepare<[], { name: string }>(`PRAGMA table_info(${table})`)
    .all()
    .map((column) => column.name);
}

function expectConstraint(run: () => unknown, code: string): void {
  try {
    run();
  } catch (error) {
    expect(error).toMatchObject({ code });
    return;
  }
  expect.unreachable();
}

function insertPeer(db: Bridge, peerId: number): void {
  db.prepare("INSERT INTO peers (peer_id, updated_at) VALUES (?, ?)").run(
    peerId,
    1,
  );
}

function insertMessage(
  db: Bridge,
  peerId: number,
  vkMessageId: number,
  tg?: { chatId: number; messageId: number },
): void {
  db.prepare(
    `INSERT INTO messages (
      peer_id, vk_message_id, direction, body, created_at, tg_chat_id, tg_message_id
    ) VALUES (?, ?, 'in', 'text', 1, ?, ?)`,
  ).run(peerId, vkMessageId, tg?.chatId ?? null, tg?.messageId ?? null);
}

describe("schema.sql", () => {
  it("matches the copy compiled into the opener", () => {
    const onDisk = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
    expect(schemaSql).toBe(onDisk);
  });
});

describe("openDatabase", () => {
  it("creates peers, messages, and kv on :memory:", () => {
    withMemory((db) => {
      expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
      expect(db.pragma("busy_timeout", { simple: true })).toBe(5000);
      expect(columnNames(db, "peers")).toEqual([
        "peer_id",
        "title",
        "kind",
        "muted",
        "excluded",
        "last_text",
        "last_at",
        "updated_at",
      ]);
      expect(columnNames(db, "messages")).toEqual([
        "id",
        "peer_id",
        "vk_message_id",
        "direction",
        "sender_vk_id",
        "sender_name",
        "body",
        "extra",
        "created_at",
        "tg_chat_id",
        "tg_message_id",
        "random_id",
        "media",
      ]);
      expect(columnNames(db, "message_tg")).toEqual([
        "tg_chat_id",
        "tg_message_id",
        "message_id",
      ]);
      expect(columnNames(db, "media_files")).toEqual([
        "message_id",
        "attach_index",
        "rel_path",
        "byte_size",
        "content_type",
        "stored_at",
      ]);
      expect(columnNames(db, "kv")).toEqual(["key", "value"]);
      expect(columnNames(db, "peer_reads")).toEqual([
        "peer_id",
        "message_id",
        "updated_at",
      ]);
      expect(columnNames(db, "summaries")).toEqual([
        "peer_id",
        "model",
        "start_message_id",
        "end_message_id",
        "body",
        "created_at",
      ]);
      const indexes = db
        .prepare<[], { name: string; sql: string }>(
          "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name",
        )
        .all();
      expect(indexes.map((index) => index.name)).toEqual([
        "media_files_stored",
        "message_tg_message",
        "messages_peer_time",
        "messages_tg",
      ]);
      const messagesTg = indexes.find((index) => index.name === "messages_tg");
      expect(messagesTg?.sql).toContain("UNIQUE");
      expect(messagesTg?.sql).toContain("tg_message_id IS NOT NULL");
      expect(
        indexes.find((index) => index.name === "message_tg_message")?.sql,
      ).toContain("ON message_tg (message_id)");
      expect(
        indexes.find((index) => index.name === "media_files_stored")?.sql,
      ).toContain("ON media_files (stored_at, message_id, attach_index)");
      const foreignKeys = db.prepare("PRAGMA foreign_key_list(messages)").all();
      expect(foreignKeys).toEqual([
        expect.objectContaining({
          table: "peers",
          from: "peer_id",
          to: "peer_id",
        }),
      ]);
      expect(db.prepare("PRAGMA foreign_key_list(message_tg)").all()).toEqual([
        expect.objectContaining({
          table: "messages",
          from: "message_id",
          to: "id",
        }),
      ]);
      expect(db.prepare("PRAGMA foreign_key_list(media_files)").all()).toEqual([
        expect.objectContaining({
          table: "messages",
          from: "message_id",
          to: "id",
        }),
      ]);
      expect(
        db.prepare<[], { n: number }>("SELECT COUNT(*) AS n FROM kv").get(),
      ).toEqual({ n: 0 });
    });
  });

  it("applies peer defaults and keeps lp_ts and lp_pts as text", () => {
    withMemory((db) => {
      insertPeer(db, 42);
      expect(
        db
          .prepare<
            [number],
            {
              title: string;
              kind: string;
              muted: number;
              excluded: number;
              last_text: string | null;
              last_at: number | null;
            }
          >(
            "SELECT title, kind, muted, excluded, last_text, last_at FROM peers WHERE peer_id = ?",
          )
          .get(42),
      ).toEqual({
        title: "",
        kind: "user",
        muted: 0,
        excluded: 0,
        last_text: null,
        last_at: null,
      });

      const pts = "17000000000000000001";
      db.prepare(
        "INSERT INTO kv (key, value) VALUES ('lp_ts', ?), ('lp_pts', ?)",
      ).run("99", pts);
      expect(
        db
          .prepare<[], { key: string; value: string }>(
            "SELECT key, value FROM kv ORDER BY key",
          )
          .all(),
      ).toEqual([
        { key: "lp_pts", value: pts },
        { key: "lp_ts", value: "99" },
      ]);
      expectConstraint(
        () =>
          db.prepare("INSERT INTO kv (key, value) VALUES ('lp_ts', '1')").run(),
        "SQLITE_CONSTRAINT_PRIMARYKEY",
      );
      expectConstraint(
        () => db.prepare("INSERT INTO kv (key) VALUES ('lp_version')").run(),
        "SQLITE_CONSTRAINT_NOTNULL",
      );
    });
  });

  it("rejects a message without a peer and a repeated vk id in one peer", () => {
    withMemory((db) => {
      expectConstraint(
        () => insertMessage(db, 404, 1),
        "SQLITE_CONSTRAINT_FOREIGNKEY",
      );
      insertPeer(db, 7);
      insertPeer(db, 8);
      insertMessage(db, 7, 5);
      expectConstraint(() => insertMessage(db, 7, 5), "SQLITE_CONSTRAINT_UNIQUE");
      insertMessage(db, 8, 5);
      expectConstraint(
        () => db.prepare("DELETE FROM peers WHERE peer_id = 7").run(),
        "SQLITE_CONSTRAINT_FOREIGNKEY",
      );
      expectConstraint(
        () => db.prepare("INSERT INTO peers (peer_id) VALUES (9)").run(),
        "SQLITE_CONSTRAINT_NOTNULL",
      );
    });
  });

  it("uniques telegram ids only when tg_message_id is set", () => {
    withMemory((db) => {
      insertPeer(db, 1);
      insertMessage(db, 1, 10);
      insertMessage(db, 1, 11);
      insertMessage(db, 1, 12, { chatId: 5, messageId: 9 });
      expectConstraint(
        () => insertMessage(db, 1, 13, { chatId: 5, messageId: 9 }),
        "SQLITE_CONSTRAINT_UNIQUE",
      );
      insertMessage(db, 1, 14, { chatId: 6, messageId: 9 });
    });
  });

  it("keys telegram ids and media files on :memory:", () => {
    withMemory((db) => {
      insertPeer(db, 1);
      insertMessage(db, 1, 10);
      expect(
        db.prepare<[], { id: number }>("SELECT id FROM messages").get(),
      ).toEqual({ id: 1 });
      db.prepare(
        `INSERT INTO message_tg (tg_chat_id, tg_message_id, message_id)
         VALUES (?, ?, ?)`,
      ).run(5, 9, 1);
      db.prepare(
        `INSERT INTO message_tg (tg_chat_id, tg_message_id, message_id)
         VALUES (?, ?, ?)`,
      ).run(5, 10, 1);
      expectConstraint(
        () =>
          db
            .prepare(
              `INSERT INTO message_tg (tg_chat_id, tg_message_id, message_id)
               VALUES (?, ?, ?)`,
            )
            .run(5, 9, 1),
        "SQLITE_CONSTRAINT_PRIMARYKEY",
      );
      expectConstraint(
        () =>
          db
            .prepare(
              `INSERT INTO message_tg (tg_chat_id, tg_message_id, message_id)
               VALUES (?, ?, ?)`,
            )
            .run(6, 1, 999),
        "SQLITE_CONSTRAINT_FOREIGNKEY",
      );
      db.prepare(
        `INSERT INTO media_files (
           message_id, attach_index, rel_path, byte_size, content_type, stored_at
         ) VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(1, 0, "media/1/0", 4, "audio/ogg", 50);
      expectConstraint(
        () =>
          db
            .prepare(
              `INSERT INTO media_files (
                 message_id, attach_index, rel_path, byte_size, content_type, stored_at
               ) VALUES (?, ?, ?, ?, ?, ?)`,
            )
            .run(1, 0, "media/1/0", 4, "audio/ogg", 51),
        "SQLITE_CONSTRAINT_PRIMARYKEY",
      );
      expectConstraint(
        () =>
          db
            .prepare(
              `INSERT INTO media_files (
                 message_id, attach_index, rel_path, byte_size, content_type, stored_at
               ) VALUES (?, ?, ?, ?, ?, ?)`,
            )
            .run(999, 0, "media/1/0", 4, "audio/ogg", 51),
        "SQLITE_CONSTRAINT_FOREIGNKEY",
      );
      expect(
        db
          .prepare<[], { media: string | null }>("SELECT media FROM messages")
          .get(),
      ).toEqual({ media: null });
    });
  });

  it("applies the schema twice without dropping rows", () => {
    withMemory((db) => {
      insertPeer(db, 1);
      db.exec(schemaSql);
      expect(
        db.prepare<[], { n: number }>("SELECT COUNT(*) AS n FROM peers").get(),
      ).toEqual({ n: 1 });
    });
  });

  it("opens DATA_DIR/bridge.sqlite in WAL and keeps rows across reopen", () => {
    const root = mkdtempSync(join(tmpdir(), "vk2tg-"));
    try {
      const dataDir = join(root, "data");
      const filename = bridgeDbPath(dataDir);
      expect(BRIDGE_DB_FILENAME).toBe("bridge.sqlite");
      expect(filename).toBe(join(dataDir, "bridge.sqlite"));
      const db = openDatabase(filename);
      try {
        expect(db.pragma("journal_mode", { simple: true })).toBe("wal");
        expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
        expect(db.pragma("busy_timeout", { simple: true })).toBe(5000);
        insertPeer(db, 3);
      } finally {
        db.close();
      }
      const again = openDatabase(filename);
      try {
        expect(
          again
            .prepare<[], { peer_id: number }>("SELECT peer_id FROM peers")
            .get(),
        ).toEqual({ peer_id: 3 });
      } finally {
        again.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("applies the schema again on one connection without dropping rows", () => {
    const db = new Database(":memory:");
    try {
      db.pragma("foreign_keys = ON");
      db.exec(previousSchemaSql);
      db.prepare("INSERT INTO peers (peer_id, updated_at) VALUES (?, ?)").run(
        1,
        1,
      );
      db.prepare(
        `INSERT INTO messages (
          peer_id, vk_message_id, direction, body, created_at
        ) VALUES (?, ?, 'in', 'text', 1)`,
      ).run(1, 10);
      db.prepare("INSERT INTO kv (key, value) VALUES ('lp_ts', '99')").run();
      const coreBefore = db
        .prepare<[], { name: string; sql: string }>(
          `SELECT name, sql FROM sqlite_master
           WHERE type = 'table' AND name IN ('peers', 'messages', 'kv')
           ORDER BY name`,
        )
        .all();
      db.exec(schemaSql);
      db.exec(schemaSql);
      expect(columnNames(db, "peers")).toEqual([
        "peer_id",
        "title",
        "kind",
        "muted",
        "excluded",
        "last_text",
        "last_at",
        "updated_at",
      ]);
      expect(columnNames(db, "messages")).toEqual([
        "id",
        "peer_id",
        "vk_message_id",
        "direction",
        "sender_vk_id",
        "sender_name",
        "body",
        "extra",
        "created_at",
        "tg_chat_id",
        "tg_message_id",
        "random_id",
      ]);
      expect(columnNames(db, "message_tg")).toEqual([
        "tg_chat_id",
        "tg_message_id",
        "message_id",
      ]);
      expect(columnNames(db, "media_files")).toEqual([
        "message_id",
        "attach_index",
        "rel_path",
        "byte_size",
        "content_type",
        "stored_at",
      ]);
      expect(columnNames(db, "kv")).toEqual(["key", "value"]);
      expect(
        db
          .prepare<[], { name: string; sql: string }>(
            `SELECT name, sql FROM sqlite_master
             WHERE type = 'table' AND name IN ('peers', 'messages', 'kv')
             ORDER BY name`,
          )
          .all(),
      ).toEqual(coreBefore);
      expect(
        db.prepare<[], { n: number }>("SELECT COUNT(*) AS n FROM peers").get(),
      ).toEqual({ n: 1 });
      expect(
        db
          .prepare<[], { n: number }>("SELECT COUNT(*) AS n FROM messages")
          .get(),
      ).toEqual({ n: 1 });
      expect(
        db
          .prepare<[], { value: string }>(
            "SELECT value FROM kv WHERE key = 'lp_ts'",
          )
          .get(),
      ).toEqual({ value: "99" });
      expect(columnNames(db, "peer_reads")).toEqual([
        "peer_id",
        "message_id",
        "updated_at",
      ]);
      expect(columnNames(db, "summaries")).toEqual([
        "peer_id",
        "model",
        "start_message_id",
        "end_message_id",
        "body",
        "created_at",
      ]);
    } finally {
      db.close();
    }
  });

  it("opens a previous-schema file and adds media tables beside summaries", () => {
    const root = mkdtempSync(join(tmpdir(), "vk2tg-schema-"));
    const filename = join(root, "bridge.sqlite");
    try {
      const legacy = new Database(filename);
      try {
        legacy.exec(previousSchemaSql);
        legacy
          .prepare("INSERT INTO peers (peer_id, updated_at) VALUES (?, ?)")
          .run(4, 1);
        legacy
          .prepare(
            `INSERT INTO messages (
              peer_id, vk_message_id, direction, body, created_at
            ) VALUES (?, ?, 'in', 'kept', 2)`,
          )
          .run(4, 8);
        legacy
          .prepare("INSERT INTO kv (key, value) VALUES ('lp_ts', ?)")
          .run("11");
      } finally {
        legacy.close();
      }

      const db = openDatabase(filename);
      try {
        expect(columnNames(db, "peers")).toEqual([
          "peer_id",
          "title",
          "kind",
          "muted",
          "excluded",
          "last_text",
          "last_at",
          "updated_at",
        ]);
        expect(columnNames(db, "messages")).toEqual([
          "id",
          "peer_id",
          "vk_message_id",
          "direction",
          "sender_vk_id",
          "sender_name",
          "body",
          "extra",
          "created_at",
          "tg_chat_id",
          "tg_message_id",
          "random_id",
          "media",
        ]);
        expect(columnNames(db, "message_tg")).toEqual([
          "tg_chat_id",
          "tg_message_id",
          "message_id",
        ]);
        expect(columnNames(db, "media_files")).toEqual([
          "message_id",
          "attach_index",
          "rel_path",
          "byte_size",
          "content_type",
          "stored_at",
        ]);
        expect(columnNames(db, "kv")).toEqual(["key", "value"]);
        expect(
          db
            .prepare<[], { peer_id: number }>("SELECT peer_id FROM peers")
            .get(),
        ).toEqual({ peer_id: 4 });
        expect(
          db
            .prepare<[], { body: string; media: string | null }>(
              "SELECT body, media FROM messages",
            )
            .get(),
        ).toEqual({ body: "kept", media: null });
        expect(
          db.prepare<[], { id: number }>("SELECT id FROM messages").get(),
        ).toEqual({ id: 1 });
        db.prepare(
          `INSERT INTO message_tg (tg_chat_id, tg_message_id, message_id)
           VALUES (7, 8, ?)`,
        ).run(1);
        db.prepare(
          `INSERT INTO media_files (
             message_id, attach_index, rel_path, byte_size, content_type, stored_at
           ) VALUES (?, 0, 'media/1/0', 3, 'image/jpeg', 9)`,
        ).run(1);
        expect(
          db
            .prepare<[], { value: string }>(
              "SELECT value FROM kv WHERE key = 'lp_ts'",
            )
            .get(),
        ).toEqual({ value: "11" });
        expect(columnNames(db, "peer_reads")).toEqual([
          "peer_id",
          "message_id",
          "updated_at",
        ]);
        expect(columnNames(db, "summaries")).toEqual([
          "peer_id",
          "model",
          "start_message_id",
          "end_message_id",
          "body",
          "created_at",
        ]);
        expect(
          db
            .prepare<[], { n: number }>("SELECT COUNT(*) AS n FROM peer_reads")
            .get(),
        ).toEqual({ n: 0 });
        expect(
          db
            .prepare<[], { n: number }>("SELECT COUNT(*) AS n FROM summaries")
            .get(),
        ).toEqual({ n: 0 });
      } finally {
        db.close();
      }

      const again = openDatabase(filename);
      try {
        expect(
          columnNames(again, "messages").filter((name) => name === "media"),
        ).toEqual(["media"]);
        expect(
          again
            .prepare<[], { body: string; media: string | null }>(
              "SELECT body, media FROM messages",
            )
            .get(),
        ).toEqual({ body: "kept", media: null });
        expect(
          again
            .prepare<
              [],
              { tg_chat_id: number; tg_message_id: number; message_id: number }
            >(
              "SELECT tg_chat_id, tg_message_id, message_id FROM message_tg",
            )
            .get(),
        ).toEqual({ tg_chat_id: 7, tg_message_id: 8, message_id: 1 });
        expect(
          again
            .prepare<[], { n: number }>("SELECT COUNT(*) AS n FROM media_files")
            .get(),
        ).toEqual({ n: 1 });
        expect(columnNames(again, "peer_reads")).toEqual([
          "peer_id",
          "message_id",
          "updated_at",
        ]);
        expect(columnNames(again, "summaries")).toEqual([
          "peer_id",
          "model",
          "start_message_id",
          "end_message_id",
          "body",
          "created_at",
        ]);
      } finally {
        again.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
