import { describe, expect, it } from "vitest";
import { insertMessage, type Message } from "./messages.js";
import { openDatabase } from "./open.js";
import { getPeer, upsertPeer } from "./peers.js";
import {
  SUMMARY_WINDOW_CAP,
  UNREAD_FALLBACK_HOURS,
  InvalidSummaryLimitError,
  loadHoursWindow,
  loadLastWindow,
  loadSinceWindow,
  loadUnreadWindow,
  readPeerRead,
  readSummary,
  setPeerRead,
  writeSummary,
  type SummaryCacheKey,
  type SummaryWindow,
} from "./summaries.js";

type Bridge = ReturnType<typeof openDatabase>;

/** November 2023. Far from the wall clock, so a window that calls Date.now() comes back empty. */
const NOW = 1_700_000_000;

const EMPTY_WINDOW: SummaryWindow = {
  messages: [],
  truncated: false,
  startMessageId: null,
  endMessageId: null,
};

function withMemory(run: (db: Bridge) => void): void {
  const db = openDatabase(":memory:");
  try {
    run(db);
  } finally {
    db.close();
  }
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

function bodies(window: { messages: readonly { body: string }[] }): string[] {
  return window.messages.map((row) => row.body);
}

interface Chat {
  now: number;
  stale: Message;
  edge: Message;
  backdated: Message;
  older: Message;
  anchor: Message;
  tied: Message;
  newer: Message;
  ahead: Message;
  elsewhere: Message;
}

function seedChat(db: Bridge): Chat {
  const now = NOW;
  upsertPeer(db, { peerId: 7, title: "Ann", now: 1 });
  upsertPeer(db, { peerId: 8, title: "Bob", now: 1 });
  const add = (
    peerId: number,
    vkMessageId: number,
    body: string,
    createdAt: number,
    direction: "in" | "out" = "in",
  ): Message =>
    insertMessage(db, { peerId, vkMessageId, body, createdAt, direction }, 2).message;

  const stale = add(7, 5101, "stale", now - 3600 - 1);
  const edge = add(7, 5102, "edge", now - 3600);
  const older = add(7, 5103, "older", now - 100, "out");
  const anchor = add(7, 5104, "anchor", now - 50, "out");
  const elsewhere = insertMessage(
    db,
    {
      peerId: 8,
      vkMessageId: 5104,
      direction: "out",
      senderVkId: 15,
      senderName: "Bob",
      body: "elsewhere",
      extra: "<a>photo</a>",
      createdAt: now,
      tgChatId: 5,
      tgMessageId: 9,
      randomId: 42,
    },
    2,
  ).message;
  const tied = add(7, 5105, "tied", now - 50);
  const newer = add(7, 5106, "newer", now);
  const ahead = add(7, 5107, "ahead", now + 5);
  // Inserted last, so this id is the greatest, but the timestamp is before the anchor.
  const backdated = add(7, 5108, "backdated", now - 200);
  return { now, stale, edge, backdated, older, anchor, tied, newer, ahead, elsewhere };
}

describe("summary windows", () => {
  it("keeps last, hours, and since inside the peer and returns both directions oldest first", () => {
    withMemory((db) => {
      const chat = seedChat(db);
      const { now, anchor, edge, ahead, newer, elsewhere } = chat;

      expect(anchor.vkMessageId).not.toBe(anchor.id);
      expect(anchor.id).not.toBe(elsewhere.id);

      const last = loadLastWindow(db, 7, 10);
      expect(bodies(last)).toEqual([
        "stale",
        "edge",
        "backdated",
        "older",
        "anchor",
        "tied",
        "newer",
        "ahead",
      ]);
      expect(last.truncated).toBe(false);
      expect(last.startMessageId).toBe(chat.stale.id);
      expect(last.endMessageId).toBe(ahead.id);
      expect(last.messages.some((row) => row.direction === "in")).toBe(true);
      expect(last.messages.some((row) => row.direction === "out")).toBe(true);
      expect(last.messages.every((row) => row.peerId === 7)).toBe(true);
      expect(bodies(loadLastWindow(db, 7, 2))).toEqual(["newer", "ahead"]);
      expect(loadLastWindow(db, 7, 2).startMessageId).toBe(newer.id);
      expect(loadLastWindow(db, 7, 2).endMessageId).toBe(ahead.id);
      expect(bodies(loadLastWindow(db, 8, 10))).toEqual(["elsewhere"]);

      const hours = loadHoursWindow(db, 7, 1, now);
      expect(bodies(hours)).toEqual([
        "edge",
        "backdated",
        "older",
        "anchor",
        "tied",
        "newer",
        "ahead",
      ]);
      expect(hours.truncated).toBe(false);
      expect(hours.startMessageId).toBe(edge.id);
      expect(hours.endMessageId).toBe(ahead.id);
      expect(hours.messages.every((row) => row.peerId === 7)).toBe(true);
      expect(bodies(loadHoursWindow(db, 8, 1, now))).toEqual(["elsewhere"]);
      expect(() => loadHoursWindow(db, 7, 0, now)).toThrow(TypeError);
      expect(() => loadHoursWindow(db, 7, 1.5, now)).toThrow(TypeError);

      const since = loadSinceWindow(db, 7, anchor.id);
      expect(bodies(since)).toEqual(["anchor", "tied", "newer", "ahead"]);
      expect(since.truncated).toBe(false);
      expect(since.startMessageId).toBe(anchor.id);
      expect(since.endMessageId).toBe(ahead.id);
      expect(since.messages.every((row) => row.peerId === 7)).toBe(true);
      expect(bodies(loadSinceWindow(db, 7, chat.tied.id))).toEqual(["tied", "newer", "ahead"]);
      expect(bodies(loadSinceWindow(db, 7, chat.backdated.id))).toEqual([
        "backdated",
        "older",
        "anchor",
        "tied",
        "newer",
        "ahead",
      ]);
      expect(loadSinceWindow(db, 7, elsewhere.id)).toEqual(EMPTY_WINDOW);
      expect(loadSinceWindow(db, 7, anchor.vkMessageId)).toEqual(EMPTY_WINDOW);
      expect(loadSinceWindow(db, 7, 999_999)).toEqual(EMPTY_WINDOW);
      expect(loadSinceWindow(db, 8, elsewhere.id).messages).toEqual([elsewhere]);
    });
  });

  it("returns an empty window when the peer has no rows", () => {
    withMemory((db) => {
      upsertPeer(db, { peerId: 7, now: 1 });
      expect(loadLastWindow(db, 7, 50)).toEqual(EMPTY_WINDOW);
      expect(loadHoursWindow(db, 7, 24, NOW)).toEqual(EMPTY_WINDOW);
      expect(loadSinceWindow(db, 7, 1)).toEqual(EMPTY_WINDOW);
      expect(loadUnreadWindow(db, 7, NOW)).toEqual({ ...EMPTY_WINDOW, cursorMissing: true });
      expect(readPeerRead(db, 7)).toBeNull();
    });
  });

  it("rejects a last-N limit outside 1..500", () => {
    withMemory((db) => {
      upsertPeer(db, { peerId: 7, now: 1 });
      insertMessage(db, { peerId: 7, vkMessageId: 1, direction: "in", body: "one", createdAt: 10 }, 2);
      insertMessage(db, { peerId: 7, vkMessageId: 2, direction: "out", body: "two", createdAt: 20 }, 2);

      for (const limit of [0, -1, 1.5, 501, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(() => loadLastWindow(db, 7, limit)).toThrow(InvalidSummaryLimitError);
      }
      expect(() => loadLastWindow(db, 7, "10" as unknown as number)).toThrow(
        InvalidSummaryLimitError,
      );

      try {
        loadLastWindow(db, 7, 0);
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(InvalidSummaryLimitError);
        expect(error).toMatchObject({ kind: "invalid_limit" });
      }

      expect(bodies(loadLastWindow(db, 7, 1))).toEqual(["two"]);
      const all = loadLastWindow(db, 7, SUMMARY_WINDOW_CAP);
      expect(bodies(all)).toEqual(["one", "two"]);
      expect(all.truncated).toBe(false);
      expect(all.startMessageId).toBe(all.messages[0]?.id ?? null);
      expect(all.endMessageId).toBe(all.messages[1]?.id ?? null);
    });
  });
});

describe("unread window", () => {
  it("uses the 24 hour window and a missing-cursor flag when no read mark exists", () => {
    withMemory((db) => {
      const now = NOW;
      const day = UNREAD_FALLBACK_HOURS * 3600;
      upsertPeer(db, { peerId: 7, title: "Ann", now: 1 });
      upsertPeer(db, { peerId: 8, title: "Bob", now: 1 });
      const add = (
        peerId: number,
        vkMessageId: number,
        body: string,
        createdAt: number,
        direction: "in" | "out" = "in",
      ): Message =>
        insertMessage(db, { peerId, vkMessageId, body, createdAt, direction }, 2).message;

      const ancient = add(7, 1, "ancient", now - day - 100);
      const oldUnread = add(7, 2, "old-unread", now - day - 50);
      const edge = add(7, 3, "edge", now - day);
      const recent = add(7, 4, "recent", now - 5, "out");
      add(8, 1, "elsewhere", now);

      const hours = loadHoursWindow(db, 7, UNREAD_FALLBACK_HOURS, now);
      const unread = loadUnreadWindow(db, 7, now);
      expect(unread).toEqual({ ...hours, cursorMissing: true });
      expect(bodies(unread)).toEqual(["edge", "recent"]);
      expect(unread.startMessageId).toBe(edge.id);
      expect(unread.endMessageId).toBe(recent.id);
      expect(bodies(loadLastWindow(db, 7, 20))).toEqual([
        "ancient",
        "old-unread",
        "edge",
        "recent",
      ]);
      expect(readPeerRead(db, 7)).toBeNull();

      const moved = setPeerRead(db, 7, ancient.id, 42);
      expect(moved).toEqual({ peerId: 7, messageId: ancient.id, updatedAt: 42 });
      const afterCursor = loadUnreadWindow(db, 7, now);
      expect(afterCursor.cursorMissing).toBe(false);
      expect(bodies(afterCursor)).toEqual(["old-unread", "edge", "recent"]);
      expect(afterCursor.startMessageId).toBe(oldUnread.id);
      expect(afterCursor.endMessageId).toBe(recent.id);
      expect(readPeerRead(db, 7)).toEqual(moved);

      setPeerRead(db, 7, recent.id, 43);
      const caughtUp = loadUnreadWindow(db, 7, now);
      expect(caughtUp).toEqual({ ...EMPTY_WINDOW, cursorMissing: false });
      expect(readPeerRead(db, 7)).toEqual({
        peerId: 7,
        messageId: recent.id,
        updatedAt: 43,
      });
    });
  });

  it("is strictly newer than the cursor, including a tie on created_at", () => {
    withMemory((db) => {
      upsertPeer(db, { peerId: 7, now: 1 });
      upsertPeer(db, { peerId: 8, now: 1 });
      const add = (peerId: number, vkMessageId: number, body: string, createdAt: number): Message =>
        insertMessage(
          db,
          { peerId, vkMessageId, body, createdAt, direction: "in" },
          2,
        ).message;

      const cursor = add(7, 1, "cursor", 200);
      add(7, 2, "earlier", 100);
      const tied = add(7, 3, "tied", 200);
      const later = add(7, 4, "later", 300);
      add(8, 1, "other", 400);

      setPeerRead(db, 7, cursor.id, 7);
      const unread = loadUnreadWindow(db, 7, NOW);
      expect(bodies(unread)).toEqual(["tied", "later"]);
      expect(unread.cursorMissing).toBe(false);
      expect(unread.startMessageId).toBe(tied.id);
      expect(unread.endMessageId).toBe(later.id);
      expect(readPeerRead(db, 7)).toEqual({ peerId: 7, messageId: cursor.id, updatedAt: 7 });
    });
  });
});

describe("summary cache", () => {
  it("returns the body only for the same peer, model, and boundary ids", () => {
    withMemory((db) => {
      upsertPeer(db, { peerId: 7, now: 1 });
      upsertPeer(db, { peerId: 8, now: 1 });
      const key: SummaryCacheKey = {
        peerId: 7,
        model: "GigaChat-2",
        startMessageId: 10,
        endMessageId: 40,
      };
      const createdAt = db.prepare<[number, string], { created_at: number }>(
        "SELECT created_at FROM summaries WHERE peer_id = ? AND model = ?",
      );

      expect(readSummary(db, key)).toBeNull();
      expect(() => writeSummary(db, key, "", 1)).toThrow(TypeError);
      expect(readSummary(db, key)).toBeNull();

      writeSummary(db, key, "kept", 55);
      expect(readSummary(db, key)).toBe("kept");
      expect(readSummary(db, { ...key, peerId: 8 })).toBeNull();
      expect(readSummary(db, { ...key, model: "GigaChat-2-Pro" })).toBeNull();
      expect(readSummary(db, { ...key, startMessageId: 11 })).toBeNull();
      expect(readSummary(db, { ...key, endMessageId: 41 })).toBeNull();
      expect(createdAt.get(7, key.model)).toEqual({ created_at: 55 });

      writeSummary(db, { ...key, peerId: 8 }, "other", 56);
      expect(readSummary(db, key)).toBe("kept");
      expect(readSummary(db, { ...key, peerId: 8 })).toBe("other");

      writeSummary(db, key, "replaced", 77);
      expect(readSummary(db, key)).toBe("replaced");
      expect(createdAt.get(7, key.model)).toEqual({ created_at: 77 });

      expect(() => writeSummary(db, key, "", 88)).toThrow(TypeError);
      expect(readSummary(db, key)).toBe("replaced");
      expect(createdAt.get(7, key.model)).toEqual({ created_at: 77 });

      expectConstraint(
        () => writeSummary(db, { ...key, peerId: 404 }, "nope", 1),
        "SQLITE_CONSTRAINT_FOREIGNKEY",
      );
      expect(readSummary(db, key)).toBe("replaced");
    });
  });
});

describe("peer read cursor", () => {
  it("moves only when setPeerRead is called, not when a window is loaded", () => {
    withMemory((db) => {
      const chat = seedChat(db);
      expect(readPeerRead(db, 7)).toBeNull();

      loadLastWindow(db, 7, 10);
      loadHoursWindow(db, 7, 24, chat.now);
      loadSinceWindow(db, 7, chat.anchor.id);
      loadUnreadWindow(db, 7, chat.now);
      expect(readPeerRead(db, 7)).toBeNull();
      expect(readPeerRead(db, 8)).toBeNull();

      const moved = setPeerRead(db, 7, chat.anchor.id, 42);
      expect(moved).toEqual({ peerId: 7, messageId: chat.anchor.id, updatedAt: 42 });
      expect(moved.messageId).not.toBe(chat.anchor.vkMessageId);
      expect(readPeerRead(db, 7)).toEqual(moved);

      loadLastWindow(db, 7, 10);
      loadHoursWindow(db, 7, 1, chat.now);
      loadSinceWindow(db, 7, chat.anchor.id);
      loadUnreadWindow(db, 7, chat.now);
      expect(readPeerRead(db, 7)).toEqual(moved);
      expect(readPeerRead(db, 8)).toBeNull();

      const again = setPeerRead(db, 7, chat.newer.id, 43);
      expect(again).toEqual({ peerId: 7, messageId: chat.newer.id, updatedAt: 43 });
      expect(readPeerRead(db, 7)).toEqual(again);

      expect(() => setPeerRead(db, 7, chat.elsewhere.id, 99)).toThrow(TypeError);
      expect(() => setPeerRead(db, 7, 999_999, 99)).toThrow(TypeError);
      expect(() => setPeerRead(db, 404, chat.anchor.id, 99)).toThrow(TypeError);
      expect(readPeerRead(db, 7)).toEqual(again);
      expect(readPeerRead(db, 404)).toBeNull();
      expect(getPeer(db, 404)).toBeNull();
    });
  });
});

describe("window cap", () => {
  it("keeps the newest 500 and sets truncated when the window is larger", () => {
    withMemory((db) => {
      const now = NOW;
      const count = SUMMARY_WINDOW_CAP + 1;
      upsertPeer(db, { peerId: 7, now: 1 });
      upsertPeer(db, { peerId: 8, now: 1 });

      const rows: Message[] = [];
      const write = db.transaction(() => {
        for (let n = 1; n <= count; n += 1) {
          rows.push(
            insertMessage(
              db,
              {
                peerId: 7,
                vkMessageId: 8000 + n,
                direction: n % 2 === 0 ? "out" : "in",
                body: String(n),
                createdAt: now - count + n,
              },
              1,
            ).message,
          );
        }
      });
      write();
      insertMessage(
        db,
        { peerId: 8, vkMessageId: 1, direction: "in", body: "other", createdAt: now + 1 },
        1,
      );

      const oldest = rows[0];
      const second = rows[1];
      const newest = rows[rows.length - 1];
      if (!oldest || !second || !newest) expect.unreachable();

      const hours = loadHoursWindow(db, 7, 1, now);
      const since = loadSinceWindow(db, 7, oldest.id);
      const last = loadLastWindow(db, 7, SUMMARY_WINDOW_CAP);
      const kept = rows.slice(1);

      expect(hours.truncated).toBe(true);
      expect(since.truncated).toBe(true);
      expect(last.truncated).toBe(false);
      expect(hours.messages).toHaveLength(SUMMARY_WINDOW_CAP);
      expect(since.messages).toHaveLength(SUMMARY_WINDOW_CAP);
      expect(last.messages).toHaveLength(SUMMARY_WINDOW_CAP);
      expect(hours.messages.map((row) => row.id)).toEqual(kept.map((row) => row.id));
      expect(since.messages.map((row) => row.id)).toEqual(kept.map((row) => row.id));
      expect(last.messages.map((row) => row.id)).toEqual(kept.map((row) => row.id));
      expect(hours.startMessageId).toBe(second.id);
      expect(hours.endMessageId).toBe(newest.id);
      expect(since.startMessageId).toBe(second.id);
      expect(since.endMessageId).toBe(newest.id);
      expect(hours.messages[0]?.body).toBe("2");
      expect(hours.messages[hours.messages.length - 1]?.body).toBe(String(count));
      expect(hours.messages.some((row) => row.body === "other")).toBe(false);
      expect(hours.messages.some((row) => row.body === "1")).toBe(false);
      expect(hours.messages.some((row) => row.direction === "in")).toBe(true);
      expect(hours.messages.some((row) => row.direction === "out")).toBe(true);
      expect(hours.messages.every((row) => row.peerId === 7)).toBe(true);
      expect(bodies(loadLastWindow(db, 8, 10))).toEqual(["other"]);
    });
  });
});
