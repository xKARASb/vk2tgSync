/**
 * Owner replies in the private chat.
 *
 * A text reply to a bridge post, or to the owner's own earlier reply, is
 * sent through outbound-send. The Telegram id of this reply is stored on
 * the outbound row, so the next reply in the chain still finds the peer.
 * `replyTo` is the VK id of the message that was answered, when that id is
 * known. VK failures are shown once; this module does not retry.
 *
 * Boot registers this after the owner gate and the commands.
 * Polling is not started here. This module does not read the environment.
 */

import type Database from "better-sqlite3";
import type { Bot, Context, Filter } from "grammy";

import { OutboundRefuseError, type OutboundSend } from "../bridge/send.js";
import { findMessageByTelegram } from "../db/messages.js";
import { DeadCookiesError, VkApiError } from "../vk/errors.js";

type Sqlite = Database.Database;
type TextContext = Filter<Context, "message:text">;

const NO_LINK = "Нет связи с чатом ВК.";
const ONLY_TEXT = "Только текст.";
const SENT = "Отправлено.";

/** Stay under Telegram's 4096-character limit. VK error text is usually short. */
const ERROR_TEXT_LIMIT = 500;

export function registerReplies(bot: Bot, db: Sqlite, outbound: OutboundSend): void {
  bot.on("message:text", async (ctx) => {
    await onText(ctx, db, outbound);
  });
  // Stickers, photos, voice, and anything else that is not a text message.
  // Text updates stop in the handler above and do not reach this one.
  bot.on("message", async (ctx) => {
    if (typeof ctx.message.text === "string") return;
    await ctx.reply(ONLY_TEXT);
  });
}

async function onText(ctx: TextContext, db: Sqlite, outbound: OutboundSend): Promise<void> {
  const chatId = ctx.chat?.id;
  const message = ctx.message;
  if (chatId === undefined) return;

  const replied = message.reply_to_message;
  if (!replied || replied.chat.id !== chatId || !isAnchor(replied, ctx.from?.id)) {
    await ctx.reply(NO_LINK);
    return;
  }

  const linked = findMessageByTelegram(db, chatId, replied.message_id);
  if (!linked) {
    await ctx.reply(NO_LINK);
    return;
  }

  const replyTo = knownReplyTo(linked.vkMessageId);
  try {
    await outbound.send({
      peerId: linked.peerId,
      text: message.text,
      tgChatId: chatId,
      tgMessageId: message.message_id,
      ...(replyTo === undefined ? {} : { replyTo }),
    });
  } catch (error) {
    const text = failureText(error);
    if (text === undefined) throw error;
    await ctx.reply(text);
    return;
  }

  await ctx.reply(SENT);
}

/**
 * A bridge post is from the bot. The owner's own earlier reply is from them.
 * Anything else is not a VK anchor, even if a row happens to share the id.
 */
function isAnchor(
  replied: { from?: { id: number; is_bot: boolean } },
  ownerId: number | undefined,
): boolean {
  const from = replied.from;
  if (!from) return false;
  if (from.is_bot) return true;
  return ownerId !== undefined && from.id === ownerId;
}

function knownReplyTo(vkMessageId: number): number | undefined {
  if (!Number.isSafeInteger(vkMessageId) || vkMessageId <= 0) return undefined;
  return vkMessageId;
}

/** Russian owner text for a refusal or a VK error. `undefined` means rethrow. */
function failureText(error: unknown): string | undefined {
  if (error instanceof OutboundRefuseError) return refuseText(error.reason);
  if (error instanceof VkApiError) return vkErrorText(error);
  if (error instanceof DeadCookiesError) return "Не отправлено. Сессия ВК недействительна.";
  return undefined;
}

function refuseText(reason: OutboundRefuseError["reason"]): string {
  switch (reason) {
    case "excluded":
      return "Этот чат исключён.";
    case "empty":
      return "Пустое сообщение не отправляется.";
    case "too-long":
      return "Текст длиннее 4000 символов.";
    case "missing":
      return "Чат не найден.";
  }
}

function vkErrorText(error: VkApiError): string {
  const detail = error.message.replace(/^VK API (?:error )?\d+:?\s*/, "").trim();
  const text = detail.length > 0 ? detail : "без текста";
  return clip(`Не отправлено. ВК ${error.code}: ${text}`, ERROR_TEXT_LIMIT);
}

function clip(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit - 1)}…`;
}
