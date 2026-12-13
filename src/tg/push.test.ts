import { type Bot } from "grammy";
import { afterEach, describe, expect, it, vi } from "vitest";
import { findMessageByTelegram, insertMessage, listMessages } from "../db/messages.js";
import { openDatabase } from "../db/open.js";
import { getPeer, setPeerFlags, upsertPeer } from "../db/peers.js";
import { createBot } from "./bot.js";
import { formatMessage } from "./format.js";
import { createPush, registerPushCallbacks, type PushApi, type SentPush } from "./push.js";

const TOKEN = "0:test";
const OWNER_ID = 4242;
const STRANGER_ID = 7;
const BASE_URL = "https://bridge.example";
const COOKIE = "remixsid=super-secret-cookie; p=another-secret";
const BOT_TOKEN = "123456:super-secret-token";

const BOT_INFO = {
  id: 1,
  is_bot: true as const,
  first_name: "bridge",
  can_join_groups: false,
  can_read_all_group_messages: false,
  supports_guest_queries: false,
  supports_inline_queries: false,
  needs_inline_query_location: false,
  can_connect_to_business: false,
  has_main_web_app: false,
  has_topics_enabled: false,
  allows_users_to_create_topics: false,
  has_topic_sidebar: false,
  can_manage_bots: false,
  supports_join_request_queries: false,
};

type Bridge = ReturnType<typeof openDatabase>;
type TgUpdate = Parameters<Bot["handleUpdate"]>[0];

interface ApiCall {
  method: string;
  payload: Record<string, unknown>;
}

function withMemory(run: (db: Bridge) => Promise<void> | void): Promise<void> {
  const db = openDatabase(":memory:");
  const done = (async () => {
    await run(db);
  })();
  return done.finally(() => {
    try {
      db.close();
    } catch {
      // The failure test closes the handle before this cleanup.
    }
  });
}

function user(id: number) {
  return { id, is_bot: false, first_name: "User" };
}

function callbackUpdate(
  updateId: number,
  chatId: number,
  fromId: number,
  data: string,
  chatType: "private" | "group" = "private",
): TgUpdate {
  const chat =
    chatType === "private"
      ? { id: chatId, type: "private" as const, first_name: "User" }
      : { id: chatId, type: "group" as const, title: "Group" };
  return {
    update_id: updateId,
    callback_query: {
      id: `cb-${updateId}`,
      from: user(fromId),
      chat_instance: "instance",
      data,
      message: {
        message_id: 1,
        date: 1_700_000_000,
        chat,
        text: "post",
      },
    },
  };
}

function stubBot(failSend = false): { bot: Bot; calls: ApiCall[] } {
  const bot = createBot({ token: TOKEN, ownerId: OWNER_ID });
  bot.botInfo = BOT_INFO;
  const calls: ApiCall[] = [];
  bot.api.config.use((_prev, method, payload) => {
    const body = payload as Record<string, unknown>;
    calls.push({ method, payload: body });
    if (method === "sendMessage") {
      if (failSend) throw new Error("telegram down");
      const chatId = typeof body.chat_id === "number" ? body.chat_id : OWNER_ID;
      const sent: SentPush = {
        message_id: 501,
        chat: { id: chatId },
      };
      return Promise.resolve({
        ok: true,
        result: {
          ...sent,
          date: 1_700_000_000,
          chat: { id: chatId, type: "private", first_name: "Owner" },
          text: typeof body.text === "string" ? body.text : "",
        },
      } as never);
    }
    if (method === "answerCallbackQuery") {
      return Promise.resolve({ ok: true, result: true } as never);
    }
    throw new Error(`unexpected Bot API method ${method}`);
  });
  return { bot, calls };
}

function keyboardOf(call: ApiCall | undefined): unknown[][] {
  const markup = call?.payload.reply_markup as { inline_keyboard?: unknown[][] } | undefined;
  return markup?.inline_keyboard ?? [];
}

function pushApi(bot: Bot): PushApi {
  return bot.api;
}

describe("createPush", () => {
  const envKeys = ["TG_BOT_TOKEN", "TG_OWNER_ID", "VK_COOKIES", "PUBLIC_BASE_URL"] as const;
  const previous = new Map<string, string | undefined>();

  afterEach(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    previous.clear();
  });

  function plantSecrets() {
    for (const key of envKeys) previous.set(key, process.env[key]);
    process.env.TG_BOT_TOKEN = BOT_TOKEN;
    process.env.TG_OWNER_ID = String(OWNER_ID);
    process.env.VK_COOKIES = COOKIE;
    process.env.PUBLIC_BASE_URL = "https://secret.example";
  }

  it("sends the formatted HTML post with Mute, Exclude, and Open", async () => {
    plantSecrets();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network"));
    try {
      await withMemory(async (db) => {
        upsertPeer(db, { peerId: 10, title: "A < B", now: 1 });
        const inserted = insertMessage(db, {
          peerId: 10,
          vkMessageId: 3,
          direction: "in",
          senderName: "C & D",
          body: "x > y",
          createdAt: 1_700_000_100,
        });
        const { bot, calls } = stubBot();
        const fragment = 'фото: <a href="https://cdn.example/a.jpg?x=1&amp;y=2">a</a>';
        const input = {
          peerId: 10,
          title: "A < B",
          senderName: "C & D",
          text: "",
          attachments: [fragment],
        };
        const stored = await createPush({
          ownerId: OWNER_ID,
          publicBaseUrl: `${BASE_URL}/`,
          db,
          api: pushApi(bot),
        }).send({ ...input, messageRowId: inserted.message.id });

        expect(bot.isRunning()).toBe(false);
        expect(calls.map((call) => call.method)).toEqual(["sendMessage"]);
        const formatted = formatMessage(input);
        expect(calls[0]?.payload).toMatchObject({
          chat_id: OWNER_ID,
          text: formatted.text,
          parse_mode: "HTML",
        });
        expect(formatted.text).toContain(fragment);
        expect(formatted.text).not.toContain("&amp;amp;");
        expect(keyboardOf(calls[0])).toEqual([
          [
            { text: "Mute", callback_data: "m:10" },
            { text: "Exclude", callback_data: "x:10" },
            { text: "Open", web_app: { url: `${BASE_URL}/?peer=10` } },
          ],
          [{ text: "Сводка", callback_data: `s:10:${inserted.message.id}` }],
        ]);
        for (const row of keyboardOf(calls[0])) {
          for (const button of row) {
            const data = (button as { callback_data?: string }).callback_data;
            if (data) expect(Buffer.byteLength(data)).toBeLessThanOrEqual(64);
          }
        }
        expect(Buffer.byteLength(`s:2000000125:${Number.MAX_SAFE_INTEGER}`)).toBeLessThanOrEqual(64);
        expect(stored).toMatchObject({ tgChatId: OWNER_ID, tgMessageId: 501 });
        expect(findMessageByTelegram(db, OWNER_ID, 501)?.id).toBe(inserted.message.id);
        const posted = JSON.stringify(calls[0]?.payload);
        expect(posted).not.toContain(COOKIE);
        expect(posted).not.toContain(BOT_TOKEN);
        expect(posted).not.toContain("secret.example");
        expect(fetchSpy).not.toHaveBeenCalled();
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("shows Unmute when the peer is muted and keeps a negative peer id in the URL", async () => {
    await withMemory(async (db) => {
      upsertPeer(db, { peerId: -15, title: "Club", now: 1 });
      setPeerFlags(db, -15, { muted: true }, 2);
      const inserted = insertMessage(db, {
        peerId: -15,
        vkMessageId: 8,
        direction: "in",
        body: "hi",
        createdAt: 20,
      });
      const { bot, calls } = stubBot();
      await createPush({
        ownerId: OWNER_ID,
        publicBaseUrl: BASE_URL,
        db,
        api: pushApi(bot),
      }).send({
        messageRowId: inserted.message.id,
        peerId: -15,
        title: "Club",
        senderName: "Ann",
        text: "hi",
      });

      expect(keyboardOf(calls[0])).toEqual([
        [
          { text: "Unmute", callback_data: "u:-15" },
          { text: "Exclude", callback_data: "x:-15" },
          { text: "Open", web_app: { url: `${BASE_URL}/?peer=-15` } },
        ],
        [{ text: "Сводка", callback_data: `s:-15:${inserted.message.id}` }],
      ]);
      expect(Buffer.byteLength("m:2000000001")).toBeLessThanOrEqual(64);
      expect(Buffer.byteLength(`s:2000000125:${Number.MAX_SAFE_INTEGER}`)).toBeLessThanOrEqual(64);
    });
  });

  it("leaves the row unchanged when send fails and throws when the row is missing", async () => {
    await withMemory(async (db) => {
      upsertPeer(db, { peerId: 10, title: "Ann", now: 1 });
      setPeerFlags(db, 10, { muted: true }, 2);
      const inserted = insertMessage(db, {
        peerId: 10,
        vkMessageId: 1,
        direction: "in",
        body: "hi",
        createdAt: 30,
      });
      const failing = stubBot(true);
      await expect(
        createPush({
          ownerId: OWNER_ID,
          publicBaseUrl: BASE_URL,
          db,
          api: pushApi(failing.bot),
        }).send({
          messageRowId: inserted.message.id,
          peerId: 10,
          title: "Ann",
          senderName: "Ann",
          text: "hi",
        }),
      ).rejects.toThrow("telegram down");
      expect(listMessages(db, 10)[0]).toMatchObject({ tgChatId: null, tgMessageId: null });

      const { bot, calls } = stubBot();
      await expect(
        createPush({
          ownerId: OWNER_ID,
          publicBaseUrl: BASE_URL,
          db,
          api: pushApi(bot),
        }).send({
          messageRowId: 999,
          peerId: 10,
          title: "Ann",
          senderName: "Ann",
          text: "hi",
        }),
      ).rejects.toThrow("message 999 is missing");
      expect(calls).toHaveLength(1);
      expect(keyboardOf(calls[0])[0]?.[0]).toEqual({ text: "Unmute", callback_data: "u:10" });
      expect(listMessages(db, 10)).toHaveLength(1);
    });
  });
});

describe("registerPushCallbacks", () => {
  it("mutes, unmutes, and excludes, and answers again when the flag is already set", async () => {
    await withMemory(async (db) => {
      upsertPeer(db, { peerId: 10, title: "Ann", now: 1 });
      upsertPeer(db, { peerId: -4, title: "Group", now: 1 });
      upsertPeer(db, { peerId: 2_000_000_001, title: "Chat", now: 1 });
      const { bot, calls } = stubBot();
      registerPushCallbacks(bot, db);
      const later: string[] = [];
      bot.on("callback_query:data", (ctx) => {
        later.push(ctx.callbackQuery.data ?? "");
      });

      await bot.handleUpdate(callbackUpdate(1, OWNER_ID, OWNER_ID, "m:10"));
      expect(getPeer(db, 10)).toMatchObject({ muted: true, excluded: false });
      await bot.handleUpdate(callbackUpdate(2, OWNER_ID, OWNER_ID, "m:10"));
      expect(getPeer(db, 10)).toMatchObject({ muted: true, excluded: false });

      await bot.handleUpdate(callbackUpdate(3, OWNER_ID, OWNER_ID, "u:10"));
      expect(getPeer(db, 10)).toMatchObject({ muted: false, excluded: false });
      await bot.handleUpdate(callbackUpdate(4, OWNER_ID, OWNER_ID, "u:10"));
      expect(getPeer(db, 10)).toMatchObject({ muted: false });

      await bot.handleUpdate(callbackUpdate(5, OWNER_ID, OWNER_ID, "x:-4"));
      expect(getPeer(db, -4)).toMatchObject({ excluded: true, muted: false });
      await bot.handleUpdate(callbackUpdate(6, OWNER_ID, OWNER_ID, "x:-4"));
      expect(getPeer(db, -4)).toMatchObject({ excluded: true, muted: false });

      await bot.handleUpdate(callbackUpdate(7, OWNER_ID, OWNER_ID, "m:2000000001"));
      expect(getPeer(db, 2_000_000_001)).toMatchObject({ muted: true, excluded: false });

      expect(calls.map((call) => call.payload.text)).toEqual([
        "Чат заглушен",
        "Чат заглушен",
        "Звук включён",
        "Звук включён",
        "Чат исключён",
        "Чат исключён",
        "Чат заглушен",
      ]);
      expect(calls.every((call) => call.method === "answerCallbackQuery")).toBe(true);
      expect(calls[0]?.payload.callback_query_id).toBe("cb-1");
      expect(later).toEqual([]);
      expect(bot.isRunning()).toBe(false);
    });
  });

  it("answers for a missing peer and a non-canonical id without writing", async () => {
    await withMemory(async (db) => {
      const { bot, calls } = stubBot();
      registerPushCallbacks(bot, db);

      await bot.handleUpdate(callbackUpdate(1, OWNER_ID, OWNER_ID, "m:404"));
      await bot.handleUpdate(callbackUpdate(2, OWNER_ID, OWNER_ID, "u:01"));
      await bot.handleUpdate(callbackUpdate(3, OWNER_ID, OWNER_ID, `x:${"9".repeat(20)}`));

      expect(getPeer(db, 404)).toBeNull();
      expect(getPeer(db, 1)).toBeNull();
      expect(calls.map((call) => call.payload.text)).toEqual([
        "Чат не найден",
        "Некорректная кнопка",
        "Некорректная кнопка",
      ]);
    });
  });

  it("answers when the database fails and still reports the error", async () => {
    await withMemory(async (db) => {
      upsertPeer(db, { peerId: 10, title: "Ann", now: 1 });
      const { bot, calls } = stubBot();
      registerPushCallbacks(bot, db);
      db.close();

      await expect(bot.handleUpdate(callbackUpdate(1, OWNER_ID, OWNER_ID, "m:10"))).rejects.toThrow(
        /not open/,
      );
      expect(calls).toEqual([
        {
          method: "answerCallbackQuery",
          payload: { callback_query_id: "cb-1", text: "Не удалось обновить чат" },
        },
      ]);
    });
  });

  it("drops strangers and groups and leaves other callback data alone", async () => {
    await withMemory(async (db) => {
      upsertPeer(db, { peerId: 10, title: "Ann", now: 1 });
      const { bot, calls } = stubBot();
      const seen: string[] = [];
      registerPushCallbacks(bot, db);
      bot.on("callback_query:data", (ctx) => {
        seen.push(ctx.callbackQuery.data ?? "");
      });

      await bot.handleUpdate(callbackUpdate(1, STRANGER_ID, STRANGER_ID, "m:10"));
      await bot.handleUpdate(callbackUpdate(2, -100, OWNER_ID, "x:10", "group"));
      await bot.handleUpdate(callbackUpdate(3, OWNER_ID, OWNER_ID, "i:10"));
      await bot.handleUpdate(callbackUpdate(4, OWNER_ID, OWNER_ID, "s:10:1"));
      await bot.handleUpdate(callbackUpdate(5, OWNER_ID, OWNER_ID, "s:2000000125:9007199254740991"));

      expect(getPeer(db, 10)).toMatchObject({ muted: false, excluded: false });
      expect(calls).toEqual([]);
      expect(seen).toEqual(["i:10", "s:10:1", "s:2000000125:9007199254740991"]);
      expect(bot.isRunning()).toBe(false);
    });
  });
});
