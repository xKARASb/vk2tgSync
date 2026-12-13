import { type Bot } from "grammy";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  OUTBOUND_TEXT_MAX,
  createOutboundSend,
  type OutboundSend,
} from "../bridge/send.js";
import { findMessageByTelegram, insertMessage, listMessages } from "../db/messages.js";
import { openDatabase } from "../db/open.js";
import { setPeerFlags, upsertPeer } from "../db/peers.js";
import { DeadCookiesError, VkApiError, classifyApiError } from "../vk/errors.js";
import type { SendMessageInput } from "../vk/methods.js";
import { createBot } from "./bot.js";
import { registerReplies } from "./reply.js";

const TOKEN = "0:test";
const OWNER_ID = 4242;
const STRANGER_ID = 7;
const BOT_ID = 1;
const BRIDGE_TG_MESSAGE_ID = 77;
const PEER_ID = 42;
const VK_MESSAGE_ID = 500;
const NOW = 1_700_000_000;

type TgUpdate = Parameters<Bot["handleUpdate"]>[0];
type Bridge = ReturnType<typeof openDatabase>;
type ReplyAuthor = "bot" | "owner" | "stranger" | "missing";

interface ApiCall {
  method: string;
  payload: Record<string, unknown>;
}

interface Harness {
  db: Bridge;
  bot: Bot;
  calls: ApiCall[];
  vkCalls: SendMessageInput[];
  /** How many times the reply handler called outbound-send. */
  stats: { sends: number };
}

const open: Bridge[] = [];

afterEach(() => {
  vi.unstubAllGlobals();
  for (const db of open) db.close();
  open.length = 0;
});

function user(id: number, isBot = false) {
  return { id, is_bot: isBot, first_name: isBot ? "bridge" : "Owner" };
}

function author(kind: ReplyAuthor) {
  switch (kind) {
    case "bot":
      return user(BOT_ID, true);
    case "owner":
      return user(OWNER_ID);
    case "stranger":
      return user(STRANGER_ID);
    case "missing":
      return undefined;
  }
}

function textUpdate(
  updateId: number,
  text: string,
  options: {
    replyTo?: number;
    replyAuthor?: ReplyAuthor;
    chatId?: number;
    fromId?: number;
  } = {},
): TgUpdate {
  const chatId = options.chatId ?? OWNER_ID;
  const fromId = options.fromId ?? OWNER_ID;
  const replyAuthor = options.replyAuthor ?? "bot";
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: NOW,
      chat: { id: chatId, type: "private", first_name: "Owner" },
      from: user(fromId),
      text,
      ...(options.replyTo === undefined
        ? {}
        : {
            reply_to_message: {
              message_id: options.replyTo,
              date: NOW,
              chat: { id: chatId, type: "private", first_name: "Owner" },
              text: "bridge",
              reply_to_message: undefined,
              ...(author(replyAuthor) === undefined ? {} : { from: author(replyAuthor) }),
            },
          }),
    },
  };
}

function stickerUpdate(updateId: number, replyTo?: number): TgUpdate {
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: NOW,
      chat: { id: OWNER_ID, type: "private", first_name: "Owner" },
      from: user(OWNER_ID),
      sticker: {
        file_id: "sticker",
        file_unique_id: "sticker-u",
        type: "regular",
        width: 512,
        height: 512,
        is_animated: false,
        is_video: false,
      },
      ...(replyTo === undefined
        ? {}
        : {
            reply_to_message: {
              message_id: replyTo,
              date: NOW,
              chat: { id: OWNER_ID, type: "private", first_name: "Owner" },
              from: user(BOT_ID, true),
              text: "bridge",
              reply_to_message: undefined,
            },
          }),
    },
  };
}

function voiceUpdate(updateId: number): TgUpdate {
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: NOW,
      chat: { id: OWNER_ID, type: "private", first_name: "Owner" },
      from: user(OWNER_ID),
      voice: { file_id: "voice", file_unique_id: "voice-u", duration: 2 },
    },
  };
}

function editedReply(updateId: number): TgUpdate {
  return {
    update_id: updateId,
    edited_message: {
      message_id: BRIDGE_TG_MESSAGE_ID,
      date: NOW,
      edit_date: NOW + 10,
      chat: { id: OWNER_ID, type: "private", first_name: "Owner" },
      from: user(OWNER_ID),
      text: "правка",
      reply_to_message: {
        message_id: BRIDGE_TG_MESSAGE_ID,
        date: NOW,
        chat: { id: OWNER_ID, type: "private", first_name: "Owner" },
        from: user(BOT_ID, true),
        text: "bridge",
        reply_to_message: undefined,
      },
    },
  };
}

function harness(sendImpl?: (input: SendMessageInput) => Promise<number>): Harness {
  vi.stubGlobal("fetch", () => {
    throw new Error("network is disabled in reply tests");
  });
  const db = openDatabase(":memory:");
  open.push(db);
  const bot = createBot({ token: TOKEN, ownerId: OWNER_ID });
  bot.botInfo = {
    id: BOT_ID,
    is_bot: true,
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
  const calls: ApiCall[] = [];
  bot.api.config.use(async (prev, method, payload) => {
    const body = payload as unknown as Record<string, unknown>;
    calls.push({ method, payload: body });
    if (method === "sendMessage") {
      return {
        ok: true as const,
        result: {
          message_id: 900,
          date: NOW,
          chat: { id: OWNER_ID, type: "private" as const, first_name: "Owner" },
          text: body.text,
        },
      } as Awaited<ReturnType<typeof prev>>;
    }
    throw new Error(`unexpected Bot API method ${method}`);
  });

  const vkCalls: SendMessageInput[] = [];
  const stats = { sends: 0 };
  let nextVkId = 8000;
  const impl =
    sendImpl ??
    (async () => {
      nextVkId += 1;
      return nextVkId;
    });
  const outbound: OutboundSend = {
    async send(input) {
      stats.sends += 1;
      const attempt = stats.sends;
      return createOutboundSend({
        db,
        vk: {
          async send(vkInput) {
            vkCalls.push({ ...vkInput });
            return impl(vkInput);
          },
        },
        now: () => NOW,
        randomId: () => 42 + attempt,
      }).send(input);
    },
  };
  registerReplies(bot, db, outbound);
  return { db, bot, calls, vkCalls, stats };
}

function seedBridge(
  db: Bridge,
  options: {
    peerId?: number;
    vkMessageId?: number;
    tgChatId?: number;
    tgMessageId?: number;
    direction?: "in" | "out";
    muted?: boolean;
    excluded?: boolean;
    body?: string;
  } = {},
): void {
  const peerId = options.peerId ?? PEER_ID;
  upsertPeer(db, { peerId, title: "Ann", now: 1 });
  if (options.muted || options.excluded) {
    setPeerFlags(db, peerId, { muted: options.muted, excluded: options.excluded }, 2);
  }
  insertMessage(db, {
    peerId,
    vkMessageId: options.vkMessageId ?? VK_MESSAGE_ID,
    direction: options.direction ?? "in",
    body: options.body ?? "привет",
    createdAt: NOW,
    tgChatId: options.tgChatId ?? OWNER_ID,
    tgMessageId: options.tgMessageId ?? BRIDGE_TG_MESSAGE_ID,
  });
}

function callsOf(calls: ApiCall[], method: string): ApiCall[] {
  return calls.filter((call) => call.method === method);
}

function textOf(call: ApiCall | undefined): string {
  if (!call) throw new Error("missing Bot API call");
  const text = call.payload.text;
  if (typeof text !== "string") throw new Error(`${call.method} was sent without text`);
  return text;
}

function sentTexts(calls: ApiCall[]): string[] {
  return callsOf(calls, "sendMessage").map((call) => textOf(call));
}

function vkError(code: number, message: string): VkApiError {
  const classified = classifyApiError({ error: { error_code: code, error_msg: message } });
  if (!classified) throw new Error("fixture is not a VK API error");
  return new VkApiError(classified);
}

describe("registerReplies", () => {
  it("sends a reply into the linked VK peer and continues the chain from the owner's own message", async () => {
    const { db, bot, calls, vkCalls, stats } = harness();
    seedBridge(db);

    expect(bot.isRunning()).toBe(false);
    await bot.handleUpdate(
      textUpdate(10, "первый", { replyTo: BRIDGE_TG_MESSAGE_ID, replyAuthor: "bot" }),
    );
    await bot.handleUpdate(textUpdate(11, "второй", { replyTo: 10, replyAuthor: "owner" }));
    expect(bot.isRunning()).toBe(false);

    expect(stats.sends).toBe(2);
    expect(vkCalls.map((call) => call.replyTo)).toEqual([VK_MESSAGE_ID, 8001]);
    expect(vkCalls[0]).toMatchObject({ peerId: PEER_ID, message: "первый", replyTo: VK_MESSAGE_ID });
    expect(vkCalls[1]).toMatchObject({ peerId: PEER_ID, message: "второй", replyTo: 8001 });
    expect(vkCalls.every((call) => call.randomId > 0)).toBe(true);

    expect(findMessageByTelegram(db, OWNER_ID, 10)).toMatchObject({
      peerId: PEER_ID,
      vkMessageId: 8001,
      direction: "out",
      body: "первый",
      tgChatId: OWNER_ID,
      tgMessageId: 10,
    });
    expect(findMessageByTelegram(db, OWNER_ID, 11)).toMatchObject({
      peerId: PEER_ID,
      vkMessageId: 8002,
      direction: "out",
      body: "второй",
      tgMessageId: 11,
    });
    // The confirmation the bot just sent is not itself a bridge anchor.
    expect(findMessageByTelegram(db, OWNER_ID, 900)).toBeNull();
    expect(sentTexts(calls)).toEqual(["Отправлено.", "Отправлено."]);
    expect(callsOf(calls, "sendMessage").every((call) => call.payload.parse_mode === undefined)).toBe(true);
    expect(callsOf(calls, "getUpdates")).toHaveLength(0);
  });

  it("says there is no VK link and does not call VK", async () => {
    const { db, bot, calls, vkCalls, stats } = harness();
    seedBridge(db);
    seedBridge(db, { tgChatId: 1, tgMessageId: 55, vkMessageId: 551 });

    await bot.handleUpdate(textUpdate(10, "мимо"));
    await bot.handleUpdate(textUpdate(11, "чужое", { replyTo: 404, replyAuthor: "bot" }));
    await bot.handleUpdate(
      textUpdate(12, "не тот автор", { replyTo: BRIDGE_TG_MESSAGE_ID, replyAuthor: "stranger" }),
    );
    await bot.handleUpdate(
      textUpdate(13, "без автора", { replyTo: BRIDGE_TG_MESSAGE_ID, replyAuthor: "missing" }),
    );
    await bot.handleUpdate(textUpdate(14, "другой чат", { replyTo: 55, replyAuthor: "bot" }));
    await bot.handleUpdate(textUpdate(15, "свой", { replyTo: 1234, replyAuthor: "owner" }));

    expect(stats.sends).toBe(0);
    expect(vkCalls).toEqual([]);
    expect(sentTexts(calls)).toEqual([
      "Нет связи с чатом ВК.",
      "Нет связи с чатом ВК.",
      "Нет связи с чатом ВК.",
      "Нет связи с чатом ВК.",
      "Нет связи с чатом ВК.",
      "Нет связи с чатом ВК.",
    ]);
    expect(listMessages(db, PEER_ID).map((message) => message.direction)).toEqual(["in", "in"]);
  });

  it("refuses an excluded peer and still sends when the peer is only muted", async () => {
    const { db, bot, calls, vkCalls } = harness();
    seedBridge(db, { excluded: true, muted: true });

    await bot.handleUpdate(textUpdate(10, "нет", { replyTo: BRIDGE_TG_MESSAGE_ID }));

    expect(vkCalls).toEqual([]);
    expect(sentTexts(calls)).toEqual(["Этот чат исключён."]);
    expect(listMessages(db, PEER_ID).filter((message) => message.direction === "out")).toEqual([]);

    setPeerFlags(db, PEER_ID, { excluded: false }, 3);
    await bot.handleUpdate(textUpdate(11, "да", { replyTo: BRIDGE_TG_MESSAGE_ID }));

    expect(vkCalls).toEqual([
      expect.objectContaining({ peerId: PEER_ID, message: "да", replyTo: VK_MESSAGE_ID }),
    ]);
    expect(sentTexts(calls)).toEqual(["Этот чат исключён.", "Отправлено."]);
    expect(findMessageByTelegram(db, OWNER_ID, 11)?.direction).toBe("out");
  });

  it("answers a sticker or a voice note with only text and does not call VK", async () => {
    const { db, bot, calls, vkCalls, stats } = harness();
    seedBridge(db);

    await bot.handleUpdate(stickerUpdate(10, BRIDGE_TG_MESSAGE_ID));
    await bot.handleUpdate(voiceUpdate(11));

    expect(stats.sends).toBe(0);
    expect(vkCalls).toEqual([]);
    expect(sentTexts(calls)).toEqual(["Только текст.", "Только текст."]);
    expect(listMessages(db, PEER_ID)).toHaveLength(1);
  });

  it("shows a VK error once, stores nothing, and still accepts the next reply", async () => {
    let failed = false;
    const { db, bot, calls, vkCalls, stats } = harness(async () => {
      if (!failed) {
        failed = true;
        throw vkError(15, "Access denied: <private>");
      }
      return 8100;
    });
    seedBridge(db);

    await bot.handleUpdate(textUpdate(10, "ошибка", { replyTo: BRIDGE_TG_MESSAGE_ID }));
    await bot.handleUpdate(textUpdate(11, "снова", { replyTo: BRIDGE_TG_MESSAGE_ID }));

    expect(stats.sends).toBe(2);
    expect(vkCalls).toHaveLength(2);
    expect(sentTexts(calls)).toEqual([
      "Не отправлено. ВК 15: Access denied: <private>",
      "Отправлено.",
    ]);
    expect(sentTexts(calls)[0]).not.toMatch(/token|cookie/i);
    expect(findMessageByTelegram(db, OWNER_ID, 10)).toBeNull();
    expect(findMessageByTelegram(db, OWNER_ID, 11)).toMatchObject({
      vkMessageId: 8100,
      body: "снова",
    });
  });

  it("reports a dead VK session once without the cookie value", async () => {
    const { db, bot, calls, vkCalls, stats } = harness(async () => {
      throw new DeadCookiesError("wrong-session");
    });
    seedBridge(db);

    await bot.handleUpdate(textUpdate(10, "куки", { replyTo: BRIDGE_TG_MESSAGE_ID }));

    expect(stats.sends).toBe(1);
    expect(vkCalls).toHaveLength(1);
    expect(sentTexts(calls)).toEqual(["Не отправлено. Сессия ВК недействительна."]);
    expect(textOf(callsOf(calls, "sendMessage")[0])).not.toMatch(/remix|cookie|wrong-session/i);
    expect(findMessageByTelegram(db, OWNER_ID, 10)).toBeNull();
  });

  it("does not send text VK refuses for length, and does not confirm an unexpected failure", async () => {
    const { db, bot, calls, vkCalls, stats } = harness(async () => {
      throw new Error("disk full");
    });
    seedBridge(db);

    await bot.handleUpdate(
      textUpdate(10, "а".repeat(OUTBOUND_TEXT_MAX + 1), { replyTo: BRIDGE_TG_MESSAGE_ID }),
    );
    await expect(
      bot.handleUpdate(textUpdate(11, "ещё", { replyTo: BRIDGE_TG_MESSAGE_ID })),
    ).rejects.toThrow(/disk full/);

    expect(stats.sends).toBe(2);
    expect(vkCalls).toHaveLength(1);
    expect(sentTexts(calls)).toEqual(["Текст длиннее 4000 символов."]);
    expect(listMessages(db, PEER_ID).filter((message) => message.direction === "out")).toEqual([]);
  });

  it("ignores an edited message and a stranger outside the owner chat", async () => {
    const { db, bot, calls, vkCalls, stats } = harness();
    seedBridge(db);

    await bot.handleUpdate(editedReply(10));
    await bot.handleUpdate(
      textUpdate(11, "чужой", {
        replyTo: BRIDGE_TG_MESSAGE_ID,
        chatId: STRANGER_ID,
        fromId: STRANGER_ID,
      }),
    );

    expect(stats.sends).toBe(0);
    expect(vkCalls).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("confirms once when VK rejects reply_to and the resend without it succeeds", async () => {
    const { db, bot, calls, vkCalls, stats } = harness(async (input) => {
      if (input.replyTo !== undefined) {
        throw vkError(100, "One of the parameters specified was missing or invalid: cannot reply this message");
      }
      return 77;
    });
    seedBridge(db);

    await bot.handleUpdate(textUpdate(10, "без цитаты", { replyTo: BRIDGE_TG_MESSAGE_ID }));

    expect(stats.sends).toBe(1);
    expect(vkCalls.map((call) => call.replyTo)).toEqual([VK_MESSAGE_ID, undefined]);
    expect(vkCalls.every((call) => call.randomId === vkCalls[0]?.randomId)).toBe(true);
    expect(sentTexts(calls)).toEqual(["Отправлено."]);
    expect(findMessageByTelegram(db, OWNER_ID, 10)).toMatchObject({
      vkMessageId: 77,
      body: "без цитаты",
      direction: "out",
    });
  });
});
