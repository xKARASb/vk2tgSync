import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { openDatabase } from "../db/open.js";
import { start, stop, sweep } from "./cleanup.js";
import { isFresh, saveMediaFile } from "./store.js";

type Bridge = ReturnType<typeof openDatabase>;

const MEDIA_JSON = '[{"kind":"photo","ownerId":1,"id":2}]';
const STORED_AT = 1_700_000_000;
const DAY_SECONDS = 86400;
const MB = 1024 * 1024;
const HOUR_MS = 3_600_000;

interface MessageSnap {
  id: number;
  body: string;
  extra: string | null;
  media: string | null;
}

interface Fixture {
  db: Bridge;
  dataDir: string;
  addMessage: (media?: string) => number;
}

function withFixture(run: (fx: Fixture) => void): void {
  const dataDir = mkdtempSync(join(tmpdir(), "vk2tg-cleanup-"));
  const db = openDatabase(":memory:");
  let peer = 1;
  const addMessage = (media: string = MEDIA_JSON): number => {
    const peerId = peer++;
    db.prepare("INSERT INTO peers (peer_id, updated_at) VALUES (?, ?)").run(peerId, 1);
    const result = db
      .prepare(
        `INSERT INTO messages (peer_id, vk_message_id, direction, body, extra, created_at, media)
         VALUES (?, ?, 'in', 'hello', 'extra', 1, ?)`,
      )
      .run(peerId, peerId, media);
    return Number(result.lastInsertRowid);
  };
  try {
    run({ db, dataDir, addMessage });
  } finally {
    stop();
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

function withOutside(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "vk2tg-cleanup-out-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function store(
  fx: Fixture,
  messageId: number,
  attachIndex: number,
  storedAt: number,
  bytes: Buffer = Buffer.from("bytes"),
): void {
  saveMediaFile(fx.db, fx.dataDir, {
    messageId,
    attachIndex,
    bytes,
    contentType: "application/octet-stream",
    storedAt,
  });
}

function setByteSize(db: Bridge, messageId: number, attachIndex: number, byteSize: number): void {
  db.prepare(
    "UPDATE media_files SET byte_size = ? WHERE message_id = ? AND attach_index = ?",
  ).run(byteSize, messageId, attachIndex);
}

function filePath(dataDir: string, messageId: number, attachIndex: number): string {
  return join(dataDir, "media", String(messageId), String(attachIndex));
}

function rowCount(db: Bridge): number {
  const row = db.prepare<[], { n: number }>("SELECT COUNT(*) AS n FROM media_files").get();
  return row?.n ?? 0;
}

function messageSnap(db: Bridge, id: number): MessageSnap | null {
  const row = db
    .prepare<[number], MessageSnap>("SELECT id, body, extra, media FROM messages WHERE id = ?")
    .get(id);
  return row ?? null;
}

function messageCount(db: Bridge): number {
  const row = db.prepare<[], { n: number }>("SELECT COUNT(*) AS n FROM messages").get();
  return row?.n ?? 0;
}

function runSweep(
  fx: Fixture,
  now: number,
  retentionDays = 14,
  maxTotalMb: number | null = null,
): void {
  sweep({
    db: fx.db,
    dataDir: fx.dataDir,
    retentionDays,
    maxTotalMb,
    now,
  });
}

describe("media cleanup", () => {
  afterEach(() => {
    stop();
    vi.useRealTimers();
  });

  it("does not read process.env or call the network", () => {
    const source = readFileSync(new URL("./cleanup.ts", import.meta.url), "utf8");
    expect(source.includes("process.env")).toBe(false);
    expect(source.includes("fetch(")).toBe(false);
    expect(source.includes("node:http")).toBe(false);
    expect(source.includes("node:https")).toBe(false);
    expect(source.includes("isFresh")).toBe(true);
    expect(source.includes('from "./store.js"')).toBe(true);
  });

  it("deletes a file when isFresh is false and keeps one that is still inside the window", () => {
    withFixture((fx) => {
      const id = fx.addMessage();
      const freshAt = STORED_AT;
      const staleAt = STORED_AT - 14 * DAY_SECONDS;
      store(fx, id, 0, freshAt, Buffer.from("fresh"));
      store(fx, id, 1, staleAt, Buffer.from("stale"));
      const before = messageSnap(fx.db, id);
      const now = STORED_AT;

      expect(isFresh(freshAt, now, 14)).toBe(true);
      expect(isFresh(staleAt, now, 14)).toBe(false);

      const clock = vi.spyOn(Date, "now");
      try {
        runSweep(fx, now);
        expect(clock).not.toHaveBeenCalled();
      } finally {
        clock.mockRestore();
      }

      expect(readFileSync(filePath(fx.dataDir, id, 0)).toString()).toBe("fresh");
      expect(existsSync(filePath(fx.dataDir, id, 1))).toBe(false);
      expect(rowCount(fx.db)).toBe(1);
      expect(messageCount(fx.db)).toBe(1);
      expect(messageSnap(fx.db, id)).toEqual(before);
    });
  });

  it("expires on stored_at plus retention days times 86400, not on a local midnight", () => {
    const retentionDays = 14;
    const window = retentionDays * DAY_SECONDS;
    expect(STORED_AT % DAY_SECONDS).not.toBe(0);

    withFixture((fx) => {
      const id = fx.addMessage();
      store(fx, id, 0, STORED_AT, Buffer.from("edge"));
      runSweep(fx, STORED_AT + window - 1, retentionDays);
      expect(readFileSync(filePath(fx.dataDir, id, 0)).toString()).toBe("edge");
      expect(isFresh(STORED_AT, STORED_AT + window - 1, retentionDays)).toBe(true);

      runSweep(fx, STORED_AT + window, retentionDays);
      expect(existsSync(filePath(fx.dataDir, id, 0))).toBe(false);
      expect(rowCount(fx.db)).toBe(0);
      expect(isFresh(STORED_AT, STORED_AT + window, retentionDays)).toBe(false);
      expect(messageSnap(fx.db, id)?.media).toBe(MEDIA_JSON);
    });
  });

  it("keeps an expired row's message when the file is already gone", () => {
    withFixture((fx) => {
      const id = fx.addMessage();
      store(fx, id, 0, STORED_AT);
      rmSync(filePath(fx.dataDir, id, 0));
      runSweep(fx, STORED_AT + 14 * DAY_SECONDS);
      expect(rowCount(fx.db)).toBe(0);
      expect(messageSnap(fx.db, id)?.body).toBe("hello");
      expect(messageSnap(fx.db, id)?.media).toBe(MEDIA_JSON);
    });
  });

  it("leaves every fresh file in place when no cap is set", () => {
    withFixture((fx) => {
      const id = fx.addMessage();
      store(fx, id, 0, STORED_AT, Buffer.from("photo"));
      setByteSize(fx.db, id, 0, 50 * MB);
      runSweep(fx, STORED_AT, 14, null);
      expect(readFileSync(filePath(fx.dataDir, id, 0)).toString()).toBe("photo");
      expect(rowCount(fx.db)).toBe(1);
    });
  });

  it("treats one megabyte as 1024 * 1024 bytes of byte_size", () => {
    withFixture((fx) => {
      const id = fx.addMessage();
      store(fx, id, 0, STORED_AT, Buffer.from("decimal"));
      setByteSize(fx.db, id, 0, 1000 * 1000 + 1);
      runSweep(fx, STORED_AT, 14, 1);
      expect(readFileSync(filePath(fx.dataDir, id, 0)).toString()).toBe("decimal");
    });

    withFixture((fx) => {
      const id = fx.addMessage();
      store(fx, id, 0, STORED_AT, Buffer.from("exact"));
      setByteSize(fx.db, id, 0, MB);
      runSweep(fx, STORED_AT, 14, 1);
      expect(readFileSync(filePath(fx.dataDir, id, 0)).toString()).toBe("exact");
      expect(rowCount(fx.db)).toBe(1);
    });

    withFixture((fx) => {
      const id = fx.addMessage();
      store(fx, id, 0, STORED_AT, Buffer.from("over"));
      setByteSize(fx.db, id, 0, MB + 1);
      runSweep(fx, STORED_AT, 14, 1);
      expect(existsSync(filePath(fx.dataDir, id, 0))).toBe(false);
      expect(rowCount(fx.db)).toBe(0);
      expect(messageSnap(fx.db, id)?.media).toBe(MEDIA_JSON);
    });
  });

  it("keeps files whose byte_size sums to the cap and drops the oldest byte over it", () => {
    withFixture((fx) => {
      const older = fx.addMessage();
      const newer = fx.addMessage();
      store(fx, older, 0, STORED_AT, Buffer.from("old"));
      store(fx, newer, 0, STORED_AT + 1, Buffer.from("new"));
      setByteSize(fx.db, older, 0, MB / 2 + 1);
      setByteSize(fx.db, newer, 0, MB / 2);
      runSweep(fx, STORED_AT + 10, 14, 1);
      expect(existsSync(filePath(fx.dataDir, older, 0))).toBe(false);
      expect(readFileSync(filePath(fx.dataDir, newer, 0)).toString()).toBe("new");
    });
  });

  it("evicts the older stored_at before a lower message id", () => {
    withFixture((fx) => {
      const lowerId = fx.addMessage();
      const higherId = fx.addMessage();
      expect(lowerId).toBeLessThan(higherId);
      store(fx, lowerId, 0, STORED_AT + 50, Buffer.from("newer"));
      store(fx, higherId, 0, STORED_AT, Buffer.from("older"));
      setByteSize(fx.db, lowerId, 0, MB);
      setByteSize(fx.db, higherId, 0, MB);
      runSweep(fx, STORED_AT + 50, 14, 1);
      expect(existsSync(filePath(fx.dataDir, higherId, 0))).toBe(false);
      expect(readFileSync(filePath(fx.dataDir, lowerId, 0)).toString()).toBe("newer");
    });
  });

  it("breaks stored_at ties by message id, then by attach index", () => {
    withFixture((fx) => {
      const low = fx.addMessage();
      const high = fx.addMessage();
      store(fx, low, 0, STORED_AT, Buffer.from("low-0"));
      store(fx, low, 1, STORED_AT, Buffer.from("low-1"));
      store(fx, high, 0, STORED_AT, Buffer.from("high-0"));
      setByteSize(fx.db, low, 0, MB);
      setByteSize(fx.db, low, 1, MB);
      setByteSize(fx.db, high, 0, MB);

      runSweep(fx, STORED_AT, 14, 1);

      expect(existsSync(filePath(fx.dataDir, low, 0))).toBe(false);
      expect(existsSync(filePath(fx.dataDir, low, 1))).toBe(false);
      expect(readFileSync(filePath(fx.dataDir, high, 0)).toString()).toBe("high-0");
      expect(rowCount(fx.db)).toBe(1);
    });
  });

  it("applies the cap only to files that are still fresh", () => {
    withFixture((fx) => {
      const id = fx.addMessage();
      store(fx, id, 0, STORED_AT - 14 * DAY_SECONDS, Buffer.from("expired"));
      store(fx, id, 1, STORED_AT, Buffer.from("kept"));
      setByteSize(fx.db, id, 0, 5 * MB);
      setByteSize(fx.db, id, 1, MB);
      runSweep(fx, STORED_AT, 14, 1);
      expect(existsSync(filePath(fx.dataDir, id, 0))).toBe(false);
      expect(readFileSync(filePath(fx.dataDir, id, 1)).toString()).toBe("kept");
      expect(messageSnap(fx.db, id)?.media).toBe(MEDIA_JSON);
    });
  });

  it("deletes an orphan file inside media and leaves the rest of the data directory", () => {
    withFixture((fx) => {
      const id = fx.addMessage();
      store(fx, id, 0, STORED_AT, Buffer.from("kept"));
      const messageDir = join(fx.dataDir, "media", String(id));
      writeFileSync(join(messageDir, "notes.txt"), "orphan");
      writeFileSync(join(messageDir, ".0.partial"), "partial");
      mkdirSync(join(fx.dataDir, "media", "stray"));
      writeFileSync(join(fx.dataDir, "media", "stray", "file.bin"), "stray");
      writeFileSync(join(fx.dataDir, "secret.txt"), "do-not-touch");
      mkdirSync(join(fx.dataDir, "other"));
      writeFileSync(join(fx.dataDir, "other", "secret.txt"), "do-not-touch");

      runSweep(fx, STORED_AT);

      expect(readFileSync(filePath(fx.dataDir, id, 0)).toString()).toBe("kept");
      expect(existsSync(join(messageDir, "notes.txt"))).toBe(false);
      expect(existsSync(join(messageDir, ".0.partial"))).toBe(false);
      expect(existsSync(join(fx.dataDir, "media", "stray", "file.bin"))).toBe(false);
      expect(readFileSync(join(fx.dataDir, "secret.txt"), "utf8")).toBe("do-not-touch");
      expect(readFileSync(join(fx.dataDir, "other", "secret.txt"), "utf8")).toBe("do-not-touch");
      expect(rowCount(fx.db)).toBe(1);
    });
  });

  it("does not follow a symlink out of media", () => {
    withFixture((fx) => {
      withOutside((outside) => {
        const secret = join(outside, "secret");
        writeFileSync(secret, "do-not-touch");
        mkdirSync(join(fx.dataDir, "media"));
        symlinkSync(outside, join(fx.dataDir, "media", "linked"));
        symlinkSync(secret, join(fx.dataDir, "media", "link-file"));

        runSweep(fx, STORED_AT);

        expect(readFileSync(secret, "utf8")).toBe("do-not-touch");
        expect(existsSync(join(fx.dataDir, "media", "linked"))).toBe(false);
        expect(existsSync(join(fx.dataDir, "media", "link-file"))).toBe(false);
        expect(readdirSafe(outside)).toEqual(["secret"]);
      });
    });
  });

  it("does not walk a media directory that is a symlink", () => {
    withFixture((fx) => {
      withOutside((outside) => {
        const secret = join(outside, "secret");
        writeFileSync(secret, "do-not-touch");
        symlinkSync(outside, join(fx.dataDir, "media"));

        runSweep(fx, STORED_AT);

        expect(readFileSync(secret, "utf8")).toBe("do-not-touch");
        expect(lstatSync(join(fx.dataDir, "media")).isSymbolicLink()).toBe(true);
        expect(readdirSafe(outside)).toEqual(["secret"]);
      });
    });
  });

  it("removes an expired symlink and leaves its target in place", () => {
    withFixture((fx) => {
      withOutside((outside) => {
        const secret = join(outside, "secret");
        writeFileSync(secret, "do-not-touch");
        const id = fx.addMessage();
        store(fx, id, 0, STORED_AT, Buffer.from("photo"));
        const stored = filePath(fx.dataDir, id, 0);
        rmSync(stored);
        symlinkSync(secret, stored);

        runSweep(fx, STORED_AT + 14 * DAY_SECONDS);

        expect(existsSync(stored)).toBe(false);
        expect(readFileSync(secret, "utf8")).toBe("do-not-touch");
        expect(rowCount(fx.db)).toBe(0);
        expect(messageSnap(fx.db, id)?.media).toBe(MEDIA_JSON);
      });
    });
  });

  it("does not delete a file outside media when rel_path escapes", () => {
    withFixture((fx) => {
      withOutside((outside) => {
        const secret = join(outside, "secret");
        writeFileSync(secret, "do-not-touch");
        const id = fx.addMessage();
        const escaped = relative(fx.dataDir, secret);
        expect(escaped.startsWith("..")).toBe(true);
        fx.db
          .prepare(
            `INSERT INTO media_files (
               message_id, attach_index, rel_path, byte_size, content_type, stored_at
             ) VALUES (?, 0, ?, 13, 'text/plain', ?)`,
          )
          .run(id, escaped, STORED_AT);

        runSweep(fx, STORED_AT + 14 * DAY_SECONDS);

        expect(readFileSync(secret, "utf8")).toBe("do-not-touch");
        expect(rowCount(fx.db)).toBe(0);
        expect(messageCount(fx.db)).toBe(1);
      });
    });
  });

  it("ignores DATA_DIR in the environment and uses the dataDir argument", () => {
    withFixture((fx) => {
      const previous = process.env.DATA_DIR;
      const decoy = mkdtempSync(join(tmpdir(), "vk2tg-cleanup-decoy-"));
      process.env.DATA_DIR = decoy;
      try {
        writeFileSync(join(decoy, "secret.txt"), "do-not-touch");
        const id = fx.addMessage();
        store(fx, id, 0, STORED_AT - 14 * DAY_SECONDS, Buffer.from("gone"));
        runSweep(fx, STORED_AT);
        expect(existsSync(filePath(fx.dataDir, id, 0))).toBe(false);
        expect(readFileSync(join(decoy, "secret.txt"), "utf8")).toBe("do-not-touch");
        expect(existsSync(join(decoy, "media"))).toBe(false);
      } finally {
        if (previous === undefined) delete process.env.DATA_DIR;
        else process.env.DATA_DIR = previous;
        rmSync(decoy, { recursive: true, force: true });
      }
    });
  });

  it("refuses a non-positive retention or cap and leaves files in place", () => {
    withFixture((fx) => {
      const id = fx.addMessage();
      store(fx, id, 0, STORED_AT, Buffer.from("stay"));
      expect(() => runSweep(fx, STORED_AT, 0, null)).toThrow(TypeError);
      expect(() => runSweep(fx, STORED_AT, 14, 0)).toThrow(TypeError);
      expect(() =>
        sweep({
          db: fx.db,
          dataDir: "",
          retentionDays: 14,
          maxTotalMb: null,
          now: STORED_AT,
        }),
      ).toThrow(TypeError);
      expect(readFileSync(filePath(fx.dataDir, id, 0)).toString()).toBe("stay");
      expect(rowCount(fx.db)).toBe(1);
    });
  });

  it("runs sweep immediately and then every hour until stop", () => {
    vi.useFakeTimers();
    withFixture((fx) => {
      const id = fx.addMessage();
      store(fx, id, 0, STORED_AT, Buffer.from("first"));
      const times = [STORED_AT, STORED_AT + 14 * DAY_SECONDS];
      let tick = 0;
      start({
        db: fx.db,
        dataDir: fx.dataDir,
        retentionDays: 14,
        maxTotalMb: null,
        now: () => times[Math.min(tick++, times.length - 1)] ?? STORED_AT,
      });

      expect(readFileSync(filePath(fx.dataDir, id, 0)).toString()).toBe("first");
      expect(tick).toBe(1);

      vi.advanceTimersByTime(HOUR_MS - 1);
      expect(existsSync(filePath(fx.dataDir, id, 0))).toBe(true);
      expect(tick).toBe(1);

      vi.advanceTimersByTime(1);
      expect(existsSync(filePath(fx.dataDir, id, 0))).toBe(false);
      expect(tick).toBe(2);
      expect(messageSnap(fx.db, id)?.media).toBe(MEDIA_JSON);

      store(fx, id, 0, STORED_AT, Buffer.from("after-stop"));
      stop();
      vi.advanceTimersByTime(HOUR_MS * 3);
      expect(readFileSync(filePath(fx.dataDir, id, 0)).toString()).toBe("after-stop");
      expect(tick).toBe(2);
    });
  });

  it("uses the current unix time when start is given no clock", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(STORED_AT * 1000));
    withFixture((fx) => {
      const id = fx.addMessage();
      store(fx, id, 0, STORED_AT, Buffer.from("now"));
      start({
        db: fx.db,
        dataDir: fx.dataDir,
        retentionDays: 14,
        maxTotalMb: null,
      });
      expect(readFileSync(filePath(fx.dataDir, id, 0)).toString()).toBe("now");
      stop();
    });
  });

  it("replaces the previous timer when start is called again", () => {
    vi.useFakeTimers();
    withFixture((fx) => {
      let calls = 0;
      const options = {
        db: fx.db,
        dataDir: fx.dataDir,
        retentionDays: 14,
        maxTotalMb: null as number | null,
        now: () => {
          calls += 1;
          return STORED_AT;
        },
      };
      start(options);
      expect(calls).toBe(1);
      vi.advanceTimersByTime(HOUR_MS);
      expect(calls).toBe(2);

      start(options);
      expect(calls).toBe(3);
      vi.advanceTimersByTime(HOUR_MS);
      expect(calls).toBe(4);
      stop();
      vi.advanceTimersByTime(HOUR_MS);
      expect(calls).toBe(4);
    });
  });

  it("lets stop run before start", () => {
    expect(() => stop()).not.toThrow();
  });
});

function readdirSafe(dir: string): string[] {
  return readdirSync(dir);
}
