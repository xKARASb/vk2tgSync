import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BRIDGE_DB_FILENAME,
  bridgeDbPath,
  openDatabase,
  schemaSql,
} from "./open.js";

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
      ]);
      expect(columnNames(db, "kv")).toEqual(["key", "value"]);
      const indexes = db
        .prepare<[], { name: string; sql: string }>(
          "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name",
        )
        .all();
      expect(indexes.map((index) => index.name)).toEqual([
        "messages_peer_time",
        "messages_tg",
      ]);
      expect(indexes[1]?.sql).toContain("UNIQUE");
      expect(indexes[1]?.sql).toContain("tg_message_id IS NOT NULL");
      const foreignKeys = db.prepare("PRAGMA foreign_key_list(messages)").all();
      expect(foreignKeys).toEqual([
        expect.objectContaining({
          table: "peers",
          from: "peer_id",
          to: "peer_id",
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
});
