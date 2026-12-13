import type Database from "better-sqlite3";
import { Bot, InlineKeyboard } from "grammy";
import { getPeer, setPeerFlags } from "../db/peers.js";
import { setMessageTelegramIds, type Message } from "../db/messages.js";
import { formatMessage } from "./format.js";

/**
 * One VK message posted into the owner's private chat.
 * Boot passes `bot.api` and registers callbacks on the same bot that already
 * has the owner gate. This module does not read the environment and does not
 * start polling. Whether a muted or excluded peer is pushed is the caller's
 * decision; the button label follows the mute flag at send time.
 *
 * Callback data is `m:<peerId>`, `u:<peerId>`, and `x:<peerId>`. Each one
 * updates that flag and answers the query, including when the flag is already
 * what was asked. The second row is `s:<peerId>:<messages.id>` for the summary
 * handler. This module does not answer `s:`, and its callback pattern does not
 * match that prefix. Other callback data is left for the command handlers.
 */

type Sqlite = Database.Database;

/** grammY `Api` satisfies this. Tests pass a stub and never call Bot API. */
export interface PushApi {
  sendMessage(
    chatId: number,
    text: string,
    extra?: {
      parse_mode?: "HTML";
      reply_markup?: InlineKeyboard;
    },
  ): Promise<SentPush>;
}

export interface SentPush {
  message_id: number;
  chat: { id: number };
}

export interface CreatePushOptions {
  ownerId: number;
  /** `https://host`, no path and no trailing slash. Open uses `{base}/?peer={id}`. */
  publicBaseUrl: string;
  db: Sqlite;
  api: PushApi;
}

export interface PushInput {
  /** `messages.id`. Telegram ids are written here after a successful send. */
  messageRowId: number;
  peerId: number;
  title: string;
  senderName: string;
  text: string;
  /** Ready HTML fragments. The formatter does not escape them again. */
  attachments?: readonly string[];
}

export interface Push {
  /**
   * Format one post, send it to the owner, and store `tg_chat_id` and
   * `tg_message_id`. A failed send leaves the row unchanged.
   */
  send(input: PushInput): Promise<Message>;
}

const PUSH_CALLBACK = /^([mux]):(-?\d+)$/;

const ANSWER_MUTE = "Чат заглушен";
const ANSWER_UNMUTE = "Звук включён";
const ANSWER_EXCLUDE = "Чат исключён";
const ANSWER_BAD = "Некорректная кнопка";
const ANSWER_MISSING = "Чат не найден";
const ANSWER_FAILED = "Не удалось обновить чат";

export function createPush(options: CreatePushOptions): Push {
  assertSafeInteger(options.ownerId, "ownerId");
  return {
    async send(input) {
      assertSafeInteger(input.messageRowId, "messageRowId");
      assertSafeInteger(input.peerId, "peerId");
      const peer = getPeer(options.db, input.peerId);
      const formatted = formatMessage({
        peerId: input.peerId,
        title: input.title,
        senderName: input.senderName,
        text: input.text,
        attachments: input.attachments,
      });
      const sent = await options.api.sendMessage(options.ownerId, formatted.text, {
        parse_mode: formatted.parse_mode,
        reply_markup: pushKeyboard(
          input.peerId,
          peer?.muted ?? false,
          options.publicBaseUrl,
          input.messageRowId,
        ),
      });
      assertSafeInteger(sent.chat.id, "tgChatId");
      assertSafeInteger(sent.message_id, "tgMessageId");
      const stored = setMessageTelegramIds(
        options.db,
        input.messageRowId,
        sent.chat.id,
        sent.message_id,
      );
      if (!stored) {
        throw new Error(`message ${input.messageRowId} is missing`);
      }
      return stored;
    },
  };
}

/**
 * Mute, unmute, and exclude buttons. Register this on the bot from `createBot`
 * so the owner gate has already dropped every other chat.
 */
export function registerPushCallbacks(bot: Bot, db: Sqlite): void {
  bot.callbackQuery(PUSH_CALLBACK, async (ctx) => {
    const data = ctx.callbackQuery.data ?? "";
    let text = ANSWER_FAILED;
    try {
      text = applyPushCallback(db, data);
    } finally {
      await ctx.answerCallbackQuery({ text });
    }
  });
}

function applyPushCallback(db: Sqlite, data: string): string {
  const parsed = readCallback(data);
  if (!parsed) return ANSWER_BAD;
  const peer = getPeer(db, parsed.peerId);
  if (!peer) return ANSWER_MISSING;
  if (parsed.action === "m") {
    setPeerFlags(db, parsed.peerId, { muted: true });
    return ANSWER_MUTE;
  }
  if (parsed.action === "u") {
    setPeerFlags(db, parsed.peerId, { muted: false });
    return ANSWER_UNMUTE;
  }
  setPeerFlags(db, parsed.peerId, { excluded: true });
  return ANSWER_EXCLUDE;
}

function readCallback(data: string): { action: "m" | "u" | "x"; peerId: number } | null {
  const match = PUSH_CALLBACK.exec(data);
  if (!match) return null;
  const action = match[1];
  const rawId = match[2];
  if ((action !== "m" && action !== "u" && action !== "x") || rawId === undefined) {
    return null;
  }
  const peerId = Number(rawId);
  // Reject leading zeros and ids that do not fit in a safe integer.
  if (!Number.isSafeInteger(peerId) || String(peerId) !== rawId) return null;
  return { action, peerId };
}

function pushKeyboard(
  peerId: number,
  muted: boolean,
  publicBaseUrl: string,
  messageRowId: number,
): InlineKeyboard {
  const label = muted ? "Unmute" : "Mute";
  const data = muted ? `u:${peerId}` : `m:${peerId}`;
  // `s:<peerId>:<rowId>` stays under Telegram's 64-byte callback_data cap
  // for peer 2000000125 and a safe-integer row id (at most 16 digits).
  return new InlineKeyboard()
    .text(label, data)
    .text("Exclude", `x:${peerId}`)
    .webApp("Open", openAppUrl(publicBaseUrl, peerId))
    .row()
    .text("Сводка", `s:${peerId}:${messageRowId}`);
}

function openAppUrl(publicBaseUrl: string, peerId: number): string {
  const base = publicBaseUrl.replace(/\/+$/, "");
  return `${base}/?peer=${peerId}`;
}

function assertSafeInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value)) {
    throw new TypeError(`${name} must be a safe integer`);
  }
}
