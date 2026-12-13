import { readFileSync } from "node:fs";
import { type Bot } from "grammy";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../db/open.js";
import { insertMessage } from "../db/messages.js";
import { getPeer, setPeerFlags, upsertPeer } from "../db/peers.js";
import { InvalidSummaryLimitError } from "../db/summaries.js";
import { LlmProviderError } from "../llm/provider.js";
import { summaryFailureText, type SummaryResult, type SummaryWindowRequest } from "../llm/summarize.js";
import { createBot } from "./bot.js";
import { registerSummary, type SummarizeChat } from "./summary.js";

const TOKEN = "0:test";
const OWNER_ID = 4242;
const STRANGER_ID = 7;
const BRIDGE_TG_MESSAGE_ID = 77;
const PEER_ID = 42;
const HINT = "Ответьте на сообщение моста или откройте /list";
const DISABLED = "Сводка выключена.";
const BAD_ARGUMENT = "Нужно число от 1 до 500, 24h или unread.";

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

interface HarnessOptions {
  /** Runs after the owner gate and before registerSummary. */
  prepare?: (bot: Bot) => void;
  onCall?: (call: ApiCall) => void;
}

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

const open: Bridge[] = [];
let fetchSpy: ReturnType<typeof vi.spyOn> | undefined;

beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network"));
});

afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  fetchSpy?.mockRestore();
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
  const fromId = options.fromId ?? OWNER_ID;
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

function groupCommand(updateId: number): TgUpdate {
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: 1_700_000_000,
      chat: { id: -100, type: "group", title: "Group" },
      from: user(OWNER_ID),
      text: "/summary",
      entities: [{ type: "bot_command", offset: 0, length: "/summary".length }],
    },
  };
}

function callbackUpdate(
  updateId: number,
  data: string,
  options: { chatId?: number; fromId?: number } = {},
): TgUpdate {
  const chatId = options.chatId ?? OWNER_ID;
  const fromId = options.fromId ?? OWNER_ID;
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
        text: "post",
      },
    },
  };
}

function harness(summarizeChat: SummarizeChat | null, options: HarnessOptions = {}): Harness {
  const db = openDatabase(":memory:");
  open.push(db);
  const bot = createBot({ token: TOKEN, ownerId: OWNER_ID });
  bot.botInfo = BOT_INFO;
  const calls: ApiCall[] = [];
  bot.api.config.use(async (prev, method, payload) => {
    const body = payload as unknown as Record<string, unknown>;
    const call = { method, payload: body };
    calls.push(call);
    options.onCall?.(call);
    if (method === "sendMessage") {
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
  options.prepare?.(bot);
  registerSummary(bot, db, summarizeChat);
  return { db, bot, calls };
}

function seed(
  db: Bridge,
  options: {
    peerId?: number;
    muted?: boolean;
    excluded?: boolean;
    tgMessageId?: number;
  } = {},
) {
  const peerId = options.peerId ?? PEER_ID;
  const tgMessageId = options.tgMessageId ?? BRIDGE_TG_MESSAGE_ID;
  upsertPeer(db, { peerId, title: "Ann", now: 1 });
  if (options.muted || options.excluded) {
    setPeerFlags(db, peerId, { muted: options.muted, excluded: options.excluded }, 2);
  }
  return insertMessage(db, {
    peerId,
    vkMessageId: 555,
    direction: "in",
    body: "привет",
    createdAt: 1_700_000_000,
    tgChatId: OWNER_ID,
    tgMessageId,
  }).message;
}

function ok(text: string): SummaryResult {
  return {
    text,
    startMessageId: 1,
    endMessageId: 2,
    cached: false,
    truncated: false,
  };
}

function sentText(calls: ApiCall[]): string[] {
  return calls.filter((call) => call.method === "sendMessage").map((call) => {
    const text = call.payload.text;
    if (typeof text !== "string") throw new Error("sendMessage was sent without text");
    return text;
  });
}

describe("registerSummary", () => {
  it("requests since for the bridge message that was replied to", async () => {
    const summarize = vi.fn(async () => ok("<b>Темы</b>"));
    const { db, bot, calls } = harness(summarize);
    const message = seed(db, { muted: true, excluded: true });

    await bot.handleUpdate(
      commandUpdate(1, "/summary", { replyTo: BRIDGE_TG_MESSAGE_ID }),
    );

    expect(message.id).not.toBe(message.vkMessageId);
    expect(message.id).not.toBe(BRIDGE_TG_MESSAGE_ID);
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(summarize).toHaveBeenCalledWith(message.peerId, {
      mode: "since",
      messageId: message.id,
    });
    expect(sentText(calls)).toEqual(["<b>Темы</b>"]);
    expect(calls[0]?.payload.parse_mode).toBeUndefined();
    expect(getPeer(db, message.peerId)).toMatchObject({ muted: true, excluded: true });
    expect(bot.isRunning()).toBe(false);
  });

  it("asks for a bridge reply and does not call summarize when there is none", async () => {
    const summarize = vi.fn(async () => ok("nope"));
    const { db, bot, calls } = harness(summarize);
    seed(db);

    await bot.handleUpdate(commandUpdate(1, "/summary"));
    await bot.handleUpdate(commandUpdate(2, "/summary 50"));
    await bot.handleUpdate(commandUpdate(3, "/summary", { replyTo: 999 }));

    expect(summarize).not.toHaveBeenCalled();
    expect(sentText(calls)).toEqual([HINT, HINT, HINT]);
  });

  it("does not reach the summary handler for a foreign from", async () => {
    const summarize = vi.fn(async () => ok("Темы"));
    const reached: string[] = [];
    const { db, bot, calls } = harness(summarize, {
      prepare(bot) {
        // createBot already installed ownerGate. This probe sits in front of
        // the summary handler, so a from the gate drops never enters it.
        bot.use(async (_ctx, next) => {
          reached.push("past-gate");
          await next();
        });
      },
    });
    const message = seed(db);

    await bot.handleUpdate(
      commandUpdate(1, "/summary", {
        replyTo: BRIDGE_TG_MESSAGE_ID,
        chatId: OWNER_ID,
        fromId: STRANGER_ID,
      }),
    );
    await bot.handleUpdate(
      commandUpdate(2, "/summary", {
        replyTo: BRIDGE_TG_MESSAGE_ID,
        chatId: STRANGER_ID,
        fromId: STRANGER_ID,
      }),
    );
    await bot.handleUpdate(groupCommand(3));
    await bot.handleUpdate(
      callbackUpdate(4, `s:${message.peerId}:${message.id}`, {
        chatId: OWNER_ID,
        fromId: STRANGER_ID,
      }),
    );

    expect(reached).toEqual([]);
    expect(summarize).not.toHaveBeenCalled();
    expect(calls).toEqual([]);

    await bot.handleUpdate(
      commandUpdate(5, "/summary", { replyTo: BRIDGE_TG_MESSAGE_ID }),
    );
    expect(reached).toEqual(["past-gate"]);
    expect(summarize).toHaveBeenCalledOnce();
    expect(bot.isRunning()).toBe(false);
  });

  it("answers the summary button before summarize resolves", async () => {
    let settled = false;
    let release: (value: SummaryResult) => void = () => {};
    const summarize = vi.fn(
      () =>
        new Promise<SummaryResult>((resolve) => {
          release = (value) => {
            settled = true;
            resolve(value);
          };
        }),
    );
    let sawAnswerWhilePending = false;
    const { db, bot, calls } = harness(summarize, {
      onCall(call) {
        if (call.method !== "answerCallbackQuery") return;
        expect(summarize).toHaveBeenCalledOnce();
        expect(settled).toBe(false);
        expect(calls.map((item) => item.method)).toEqual(["answerCallbackQuery"]);
        sawAnswerWhilePending = true;
      },
    });
    const message = seed(db, { peerId: -15 });
    let failure: unknown;
    const done = bot.handleUpdate(callbackUpdate(1, `s:-15:${message.id}`)).catch((error: unknown) => {
      failure = error;
    });

    await vi.waitFor(() => {
      if (failure) throw failure;
      expect(sawAnswerWhilePending).toBe(true);
    });
    expect(settled).toBe(false);
    expect(summarize).toHaveBeenCalledWith(-15, { mode: "since", messageId: message.id });
    expect(calls[0]?.payload.text).toBeUndefined();

    release(ok("Темы\nнет"));
    await done;
    expect(failure).toBeUndefined();
    expect(calls.map((call) => call.method)).toEqual(["answerCallbackQuery", "sendMessage"]);
    expect(calls[1]?.payload.text).toBe("Темы\nнет");
    expect(calls[1]?.payload.parse_mode).toBeUndefined();
  });

  it("replies that summary is off and does not call when the function is null", async () => {
    const { db, bot, calls } = harness(null);
    const message = seed(db);

    await bot.handleUpdate(commandUpdate(1, "/summary", { replyTo: BRIDGE_TG_MESSAGE_ID }));
    await bot.handleUpdate(callbackUpdate(2, `s:${message.peerId}:${message.id}`));

    expect(sentText(calls)).toEqual([DISABLED, DISABLED]);
    expect(calls[1]?.method).toBe("answerCallbackQuery");
    expect(calls[2]?.payload.parse_mode).toBeUndefined();
  });

  it("maps last, 24h, and unread, and rejects anything else with no call", async () => {
    const summarize = vi.fn(async () => ok("ok"));
    const { db, bot, calls } = harness(summarize);
    const message = seed(db);
    const accepted: Array<[string, SummaryWindowRequest]> = [
      ["/summary 50", { mode: "last", limit: 50 }],
      ["/summary 1", { mode: "last", limit: 1 }],
      ["/summary 500", { mode: "last", limit: 500 }],
      ["/summary 24h", { mode: "hours", hours: 24 }],
      ["/summary unread", { mode: "unread" }],
    ];

    let updateId = 1;
    for (const [text, window] of accepted) {
      calls.length = 0;
      await bot.handleUpdate(commandUpdate(updateId, text, { replyTo: BRIDGE_TG_MESSAGE_ID }));
      updateId += 1;
      expect(summarize).toHaveBeenLastCalledWith(message.peerId, window);
      expect(sentText(calls)).toEqual(["ok"]);
      expect(calls[0]?.payload.parse_mode).toBeUndefined();
    }

    const called = summarize.mock.calls.length;
    for (const text of [
      "/summary 0",
      "/summary 501",
      "/summary 050",
      "/summary 24H",
      "/summary 12h",
      "/summary yesterday",
      "/summary -3",
    ]) {
      calls.length = 0;
      await bot.handleUpdate(commandUpdate(updateId, text, { replyTo: BRIDGE_TG_MESSAGE_ID }));
      updateId += 1;
      expect(sentText(calls)).toEqual([BAD_ARGUMENT]);
    }
    expect(summarize).toHaveBeenCalledTimes(called);
  });

  it("uses the same sentence when summarize throws InvalidSummaryLimitError", async () => {
    const summarize = vi.fn(() => {
      throw new InvalidSummaryLimitError();
    });
    const { db, bot, calls } = harness(summarize);
    seed(db);

    await bot.handleUpdate(commandUpdate(1, "/summary 50", { replyTo: BRIDGE_TG_MESSAGE_ID }));

    expect(summarize).toHaveBeenCalledOnce();
    expect(sentText(calls)).toEqual([BAD_ARGUMENT]);
    expect(JSON.stringify(calls)).not.toContain("summary limit");
  });

  it("sends only the owner phrase when the provider fails", async () => {
    const secret = "super-secret-gigachat-token";
    const error = new LlmProviderError("refused", `model body ${secret}`);
    error.stack = `stack ${secret}`;
    const summarize = vi.fn(async () => {
      throw error;
    });
    const { db, bot, calls } = harness(summarize);
    const message = seed(db);

    await bot.handleUpdate(commandUpdate(1, "/summary", { replyTo: BRIDGE_TG_MESSAGE_ID }));
    await bot.handleUpdate(callbackUpdate(2, `s:${message.peerId}:${message.id}`));

    expect(sentText(calls)).toEqual([
      summaryFailureText("refused"),
      summaryFailureText("refused"),
    ]);
    expect(JSON.stringify(calls)).not.toContain(secret);
    expect(JSON.stringify(calls)).not.toContain("model body");
    expect(JSON.stringify(calls)).not.toContain("stack");
  });

  it("sends a long summary as plain text split on a line boundary", async () => {
    const head = "а".repeat(3990);
    const tail = "б".repeat(50);
    const text = `${head}\n${tail}<b>не html</b>`;
    const summarize = vi.fn(async () => ok(text));
    const { db, bot, calls } = harness(summarize);
    seed(db);

    await bot.handleUpdate(commandUpdate(1, "/summary", { replyTo: BRIDGE_TG_MESSAGE_ID }));

    const parts = sentText(calls);
    expect(parts).toEqual([head, `${tail}<b>не html</b>`]);
    expect(parts.every((part) => part.length <= 4000)).toBe(true);
    for (const call of calls) expect(call.payload.parse_mode).toBeUndefined();

    calls.length = 0;
    const longLine = "я".repeat(4500);
    summarize.mockResolvedValueOnce(ok(longLine));
    await bot.handleUpdate(commandUpdate(2, "/summary", { replyTo: BRIDGE_TG_MESSAGE_ID }));
    const cut = sentText(calls);
    expect(cut.length).toBeGreaterThan(1);
    expect(cut.every((part) => part.length <= 4000)).toBe(true);
    expect(cut.join("")).toBe(longLine);
  });

  it("does not summarize a callback whose row is missing or belongs to another peer", async () => {
    const summarize = vi.fn(async () => ok("nope"));
    const { db, bot, calls } = harness(summarize);
    const message = seed(db);

    await bot.handleUpdate(callbackUpdate(1, `s:${message.peerId}:99999`));
    await bot.handleUpdate(callbackUpdate(2, `s:${message.peerId + 1}:${message.id}`));
    await bot.handleUpdate(callbackUpdate(3, `s:0${message.peerId}:${message.id}`));

    expect(summarize).not.toHaveBeenCalled();
    expect(calls.map((call) => call.payload.text)).toEqual([
      "Сообщение не найдено.",
      "Сообщение не найдено.",
      "Некорректная кнопка",
    ]);
  });

  it("lets an unexpected failure through without sending it", async () => {
    const secret = "leaked-token";
    const summarize = vi.fn(async () => {
      throw new Error(secret);
    });
    const { db, bot, calls } = harness(summarize);
    seed(db);

    await expect(
      bot.handleUpdate(commandUpdate(1, "/summary", { replyTo: BRIDGE_TG_MESSAGE_ID })),
    ).rejects.toThrow(secret);
    expect(sentText(calls)).toEqual([]);
    expect(JSON.stringify(calls)).not.toContain(secret);
  });

  it("does not import the provider client, read the environment, or call fetch", () => {
    const source = readFileSync(new URL("./summary.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/from\s+["'][^"']*gigachat/);
    expect(source).not.toMatch(/process\.env/);
    expect(source).not.toMatch(/\bfetch\s*\(/);
  });
});
