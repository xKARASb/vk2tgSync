import { type Bot, type Context } from "grammy";
import { describe, expect, it, vi } from "vitest";
import { createBot, ownerGate } from "./bot.js";

const TOKEN = "0:test";
const OWNER_ID = 4242;
const STRANGER_ID = 7;

type TgUpdate = Parameters<Bot["handleUpdate"]>[0];

function user(id: number) {
  return { id, is_bot: false, first_name: "User" };
}

function privateMessage(updateId: number, chatId: number, fromId: number): TgUpdate {
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: 1_700_000_000,
      chat: { id: chatId, type: "private", first_name: "User" },
      from: user(fromId),
      text: "hello",
    },
  };
}

function groupMessage(updateId: number, fromId: number): TgUpdate {
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: 1_700_000_000,
      chat: { id: -100, type: "group", title: "Group" },
      from: user(fromId),
      text: "hello",
    },
  };
}

function supergroupMessage(updateId: number, fromId: number): TgUpdate {
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: 1_700_000_000,
      chat: { id: -100123, type: "supergroup", title: "Super" },
      from: user(fromId),
      text: "hello",
    },
  };
}

function channelPost(updateId: number): TgUpdate {
  return {
    update_id: updateId,
    channel_post: {
      message_id: updateId,
      date: 1_700_000_000,
      chat: { id: -100999, type: "channel", title: "Channel" },
      text: "post",
    },
  };
}

function editedPrivateMessage(updateId: number, chatId: number, fromId: number): TgUpdate {
  return {
    update_id: updateId,
    edited_message: {
      message_id: updateId,
      date: 1_700_000_000,
      edit_date: 1_700_000_100,
      chat: { id: chatId, type: "private", first_name: "User" },
      from: user(fromId),
      text: "edited",
    },
  };
}

function callbackQuery(updateId: number, chatId: number, fromId: number, chatType: "private" | "group"): TgUpdate {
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
      data: "m:1",
      message: {
        message_id: 1,
        date: 1_700_000_000,
        chat,
        text: "post",
      },
    },
  };
}

function inlineQuery(updateId: number, fromId: number): TgUpdate {
  return {
    update_id: updateId,
    inline_query: {
      id: `iq-${updateId}`,
      from: user(fromId),
      query: "find",
      offset: "",
    },
  };
}

function fakeContext(fields: {
  chat?: { id: number; type: string };
  from?: { id: number };
}) {
  const reply = vi.fn();
  const answerCallbackQuery = vi.fn();
  const sendMessage = vi.fn();
  const ctx = {
    chat: fields.chat,
    from: fields.from,
    reply,
    answerCallbackQuery,
    api: { sendMessage },
  } as unknown as Context;
  return { ctx, reply, answerCallbackQuery, sendMessage };
}

describe("ownerGate", () => {
  const gate = ownerGate(OWNER_ID);

  it("passes the owner's private chat and does not reply", async () => {
    const { ctx, reply, answerCallbackQuery, sendMessage } = fakeContext({
      chat: { id: OWNER_ID, type: "private" },
      from: { id: OWNER_ID },
    });
    const next = vi.fn(async () => undefined);

    await gate(ctx, next);

    expect(next).toHaveBeenCalledOnce();
    expect(reply).not.toHaveBeenCalled();
    expect(answerCallbackQuery).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("drops another person's private chat without a reply", async () => {
    const { ctx, reply, answerCallbackQuery, sendMessage } = fakeContext({
      chat: { id: STRANGER_ID, type: "private" },
      from: { id: STRANGER_ID },
    });
    const next = vi.fn();

    await gate(ctx, next);

    expect(next).not.toHaveBeenCalled();
    expect(reply).not.toHaveBeenCalled();
    expect(answerCallbackQuery).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("drops the owner writing in a group", async () => {
    const { ctx, reply } = fakeContext({
      chat: { id: -100, type: "group" },
      from: { id: OWNER_ID },
    });
    const next = vi.fn();

    await gate(ctx, next);

    expect(next).not.toHaveBeenCalled();
    expect(reply).not.toHaveBeenCalled();
  });

  it("drops the owner writing in a supergroup or channel", async () => {
    const supergroup = fakeContext({
      chat: { id: -100123, type: "supergroup" },
      from: { id: OWNER_ID },
    });
    const channel = fakeContext({
      chat: { id: -100999, type: "channel" },
    });
    const next = vi.fn();

    await gate(supergroup.ctx, next);
    await gate(channel.ctx, next);

    expect(next).not.toHaveBeenCalled();
    expect(supergroup.reply).not.toHaveBeenCalled();
    expect(channel.reply).not.toHaveBeenCalled();
  });

  it("drops an update that has no chat", async () => {
    const { ctx, reply } = fakeContext({ from: { id: OWNER_ID } });
    const next = vi.fn();

    await gate(ctx, next);

    expect(next).not.toHaveBeenCalled();
    expect(reply).not.toHaveBeenCalled();
  });

  it("drops a private chat when only the chat id or only the sender matches", async () => {
    const chatOnly = fakeContext({
      chat: { id: OWNER_ID, type: "private" },
      from: { id: STRANGER_ID },
    });
    const senderOnly = fakeContext({
      chat: { id: STRANGER_ID, type: "private" },
      from: { id: OWNER_ID },
    });
    const next = vi.fn();

    await gate(chatOnly.ctx, next);
    await gate(senderOnly.ctx, next);

    expect(next).not.toHaveBeenCalled();
    expect(chatOnly.answerCallbackQuery).not.toHaveBeenCalled();
    expect(senderOnly.reply).not.toHaveBeenCalled();
  });

  it("waits for downstream middleware and lets its error through", async () => {
    const { ctx } = fakeContext({
      chat: { id: OWNER_ID, type: "private" },
      from: { id: OWNER_ID },
    });
    const order: string[] = [];

    await expect(
      gate(ctx, async () => {
        order.push("before");
        await Promise.resolve();
        order.push("after");
        throw new Error("downstream");
      }),
    ).rejects.toThrow("downstream");

    expect(order).toEqual(["before", "after"]);
  });
});

describe("createBot", () => {
  it("does not start polling and runs later handlers only for the owner", async () => {
    const bot = createBot({ token: TOKEN, ownerId: OWNER_ID });
    // handleUpdate refuses to run until the bot identity is known. Set it
    // here so the test never calls getMe.
    bot.botInfo = {
      id: 1,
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
    const seen: string[] = [];
    const apiCalls: string[] = [];
    bot.api.config.use(() => {
      apiCalls.push("api");
      throw new Error("Bot API must not be called");
    });
    bot.use(async (ctx) => {
      if (ctx.callbackQuery) {
        seen.push(`callback:${ctx.callbackQuery.data ?? ""}`);
        return;
      }
      seen.push(ctx.msg?.text ?? "update");
    });

    expect(bot.isRunning()).toBe(false);

    await bot.handleUpdate(privateMessage(1, OWNER_ID, OWNER_ID));
    await bot.handleUpdate(privateMessage(2, STRANGER_ID, STRANGER_ID));
    await bot.handleUpdate(groupMessage(3, OWNER_ID));
    await bot.handleUpdate(supergroupMessage(4, OWNER_ID));
    await bot.handleUpdate(channelPost(5));
    await bot.handleUpdate(editedPrivateMessage(6, OWNER_ID, OWNER_ID));
    await bot.handleUpdate(callbackQuery(7, OWNER_ID, OWNER_ID, "private"));
    await bot.handleUpdate(callbackQuery(8, -100, OWNER_ID, "group"));
    await bot.handleUpdate(callbackQuery(9, STRANGER_ID, STRANGER_ID, "private"));
    await bot.handleUpdate(inlineQuery(10, OWNER_ID));

    expect(bot.isRunning()).toBe(false);
    expect(seen).toEqual(["hello", "edited", "callback:m:1"]);
    expect(apiCalls).toEqual([]);
  });
});
