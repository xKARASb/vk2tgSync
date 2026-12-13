import { describe, expect, it } from "vitest";
import {
  MESSAGE_PAGE_SIZE,
  findMessageByTelegram,
  insertMessage,
  listMessages,
  setMessageTelegramIds,
  type NewMessage,
} from "./messages.js";
import { openDatabase } from "./open.js";
import { getPeer, upsertPeer } from "./peers.js";

type Bridge = ReturnType<typeof openDatabase>;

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

function message(overrides: Partial<NewMessage> & Pick<NewMessage, "vkMessageId">): NewMessage {
  return {
    peerId: 7,
    direction: "in",
    body: "text",
    createdAt: 1_700_000_000,
    ...overrides,
  };
}

describe("insertMessage", () => {
  it("stores the row and moves the peer preview", () => {
    withMemory((db) => {
      upsertPeer(db, { peerId: 7, title: "Ann", now: 1 });
      const inserted = insertMessage(
        db,
        message({
          vkMessageId: 11,
          direction: "out",
          senderVkId: 99,
          senderName: "Me",
          body: "hello",
          extra: "<a>photo</a>",
          createdAt: 1_700_000_100,
          tgChatId: 5,
          tgMessageId: 8,
          randomId: 42,
        }),
        50,
      );

      expect(inserted.inserted).toBe(true);
      expect(inserted.message).toMatchObject({
        peerId: 7,
        vkMessageId: 11,
        direction: "out",
        senderVkId: 99,
        senderName: "Me",
        body: "hello",
        extra: "<a>photo</a>",
        createdAt: 1_700_000_100,
        tgChatId: 5,
        tgMessageId: 8,
        randomId: 42,
      });
      expect(getPeer(db, 7)).toMatchObject({
        lastText: "hello",
        lastAt: 1_700_000_100,
        updatedAt: 50,
      });
    });
  });

  it("ignores a repeated vk id and does not rewind or overwrite the first row", () => {
    withMemory((db) => {
      upsertPeer(db, { peerId: 7, now: 1 });
      upsertPeer(db, { peerId: 8, now: 1 });
      const first = insertMessage(db, message({ vkMessageId: 3, body: "kept", createdAt: 100 }), 2);
      const echo = insertMessage(
        db,
        message({
          vkMessageId: 3,
          direction: "in",
          body: "echo",
          createdAt: 500,
          tgChatId: 1,
          tgMessageId: 2,
        }),
        9,
      );
      const otherPeer = insertMessage(
        db,
        message({ peerId: 8, vkMessageId: 3, body: "other", createdAt: 100 }),
        3,
      );

      expect(echo).toEqual({ inserted: false, message: first.message });
      expect(echo.message.direction).toBe("in");
      expect(echo.message.tgMessageId).toBeNull();
      expect(getPeer(db, 7)).toMatchObject({ lastText: "kept", lastAt: 100, updatedAt: 2 });
      expect(otherPeer.inserted).toBe(true);
      expect(otherPeer.message.peerId).toBe(8);
    });
  });

  it("keeps an outbound row when the long-poll echo repeats the vk id", () => {
    withMemory((db) => {
      upsertPeer(db, { peerId: 7, now: 1 });
      const sent = insertMessage(
        db,
        message({ vkMessageId: 4, direction: "out", body: "sent", createdAt: 10 }),
        2,
      );
      const echo = insertMessage(
        db,
        message({ vkMessageId: 4, direction: "in", body: "sent", createdAt: 10 }),
        3,
      );
      expect(echo.inserted).toBe(false);
      expect(echo.message).toEqual(sent.message);
      expect(echo.message.direction).toBe("out");
    });
  });

  it("does not let an older insert replace a newer preview", () => {
    withMemory((db) => {
      upsertPeer(db, { peerId: 7, now: 1 });
      insertMessage(db, message({ vkMessageId: 1, body: "new", createdAt: 200 }), 2);
      insertMessage(db, message({ vkMessageId: 2, body: "old", createdAt: 100 }), 3);
      insertMessage(db, message({ vkMessageId: 3, body: "", createdAt: 300 }), 4);
      expect(getPeer(db, 7)).toMatchObject({ lastText: "", lastAt: 300, updatedAt: 4 });
    });
  });

  it("rejects a missing peer and a bad direction", () => {
    withMemory((db) => {
      expectConstraint(
        () => insertMessage(db, message({ vkMessageId: 1 })),
        "SQLITE_CONSTRAINT_FOREIGNKEY",
      );
      upsertPeer(db, { peerId: 7, now: 1 });
      expect(() =>
        insertMessage(db, message({ vkMessageId: 2, direction: "side" as "in" })),
      ).toThrow(TypeError);
      expect(listMessages(db, 7)).toEqual([]);
    });
  });
});

describe("findMessageByTelegram", () => {
  it("finds the row by the telegram pair and misses rows without one", () => {
    withMemory((db) => {
      upsertPeer(db, { peerId: 7, now: 1 });
      const linked = insertMessage(
        db,
        message({ vkMessageId: 1, tgChatId: 5, tgMessageId: 9 }),
        2,
      );
      insertMessage(db, message({ vkMessageId: 2, tgChatId: 5 }), 2);
      insertMessage(db, message({ vkMessageId: 3 }), 2);

      expect(findMessageByTelegram(db, 5, 9)).toEqual(linked.message);
      expect(findMessageByTelegram(db, 5, 10)).toBeNull();
      expect(findMessageByTelegram(db, 6, 9)).toBeNull();
    });
  });
});

describe("listMessages", () => {
  it("returns the newest page oldest-first, then the page before a row id", () => {
    withMemory((db) => {
      upsertPeer(db, { peerId: 7, now: 1 });
      for (let n = 1; n <= 5; n += 1) {
        insertMessage(db, message({ vkMessageId: n, body: String(n), createdAt: n * 10 }), n);
      }

      const latest = listMessages(db, 7, { limit: 2 });
      expect(latest.map((item) => item.body)).toEqual(["4", "5"]);

      const middle = listMessages(db, 7, { before: latest[0]?.id, limit: 2 });
      expect(middle.map((item) => item.body)).toEqual(["2", "3"]);

      const rest = listMessages(db, 7, { before: middle[0]?.id, limit: 2 });
      expect(rest.map((item) => item.body)).toEqual(["1"]);
      expect(listMessages(db, 7, { before: rest[0]?.id, limit: 2 })).toEqual([]);
    });
  });

  it("defaults to 40 rows and orders equal timestamps by id", () => {
    withMemory((db) => {
      expect(MESSAGE_PAGE_SIZE).toBe(40);
      upsertPeer(db, { peerId: 7, now: 1 });
      for (let n = 1; n <= 41; n += 1) {
        insertMessage(db, message({ vkMessageId: n, body: String(n), createdAt: n }), n);
      }

      const page = listMessages(db, 7);
      expect(page).toHaveLength(40);
      expect(page[0]?.body).toBe("2");
      expect(page[39]?.body).toBe("41");
      expect(page.map((item) => item.createdAt)).toEqual(
        Array.from({ length: 40 }, (_, index) => index + 2),
      );

      const first = insertMessage(db, message({ vkMessageId: 100, body: "first", createdAt: 1_000 }));
      const second = insertMessage(
        db,
        message({ vkMessageId: 101, body: "second", createdAt: 1_000 }),
      );
      const tied = listMessages(db, 7, { limit: 2 });
      expect(tied.map((item) => item.body)).toEqual(["first", "second"]);
      expect(listMessages(db, 7, { before: second.message.id, limit: 1 })[0]?.body).toBe("first");
      expect(listMessages(db, 7, { before: first.message.id, limit: 1 })[0]?.body).toBe("41");
    });
  });

  it("returns an empty page for an unknown cursor or another peer", () => {
    withMemory((db) => {
      upsertPeer(db, { peerId: 7, now: 1 });
      upsertPeer(db, { peerId: 8, now: 1 });
      const row = insertMessage(db, message({ vkMessageId: 1, body: "only" }));
      insertMessage(db, message({ peerId: 8, vkMessageId: 2, body: "elsewhere" }));

      expect(listMessages(db, 7, { before: 999 })).toEqual([]);
      expect(listMessages(db, 8, { before: row.message.id })).toEqual([]);
      expect(listMessages(db, 8).map((item) => item.body)).toEqual(["elsewhere"]);
      expect(() => listMessages(db, 7, { limit: -1 })).toThrow(TypeError);
    });
  });
});

describe("setMessageTelegramIds", () => {
  it("writes the pair used to find the peer again", () => {
    withMemory((db) => {
      upsertPeer(db, { peerId: 7, now: 1 });
      const row = insertMessage(db, message({ vkMessageId: 15, body: "push" }));
      const linked = setMessageTelegramIds(db, row.message.id, 50, 60);
      expect(linked?.tgChatId).toBe(50);
      expect(linked?.tgMessageId).toBe(60);
      expect(findMessageByTelegram(db, 50, 60)?.vkMessageId).toBe(15);
      expect(setMessageTelegramIds(db, 999, 1, 2)).toBeNull();
    });
  });

  it("rejects a telegram pair that already belongs to another row", () => {
    withMemory((db) => {
      upsertPeer(db, { peerId: 7, now: 1 });
      const first = insertMessage(db, message({ vkMessageId: 1 }));
      const second = insertMessage(db, message({ vkMessageId: 2 }));
      setMessageTelegramIds(db, first.message.id, 5, 9);
      expectConstraint(
        () => setMessageTelegramIds(db, second.message.id, 5, 9),
        "SQLITE_CONSTRAINT_UNIQUE",
      );
      expect(findMessageByTelegram(db, 5, 9)?.id).toBe(first.message.id);
      expect(setMessageTelegramIds(db, second.message.id, 5, 10)?.tgMessageId).toBe(10);
    });
  });
});
