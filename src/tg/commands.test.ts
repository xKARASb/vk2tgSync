import { type Bot } from "grammy";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase } from "../db/open.js";
import { insertMessage } from "../db/messages.js";
import { getPeer, setPeerFlags, upsertPeer } from "../db/peers.js";
import { createBot } from "./bot.js";
import { registerCommands } from "./commands.js";

const TOKEN = "0:test";
const OWNER_ID = 4242;
const STRANGER_ID = 7;
const BRIDGE_TG_MESSAGE_ID = 77;
const PEER_ID = 42;

type TgUpdate = Parameters<Bot["handleUpdate"]>[0];
type Bridge = ReturnType<typeof openDatabase>;

interface ApiCall {
  method: string;
  payload: Record<string, unknown>;
}

interface Harness {
  db: Bridge;
  bot: Bot;
  calls: ApiCall[];
}

const open: Bridge[] = [];

afterEach(() => {
  for (const db of open) db.close();
  open.length = 0;
});

function user(id: number) {
  return { id, is_bot: false, first_name: "Owner" };
}

function commandUpdate(
  updateId: number,
  text: string,
  options: { replyTo?: number; chatId?: number; fromId?: number } = {},
): TgUpdate {
  const chatId = options.chatId ?? OWNER_ID;
  const fromId = options.fromId ?? chatId;
  const token = text.split(/\s/)[0] ?? text;
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: 1_700_000_000,
      chat: { id: chatId, type: "private", first_name: "Owner" },
      from: user(fromId),
      text,
      entities: [{ type: "bot_command", offset: 0, length: token.length }],
      ...(options.replyTo === undefined
        ? {}
        : {
            reply_to_message: {
              message_id: options.replyTo,
              date: 1_700_000_000,
              chat: { id: chatId, type: "private", first_name: "Owner" },
              text: "bridge",
              reply_to_message: undefined,
            },
          }),
    },
  };
}

function callbackUpdate(
  updateId: number,
  data: string,
  options: { chatId?: number; fromId?: number } = {},
): TgUpdate {
  const chatId = options.chatId ?? OWNER_ID;
  const fromId = options.fromId ?? chatId;
  return {
    update_id: updateId,
    callback_query: {
      id: `cb-${updateId}`,
      from: user(fromId),
      chat_instance: "instance",
      data,
      message: {
        message_id: 50,
        date: 1_700_000_000,
        chat: { id: chatId, type: "private", first_name: "Owner" },
        text: "list",
      },
    },
  };
}

type EditBehavior = "ok" | "not-modified" | "throw";

function harness(edit: EditBehavior = "ok"): Harness {
  const db = openDatabase(":memory:");
  open.push(db);
  const bot = createBot({ token: TOKEN, ownerId: OWNER_ID });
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
  const calls: ApiCall[] = [];
  bot.api.config.use(async (prev, method, payload) => {
    const body = payload as unknown as Record<string, unknown>;
    calls.push({ method, payload: body });
    if (method === "editMessageText" && edit === "throw") {
      throw new Error("network down");
    }
    if (method === "editMessageText" && edit === "not-modified") {
      return {
        ok: false as const,
        error_code: 400,
        description: "Bad Request: message is not modified",
      } as Awaited<ReturnType<typeof prev>>;
    }
    if (method === "sendMessage" || method === "editMessageText") {
      return {
        ok: true as const,
        result: {
          message_id: 900,
          date: 1_700_000_000,
          chat: { id: OWNER_ID, type: "private" as const, first_name: "Owner" },
          text: body.text,
        },
      } as Awaited<ReturnType<typeof prev>>;
    }
    if (method === "answerCallbackQuery") {
      return { ok: true as const, result: true } as Awaited<ReturnType<typeof prev>>;
    }
    throw new Error(`unexpected Bot API method ${method}`);
  });
  registerCommands(bot, db);
  return { db, bot, calls };
}

function seedBridge(
  db: Bridge,
  options: {
    peerId?: number;
    title?: string;
    muted?: boolean;
    excluded?: boolean;
    tgChatId?: number;
    tgMessageId?: number;
    direction?: "in" | "out";
  } = {},
): void {
  const peerId = options.peerId ?? PEER_ID;
  const tgMessageId = options.tgMessageId ?? BRIDGE_TG_MESSAGE_ID;
  upsertPeer(db, { peerId, title: options.title ?? "Ann", now: 1 });
  if (options.muted || options.excluded) {
    setPeerFlags(db, peerId, { muted: options.muted, excluded: options.excluded }, 2);
  }
  insertMessage(db, {
    peerId,
    vkMessageId: tgMessageId,
    direction: options.direction ?? "in",
    body: "привет",
    createdAt: 1_700_000_000,
    tgChatId: options.tgChatId ?? OWNER_ID,
    tgMessageId,
  });
}

function callsOf(calls: ApiCall[], method: string): ApiCall[] {
  return calls.filter((call) => call.method === method);
}

function textOf(call: ApiCall): string {
  const text = call.payload.text;
  if (typeof text !== "string") throw new Error(`${call.method} was sent without text`);
  return text;
}

interface Button {
  text: string;
  callback_data?: string;
}

function buttonsOf(call: ApiCall): Button[] {
  const markup = call.payload.reply_markup as { inline_keyboard?: Button[][] } | undefined;
  return (markup?.inline_keyboard ?? []).flat();
}

describe("registerCommands", () => {
  it("does not start polling and /start is a short Russian guide", async () => {
    const { bot, calls } = harness();

    expect(bot.isRunning()).toBe(false);
    await bot.handleUpdate(commandUpdate(1, "/start"));
    expect(bot.isRunning()).toBe(false);

    const sent = callsOf(calls, "sendMessage");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.payload.chat_id).toBe(OWNER_ID);
    expect(sent[0]?.payload.parse_mode).toBeUndefined();
    const text = textOf(sent[0]!);
    expect(text).toMatch(/ВК/);
    expect(text).toMatch(/глуш/i);
    expect(text).toMatch(/прячет/);
    expect(text).toMatch(/приложен/);
    expect(text).toMatch(/меню/i);
    expect(text).toMatch(/\/list/);
    expect(callsOf(calls, "getUpdates")).toHaveLength(0);
  });

  it.each([
    {
      command: "mute",
      initial: { muted: false, excluded: true },
      expected: { muted: true, excluded: true },
      word: /заглуш/,
    },
    {
      command: "unmute",
      initial: { muted: true, excluded: true },
      expected: { muted: false, excluded: true },
      word: /пуш/,
    },
    {
      command: "exclude",
      initial: { muted: true, excluded: false },
      expected: { muted: true, excluded: true },
      word: /исключ/,
    },
    {
      command: "include",
      initial: { muted: true, excluded: true },
      expected: { muted: true, excluded: false },
      word: /спис/,
    },
  ] as const)(
    "/$command changes only its flag on the bridge message that was replied to",
    async ({ command, initial, expected, word }) => {
      const { db, bot, calls } = harness();
      const title = "Ann <admin> & Co";
      seedBridge(db, { title, ...initial, direction: command === "unmute" ? "out" : "in" });
      upsertPeer(db, { peerId: 99, title: "Other", now: 1 });

      await bot.handleUpdate(
        commandUpdate(10, `/${command} 999`, { replyTo: BRIDGE_TG_MESSAGE_ID }),
      );

      const sent = callsOf(calls, "sendMessage");
      expect(sent).toHaveLength(1);
      const text = textOf(sent[0]!);
      expect(text).not.toBe("Ответьте на сообщение моста или откройте /list");
      expect(text).toContain(title);
      expect(text).toMatch(word);
      expect(sent[0]?.payload.parse_mode).toBeUndefined();
      expect(getPeer(db, PEER_ID)).toMatchObject(expected);
      expect(getPeer(db, 99)).toMatchObject({ muted: false, excluded: false });
      expect(getPeer(db, 999)).toBeNull();
    },
  );

  it("sends one hint and leaves flags alone when the command is not a reply", async () => {
    const { db, bot, calls } = harness();
    seedBridge(db, { muted: false, excluded: false });

    for (const [index, command] of ["/mute", "/unmute", "/exclude", "/include"].entries()) {
      calls.length = 0;
      await bot.handleUpdate(commandUpdate(20 + index, command));
      const sent = callsOf(calls, "sendMessage");
      expect(sent).toHaveLength(1);
      expect(textOf(sent[0]!)).toBe("Ответьте на сообщение моста или откройте /list");
    }

    expect(getPeer(db, PEER_ID)).toMatchObject({ muted: false, excluded: false });
  });

  it("sends the same hint when the reply is not a bridge message", async () => {
    const { db, bot, calls } = harness();
    seedBridge(db, { title: "Ann" });

    await bot.handleUpdate(commandUpdate(30, "/mute", { replyTo: 404 }));
    await bot.handleUpdate(commandUpdate(31, "/exclude", { replyTo: 405 }));

    const sent = callsOf(calls, "sendMessage");
    expect(sent.map((call) => textOf(call))).toEqual([
      "Ответьте на сообщение моста или откройте /list",
      "Ответьте на сообщение моста или откройте /list",
    ]);
    expect(getPeer(db, PEER_ID)).toMatchObject({ muted: false, excluded: false });
  });

  it("sends the hint when the Telegram id belongs to another chat", async () => {
    const { db, bot, calls } = harness();
    seedBridge(db, { tgChatId: 1, tgMessageId: BRIDGE_TG_MESSAGE_ID });

    await bot.handleUpdate(commandUpdate(32, "/mute", { replyTo: BRIDGE_TG_MESSAGE_ID }));

    expect(callsOf(calls, "sendMessage")).toHaveLength(1);
    expect(textOf(calls[0]!)).toBe("Ответьте на сообщение моста или откройте /list");
    expect(getPeer(db, PEER_ID)).toMatchObject({ muted: false, excluded: false });
  });

  it("lists muted and excluded chats with one return button each", async () => {
    const { db, bot, calls } = harness();
    seedBridge(db, { peerId: 1, title: "Ann <admin> & Co", muted: true, tgMessageId: 1 });
    seedBridge(db, { peerId: 2, title: "Boris", excluded: true, tgMessageId: 2 });
    seedBridge(db, {
      peerId: 3,
      title: "Victor",
      muted: true,
      excluded: true,
      tgMessageId: 3,
    });
    seedBridge(db, { peerId: 4, title: "Galya", tgMessageId: 4 });

    await bot.handleUpdate(commandUpdate(40, "/list"));

    const sent = callsOf(calls, "sendMessage");
    expect(sent).toHaveLength(1);
    const text = textOf(sent[0]!);
    expect(text).toContain("Замьюченные и исключённые чаты:");
    expect(text).toContain("Ann <admin> & Co — заглушён");
    expect(text).toContain("Boris — исключён");
    expect(text).toContain("Victor — исключён и заглушён");
    expect(text).not.toContain("Galya");
    expect(sent[0]?.payload.parse_mode).toBeUndefined();

    const buttons = buttonsOf(sent[0]!);
    expect(buttons.map((button) => button.callback_data)).toEqual(["lu:1", "li:2", "li:3"]);
    expect(buttons.map((button) => button.text)).toEqual([
      "Unmute · Ann <admin> & Co",
      "Include · Boris",
      "Include · Victor",
    ]);
    for (const button of buttons) {
      expect(Buffer.byteLength(button.callback_data ?? "")).toBeLessThanOrEqual(64);
      expect(button.text.length).toBeLessThanOrEqual(64);
    }
  });

  it("clips a long title on the return button", async () => {
    const { db, bot, calls } = harness();
    const title = `Z${"n".repeat(80)}`;
    seedBridge(db, { peerId: 8, title, muted: true, tgMessageId: 8 });

    await bot.handleUpdate(commandUpdate(41, "/list"));

    const [button] = buttonsOf(callsOf(calls, "sendMessage")[0]!);
    expect(button?.callback_data).toBe("lu:8");
    expect(button?.text.length).toBeLessThanOrEqual(64);
    expect(button?.text.startsWith("Unmute · ")).toBe(true);
    expect(button?.text.endsWith("…")).toBe(true);
  });

  it("says the list is empty when nothing is muted or excluded", async () => {
    const { db, bot, calls } = harness();
    seedBridge(db, { title: "Galya" });

    await bot.handleUpdate(commandUpdate(42, "/list"));

    const sent = callsOf(calls, "sendMessage");
    expect(sent).toHaveLength(1);
    expect(textOf(sent[0]!)).toBe("Нет замьюченных и исключённых чатов.");
    expect(sent[0]?.payload.reply_markup).toBeUndefined();
  });

  it("stops the list before the Telegram message limit and keeps buttons for the shown chats", async () => {
    const { db, bot, calls } = harness();
    for (let index = 0; index < 40; index += 1) {
      seedBridge(db, {
        peerId: 1000 + index,
        title: `T${String(index).padStart(2, "0")} ${"x".repeat(120)}`,
        muted: true,
        tgMessageId: 1000 + index,
      });
    }

    await bot.handleUpdate(commandUpdate(43, "/list"));

    const sent = callsOf(calls, "sendMessage")[0]!;
    const text = textOf(sent);
    expect(text.length).toBeLessThan(4096);
    expect(text).toMatch(/Показаны не все чаты \(\d+ ещё\)/);
    expect(text).toContain("T00");
    const buttons = buttonsOf(sent);
    expect(buttons.length).toBeGreaterThan(0);
    expect(buttons.length).toBeLessThan(40);
    expect(buttons[0]?.callback_data).toBe("lu:1000");
  });

  it("unmute and include buttons clear that flag, answer the query, and refresh the list", async () => {
    const { db, bot, calls } = harness();
    seedBridge(db, { peerId: 1, title: "Ann", muted: true, tgMessageId: 1 });
    seedBridge(db, {
      peerId: 3,
      title: "Victor",
      muted: true,
      excluded: true,
      tgMessageId: 3,
    });

    await bot.handleUpdate(callbackUpdate(60, "li:3"));

    expect(getPeer(db, 3)).toMatchObject({ muted: true, excluded: false });
    expect(getPeer(db, 1)).toMatchObject({ muted: true, excluded: false });
    const answered = callsOf(calls, "answerCallbackQuery");
    expect(answered).toHaveLength(1);
    expect(answered[0]?.payload.text).toMatch(/спис/);
    const edited = callsOf(calls, "editMessageText");
    expect(edited).toHaveLength(1);
    expect(textOf(edited[0]!)).toContain("Victor — заглушён");
    expect(buttonsOf(edited[0]!).map((button) => button.callback_data).sort()).toEqual([
      "lu:1",
      "lu:3",
    ]);

    calls.length = 0;
    await bot.handleUpdate(callbackUpdate(61, "lu:1"));

    expect(getPeer(db, 1)).toMatchObject({ muted: false, excluded: false });
    expect(getPeer(db, 3)).toMatchObject({ muted: true, excluded: false });
    expect(callsOf(calls, "answerCallbackQuery")).toHaveLength(1);
    expect(callsOf(calls, "answerCallbackQuery")[0]?.payload.text).toMatch(/пуш/);
    const again = callsOf(calls, "editMessageText")[0]!;
    expect(textOf(again)).not.toContain("Ann");
    expect(buttonsOf(again).map((button) => button.callback_data)).toEqual(["lu:3"]);
  });

  it("includes a group peer with a negative id from the list button", async () => {
    const { db, bot, calls } = harness();
    seedBridge(db, { peerId: -7, title: "Club", excluded: true, tgMessageId: 9 });

    await bot.handleUpdate(callbackUpdate(67, "li:-7"));

    expect(getPeer(db, -7)).toMatchObject({ excluded: false, muted: false });
    expect(callsOf(calls, "answerCallbackQuery")[0]?.payload.text).toMatch(/спис/);
    expect(textOf(callsOf(calls, "editMessageText")[0]!)).toBe(
      "Нет замьюченных и исключённых чатов.",
    );
  });

  it("answers the query when the flag is already clear", async () => {
    const { db, bot, calls } = harness();
    seedBridge(db, { peerId: 5, title: "Quiet", excluded: true, tgMessageId: 5 });

    await bot.handleUpdate(callbackUpdate(62, "lu:5"));

    expect(getPeer(db, 5)).toMatchObject({ muted: false, excluded: true });
    expect(callsOf(calls, "answerCallbackQuery")).toHaveLength(1);
    expect(callsOf(calls, "answerCallbackQuery")[0]?.payload.text).toMatch(/пуш/);
  });

  it("answers and does not throw when the peer is missing or the id does not fit", async () => {
    const { bot, calls } = harness();

    await bot.handleUpdate(callbackUpdate(63, "lu:404"));
    await bot.handleUpdate(callbackUpdate(64, "li:9007199254740993"));

    const answered = callsOf(calls, "answerCallbackQuery");
    expect(answered).toHaveLength(2);
    expect(answered[0]?.payload.text).toBe("Чат не найден.");
    expect(answered[1]?.payload.text).toBe("Чат не найден.");
    expect(callsOf(calls, "editMessageText")).toHaveLength(0);
  });

  it("keeps the flag change when Telegram rejects the list edit", async () => {
    const { db, bot, calls } = harness("not-modified");
    seedBridge(db, { muted: true });

    await bot.handleUpdate(callbackUpdate(65, "lu:42"));

    expect(getPeer(db, PEER_ID)).toMatchObject({ muted: false });
    expect(callsOf(calls, "answerCallbackQuery")).toHaveLength(1);
    expect(callsOf(calls, "editMessageText")).toHaveLength(1);
  });

  it("does not hide a failed list edit that is not a Telegram rejection", async () => {
    const { db, bot, calls } = harness("throw");
    seedBridge(db, { muted: true });

    await expect(bot.handleUpdate(callbackUpdate(66, "lu:42"))).rejects.toThrow(/network down/);

    expect(getPeer(db, PEER_ID)).toMatchObject({ muted: false });
    expect(callsOf(calls, "answerCallbackQuery")).toHaveLength(1);
  });

  it("leaves post-button callbacks to tg-push", async () => {
    const { db, bot, calls } = harness();
    seedBridge(db, { muted: true, excluded: true });

    await bot.handleUpdate(callbackUpdate(70, "m:42"));
    await bot.handleUpdate(callbackUpdate(71, "u:42"));
    await bot.handleUpdate(callbackUpdate(72, "x:42"));

    expect(calls).toEqual([]);
    expect(getPeer(db, PEER_ID)).toMatchObject({ muted: true, excluded: true });
  });

  it("drops a stranger's command and callback without an answer or a flag change", async () => {
    const { db, bot, calls } = harness();
    seedBridge(db, { muted: false });

    await bot.handleUpdate(
      commandUpdate(80, "/mute", {
        replyTo: BRIDGE_TG_MESSAGE_ID,
        chatId: STRANGER_ID,
        fromId: STRANGER_ID,
      }),
    );
    await bot.handleUpdate(
      callbackUpdate(81, "lu:42", { chatId: STRANGER_ID, fromId: STRANGER_ID }),
    );

    expect(calls).toEqual([]);
    expect(getPeer(db, PEER_ID)).toMatchObject({ muted: false, excluded: false });
    expect(bot.isRunning()).toBe(false);
  });
});
