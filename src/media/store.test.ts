import {
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../db/open.js";
import {
  isFresh,
  readMediaFile,
  removeMediaFile,
  saveMediaFile,
  type SaveMediaFileInput,
} from "./store.js";

type Bridge = ReturnType<typeof openDatabase>;

interface Fixture {
  db: Bridge;
  dataDir: string;
  messageId: number;
}

function withFixture(run: (fx: Fixture) => void): void {
  const dataDir = mkdtempSync(join(tmpdir(), "vk2tg-media-"));
  const db = openDatabase(":memory:");
  try {
    run({ db, dataDir, messageId: insertMessage(db) });
  } finally {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

function withOutside(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "vk2tg-outside-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function insertMessage(db: Bridge, vkMessageId = 10): number {
  db.prepare("INSERT INTO peers (peer_id, updated_at) VALUES (?, ?)").run(vkMessageId, 1);
  const result = db
    .prepare(
      `INSERT INTO messages (peer_id, vk_message_id, direction, body, created_at)
       VALUES (?, ?, 'in', '', 1)`,
    )
    .run(vkMessageId, vkMessageId);
  return Number(result.lastInsertRowid);
}

function fileInput(
  messageId: number,
  patch: Partial<SaveMediaFileInput> = {},
): SaveMediaFileInput {
  return {
    messageId,
    attachIndex: 0,
    bytes: Buffer.from("jpeg-bytes"),
    contentType: "image/jpeg",
    storedAt: 1_700_000_000,
    ...patch,
  };
}

interface MediaRow {
  rel_path: string;
  byte_size: number;
  content_type: string;
  stored_at: number;
}

function mediaRow(db: Bridge, messageId: number, attachIndex: number): MediaRow | null {
  const row = db
    .prepare<[number, number], MediaRow>(
      `SELECT rel_path, byte_size, content_type, stored_at
       FROM media_files WHERE message_id = ? AND attach_index = ?`,
    )
    .get(messageId, attachIndex);
  return row ?? null;
}

function mediaCount(db: Bridge): number {
  const row = db.prepare<[], { n: number }>("SELECT COUNT(*) AS n FROM media_files").get();
  return row?.n ?? 0;
}

describe("isFresh", () => {
  const storedAt = 1_700_000_000;
  const retentionDays = 14;
  const windowSeconds = retentionDays * 86400;

  it("is true while storedAt + retentionDays * 86400 is still ahead of now", () => {
    expect(isFresh(storedAt, storedAt, retentionDays)).toBe(true);
    expect(isFresh(storedAt, storedAt + windowSeconds - 1, retentionDays)).toBe(true);
  });

  it("is false once now reaches storedAt + retentionDays * 86400", () => {
    expect(isFresh(storedAt, storedAt + windowSeconds, retentionDays)).toBe(false);
    expect(isFresh(storedAt, storedAt + windowSeconds + 1, retentionDays)).toBe(false);
  });

  it("treats a zero-day retention as expired at storedAt", () => {
    expect(isFresh(storedAt, storedAt - 1, 0)).toBe(true);
    expect(isFresh(storedAt, storedAt, 0)).toBe(false);
  });

  it("rejects a window that is not a non-negative safe integer", () => {
    expect(() => isFresh(1.5, 1, 1)).toThrow(TypeError);
    expect(() => isFresh(1, Number.NaN, 1)).toThrow(TypeError);
    expect(() => isFresh(1, 1, -1)).toThrow(TypeError);
    expect(() => isFresh(1, 1, 1.5)).toThrow(TypeError);
    expect(() => isFresh(Number.MAX_SAFE_INTEGER, 0, 1)).toThrow(RangeError);
  });
});

describe("media store", () => {
  it("does not read process.env or call the network", () => {
    const source = readFileSync(new URL("./store.ts", import.meta.url), "utf8");
    expect(source.includes("process.env")).toBe(false);
    expect(source.includes("fetch(")).toBe(false);
    expect(source.includes("node:http")).toBe(false);
    expect(source.includes("node:https")).toBe(false);
  });

  it("writes media/{messageId}/{attachIndex} and a media_files row", () => {
    withFixture(({ db, dataDir, messageId }) => {
      const title = "../../etc/passwd";
      const bytes = Buffer.from([0xff, 0xd8, 0xff, 0x00]);
      const record = saveMediaFile(
        db,
        dataDir,
        fileInput(messageId, { bytes, contentType: "image/jpeg", storedAt: 50 }),
      );

      expect(record).toEqual({
        messageId,
        attachIndex: 0,
        relPath: `media/${messageId}/0`,
        byteSize: 4,
        contentType: "image/jpeg",
        storedAt: 50,
      });
      expect(record.relPath.startsWith("media/")).toBe(true);
      expect(record.relPath.includes("..")).toBe(false);
      expect(record.relPath.includes(title)).toBe(false);
      expect(readdirSync(join(dataDir, "media", String(messageId)))).toEqual(["0"]);
      expect(readFileSync(join(dataDir, record.relPath))).toEqual(bytes);
      expect(mediaRow(db, messageId, 0)).toEqual({
        rel_path: `media/${messageId}/0`,
        byte_size: 4,
        content_type: "image/jpeg",
        stored_at: 50,
      });
    });
  });

  it("keeps the file under the dataDir argument when DATA_DIR is set", () => {
    withFixture(({ db, dataDir, messageId }) => {
      const previous = process.env.DATA_DIR;
      const decoy = join(tmpdir(), "vk2tg-env-data-dir");
      process.env.DATA_DIR = decoy;
      try {
        saveMediaFile(db, dataDir, fileInput(messageId));
        expect(existsSync(join(dataDir, "media", String(messageId), "0"))).toBe(true);
        expect(existsSync(decoy)).toBe(false);
      } finally {
        if (previous === undefined) delete process.env.DATA_DIR;
        else process.env.DATA_DIR = previous;
      }
    });
  });

  it("rejects a message id or index that is not a plain integer", () => {
    withFixture(({ db, dataDir, messageId }) => {
      const badIds = ["../x", "1/../../etc/passwd", "1\0", 0, -1, 1.5, Number.NaN];
      for (const bad of badIds) {
        expect(() =>
          saveMediaFile(db, dataDir, fileInput(messageId, { messageId: bad as number })),
        ).toThrow(TypeError);
      }
      const badIndexes = ["../0", "0/../../etc/passwd", -1, 1.5];
      for (const bad of badIndexes) {
        expect(() =>
          saveMediaFile(db, dataDir, fileInput(messageId, { attachIndex: bad as number })),
        ).toThrow(TypeError);
      }
      expect(existsSync(join(dataDir, "media"))).toBe(false);
      expect(mediaCount(db)).toBe(0);
    });
  });

  it("replaces the bytes and stored_at when the same key is saved again", () => {
    withFixture(({ db, dataDir, messageId }) => {
      saveMediaFile(
        db,
        dataDir,
        fileInput(messageId, {
          bytes: Buffer.from("one"),
          contentType: "image/jpeg",
          storedAt: 10,
        }),
      );
      const replaced = saveMediaFile(
        db,
        dataDir,
        fileInput(messageId, {
          bytes: Buffer.from("two-two"),
          contentType: "image/png",
          storedAt: 20,
        }),
      );

      expect(replaced.storedAt).toBe(20);
      expect(replaced.byteSize).toBe(7);
      expect(replaced.contentType).toBe("image/png");
      expect(replaced.relPath).toBe(`media/${messageId}/0`);
      expect(readdirSync(join(dataDir, "media", String(messageId)))).toEqual(["0"]);
      expect(readFileSync(join(dataDir, replaced.relPath)).toString()).toBe("two-two");
      expect(mediaCount(db)).toBe(1);
      expect(mediaRow(db, messageId, 0)?.stored_at).toBe(20);
    });
  });

  it("stores a second attachment beside the first", () => {
    withFixture(({ db, dataDir, messageId }) => {
      saveMediaFile(db, dataDir, fileInput(messageId, { bytes: Buffer.from("photo") }));
      saveMediaFile(
        db,
        dataDir,
        fileInput(messageId, {
          attachIndex: 1,
          bytes: Buffer.from("voice"),
          contentType: "audio/ogg",
          storedAt: 11,
        }),
      );

      expect(readMediaFile(db, dataDir, messageId, 0)?.bytes.toString()).toBe("photo");
      expect(readMediaFile(db, dataDir, messageId, 1)).toEqual({
        bytes: Buffer.from("voice"),
        contentType: "audio/ogg",
        storedAt: 11,
      });
      expect(readdirSync(join(dataDir, "media", String(messageId))).sort()).toEqual(["0", "1"]);
    });
  });

  it("returns null when the file or the row is missing", () => {
    withFixture(({ db, dataDir, messageId }) => {
      expect(readMediaFile(db, dataDir, messageId, 0)).toBeNull();
      saveMediaFile(db, dataDir, fileInput(messageId, { bytes: Buffer.from("photo") }));
      rmSync(join(dataDir, "media", String(messageId), "0"));
      expect(readMediaFile(db, dataDir, messageId, 0)).toBeNull();
      expect(mediaRow(db, messageId, 0)?.content_type).toBe("image/jpeg");
    });
  });

  it("removes the file and the row and leaves the other attachment", () => {
    withFixture(({ db, dataDir, messageId }) => {
      saveMediaFile(db, dataDir, fileInput(messageId));
      saveMediaFile(
        db,
        dataDir,
        fileInput(messageId, { attachIndex: 1, bytes: Buffer.from("voice") }),
      );
      removeMediaFile(db, dataDir, messageId, 0);
      expect(readMediaFile(db, dataDir, messageId, 0)).toBeNull();
      expect(existsSync(join(dataDir, "media", String(messageId), "0"))).toBe(false);
      expect(readMediaFile(db, dataDir, messageId, 1)?.bytes.toString()).toBe("voice");
      expect(mediaCount(db)).toBe(1);
      removeMediaFile(db, dataDir, messageId, 0);
      expect(readMediaFile(db, dataDir, messageId, 1)?.bytes.toString()).toBe("voice");
    });
  });

  it("does not store a poll, and leaves an existing file in place", () => {
    withFixture(({ db, dataDir, messageId }) => {
      saveMediaFile(db, dataDir, fileInput(messageId, { bytes: Buffer.from("photo") }));
      expect(() =>
        saveMediaFile(
          db,
          dataDir,
          fileInput(messageId, {
            kind: "poll",
            bytes: Buffer.from("question"),
            contentType: "application/json",
            storedAt: 99,
          }),
        ),
      ).toThrow(TypeError);
      expect(readMediaFile(db, dataDir, messageId, 0)?.bytes.toString()).toBe("photo");
      expect(mediaRow(db, messageId, 0)?.stored_at).toBe(1_700_000_000);
      expect(readdirSync(join(dataDir, "media", String(messageId)))).toEqual(["0"]);
    });
  });

  it("writes nothing when the message row is missing", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "vk2tg-media-"));
    const db = openDatabase(":memory:");
    try {
      expect(() => saveMediaFile(db, dataDir, fileInput(1))).toThrow();
      expect(existsSync(join(dataDir, "media"))).toBe(false);
      expect(mediaCount(db)).toBe(0);
    } finally {
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("rolls back the row when the media directory cannot be created", () => {
    withFixture(({ db, dataDir, messageId }) => {
      saveMediaFile(
        db,
        dataDir,
        fileInput(messageId, { bytes: Buffer.from("one"), storedAt: 10 }),
      );
      rmSync(join(dataDir, "media"), { recursive: true });
      writeFileSync(join(dataDir, "media"), "blocked");

      expect(() =>
        saveMediaFile(
          db,
          dataDir,
          fileInput(messageId, { bytes: Buffer.from("two-two"), storedAt: 99 }),
        ),
      ).toThrow();

      expect(readFileSync(join(dataDir, "media"), "utf8")).toBe("blocked");
      expect(mediaRow(db, messageId, 0)).toEqual({
        rel_path: `media/${messageId}/0`,
        byte_size: 3,
        content_type: "image/jpeg",
        stored_at: 10,
      });
    });
  });

  it("does not follow a symlink that would leave media/", () => {
    withFixture(({ db, dataDir, messageId }) => {
      withOutside((outside) => {
        const secret = join(outside, "secret");
        writeFileSync(secret, "do-not-touch");
        mkdirSync(join(dataDir, "media"));
        symlinkSync(outside, join(dataDir, "media", String(messageId)));

        expect(() => saveMediaFile(db, dataDir, fileInput(messageId))).toThrow(
          /media path must stay inside media/,
        );
        expect(readFileSync(secret, "utf8")).toBe("do-not-touch");
        expect(readdirSync(outside)).toEqual(["secret"]);
        expect(mediaCount(db)).toBe(0);
      });
    });
  });

  it("does not write through a media directory that is a symlink", () => {
    withFixture(({ db, dataDir, messageId }) => {
      withOutside((outside) => {
        symlinkSync(outside, join(dataDir, "media"));
        expect(() => saveMediaFile(db, dataDir, fileInput(messageId))).toThrow(
          /media path must stay inside media/,
        );
        expect(readdirSync(outside)).toEqual([]);
        expect(mediaCount(db)).toBe(0);
      });
    });
  });

  it("replaces a symlinked attachment without writing the link target", () => {
    withFixture(({ db, dataDir, messageId }) => {
      withOutside((outside) => {
        const secret = join(outside, "secret");
        writeFileSync(secret, "do-not-touch");
        saveMediaFile(db, dataDir, fileInput(messageId, { bytes: Buffer.from("photo") }));
        const stored = join(dataDir, "media", String(messageId), "0");
        rmSync(stored);
        symlinkSync(secret, stored);

        expect(readMediaFile(db, dataDir, messageId, 0)).toBeNull();
        saveMediaFile(
          db,
          dataDir,
          fileInput(messageId, { bytes: Buffer.from("fresh"), storedAt: 30 }),
        );

        expect(lstatSync(stored).isSymbolicLink()).toBe(false);
        expect(readFileSync(stored).toString()).toBe("fresh");
        expect(readFileSync(secret, "utf8")).toBe("do-not-touch");
      });
    });
  });

  it("removes a symlink and leaves the target in place", () => {
    withFixture(({ db, dataDir, messageId }) => {
      withOutside((outside) => {
        const secret = join(outside, "secret");
        writeFileSync(secret, "do-not-touch");
        saveMediaFile(db, dataDir, fileInput(messageId));
        const stored = join(dataDir, "media", String(messageId), "0");
        rmSync(stored);
        symlinkSync(secret, stored);

        removeMediaFile(db, dataDir, messageId, 0);
        expect(existsSync(stored)).toBe(false);
        expect(readFileSync(secret, "utf8")).toBe("do-not-touch");
        expect(mediaCount(db)).toBe(0);
      });
    });
  });

  it("does not read or delete a file outside media/ when rel_path escapes", () => {
    withFixture(({ db, dataDir, messageId }) => {
      withOutside((outside) => {
        const secret = join(outside, "secret");
        writeFileSync(secret, "do-not-touch");
        const escaped = relative(dataDir, secret);
        db.prepare(
          `INSERT INTO media_files (
             message_id, attach_index, rel_path, byte_size, content_type, stored_at
           ) VALUES (?, 0, ?, 13, 'text/plain', 1)`,
        ).run(messageId, escaped);

        expect(escaped.startsWith("..")).toBe(true);
        expect(readMediaFile(db, dataDir, messageId, 0)).toBeNull();
        removeMediaFile(db, dataDir, messageId, 0);
        expect(readFileSync(secret, "utf8")).toBe("do-not-touch");
        expect(mediaCount(db)).toBe(0);
      });
    });
  });

  it("allows an empty attachment and rejects an empty content type", () => {
    withFixture(({ db, dataDir, messageId }) => {
      const record = saveMediaFile(
        db,
        dataDir,
        fileInput(messageId, { bytes: Buffer.alloc(0), contentType: "application/octet-stream" }),
      );
      expect(record.byteSize).toBe(0);
      expect(readMediaFile(db, dataDir, messageId, 0)?.bytes).toEqual(Buffer.alloc(0));
      expect(() =>
        saveMediaFile(db, dataDir, fileInput(messageId, { contentType: "" })),
      ).toThrow(TypeError);
    });
  });
});
