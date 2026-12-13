/**
 * /summary and the «Сводка» button in the owner's private chat.
 *
 * Boot registers this on the bot from createBot, after the owner gate, the
 * same way registerCommands does. The gate is not repeated here.
 * `summarizeChat` calls summarize, or is null when the feature is off.
 * This module does not import the provider client, read the environment,
 * or open the network.
 */

import type Database from "better-sqlite3";
import type { Bot, Context } from "grammy";
import { SUMMARY_WINDOW_CAP, InvalidSummaryLimitError } from "../db/summaries.js";
import { findMessageByTelegram } from "../db/messages.js";
import { LlmProviderError } from "../llm/provider.js";
import {
  summaryFailureText,
  type SummaryResult,
  type SummaryWindowRequest,
} from "../llm/summarize.js";

type Sqlite = Database.Database;

/**
 * One summary for a peer and a window.
 * Boot closes over the database, provider, model, and clock, then calls summarize.
 * Tests pass a fake. Null means the feature is off.
 */
export type SummarizeChat = (
  peerId: number,
  window: SummaryWindowRequest,
) => Promise<SummaryResult>;

const REPLY_HINT = "Ответьте на сообщение моста или откройте /list";
const DISABLED = "Сводка выключена.";
const BAD_ARGUMENT = `Нужно число от 1 до ${SUMMARY_WINDOW_CAP}, 24h или unread.`;
const MISSING_MESSAGE = "Сообщение не найдено.";
const BAD_BUTTON = "Некорректная кнопка";

/** Stay under Telegram's 4096-character limit. Parts break on a line boundary. */
const TEXT_LIMIT = 4000;

const SUMMARY_CALLBACK = /^s:(-?\d+):(\d+)$/;

export function registerSummary(bot: Bot, db: Sqlite, summarizeChat: SummarizeChat | null): void {
  bot.command("summary", async (ctx) => {
    await onSummaryCommand(ctx, db, summarizeChat);
  });
  bot.callbackQuery(SUMMARY_CALLBACK, async (ctx) => {
    await onSummaryCallback(ctx, db, summarizeChat);
  });
}

async function onSummaryCommand(
  ctx: Context,
  db: Sqlite,
  summarizeChat: SummarizeChat | null,
): Promise<void> {
  if (summarizeChat === null) {
    await ctx.reply(DISABLED);
    return;
  }

  const chatId = ctx.chat?.id;
  const repliedId = ctx.message?.reply_to_message?.message_id;
  if (chatId === undefined || repliedId === undefined) {
    await ctx.reply(REPLY_HINT);
    return;
  }

  const linked = findMessageByTelegram(db, chatId, repliedId);
  if (!linked) {
    await ctx.reply(REPLY_HINT);
    return;
  }

  const window = windowFor(commandArgument(ctx), linked.id);
  if (window === null) {
    await ctx.reply(BAD_ARGUMENT);
    return;
  }

  try {
    const result = await summarizeChat(linked.peerId, window);
    await sendPlain(ctx, result.text);
  } catch (error) {
    await replyFailure(ctx, error);
  }
}

async function onSummaryCallback(
  ctx: Context,
  db: Sqlite,
  summarizeChat: SummarizeChat | null,
): Promise<void> {
  const parsed = readSummaryCallback(ctx.callbackQuery?.data ?? "");
  if (!parsed) {
    await ctx.answerCallbackQuery({ text: BAD_BUTTON });
    return;
  }

  const storedPeerId = peerIdOfMessage(db, parsed.rowId);
  if (storedPeerId === null || storedPeerId !== parsed.peerId) {
    await ctx.answerCallbackQuery({ text: MISSING_MESSAGE });
    return;
  }

  if (summarizeChat === null) {
    await ctx.answerCallbackQuery();
    await ctx.reply(DISABLED);
    return;
  }

  const window: SummaryWindowRequest = { mode: "since", messageId: parsed.rowId };
  let pending: Promise<SummaryResult>;
  try {
    pending = summarizeChat(parsed.peerId, window);
  } catch (error) {
    await ctx.answerCallbackQuery();
    await replyFailure(ctx, error);
    return;
  }

  // Attach a handler before the callback answer so a rejection is not
  // unhandled while Telegram is told the button click is done.
  const settled = pending.then(
    (result) => ({ ok: true as const, result }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  await ctx.answerCallbackQuery();
  const outcome = await settled;
  if (!outcome.ok) {
    await replyFailure(ctx, outcome.error);
    return;
  }
  await sendPlain(ctx, outcome.result.text);
}

function commandArgument(ctx: Context): string {
  if (typeof ctx.match === "string") return ctx.match.trim();
  return "";
}

function windowFor(argument: string, messageId: number): SummaryWindowRequest | null {
  if (argument === "") return { mode: "since", messageId };
  if (argument === "24h") return { mode: "hours", hours: 24 };
  if (argument === "unread") return { mode: "unread" };
  if (/^[1-9]\d*$/.test(argument)) {
    const limit = Number(argument);
    if (limit >= 1 && limit <= SUMMARY_WINDOW_CAP) return { mode: "last", limit };
  }
  return null;
}

function readSummaryCallback(data: string): { peerId: number; rowId: number } | null {
  const match = SUMMARY_CALLBACK.exec(data);
  if (!match) return null;
  const peerRaw = match[1];
  const rowRaw = match[2];
  if (peerRaw === undefined || rowRaw === undefined) return null;
  const peerId = Number(peerRaw);
  const rowId = Number(rowRaw);
  // Reject leading zeros and ids that do not fit in a safe integer.
  if (!Number.isSafeInteger(peerId) || String(peerId) !== peerRaw) return null;
  if (!Number.isSafeInteger(rowId) || String(rowId) !== rowRaw) return null;
  return { peerId, rowId };
}

function peerIdOfMessage(db: Sqlite, id: number): number | null {
  const row = db
    .prepare<[number], { peer_id: number }>("SELECT peer_id FROM messages WHERE id = ?")
    .get(id);
  return row?.peer_id ?? null;
}

async function sendPlain(ctx: Context, text: string): Promise<void> {
  for (const part of splitOnLineBoundary(text, TEXT_LIMIT)) {
    await ctx.reply(part);
  }
}

/**
 * Split owner-facing text so each part fits in one Telegram message.
 * Prefer a newline. A line longer than the limit is cut so the send still fits.
 */
function splitOnLineBoundary(text: string, limit: number): string[] {
  if (text.length <= limit) return [text];
  const parts: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    const head = rest.slice(0, limit);
    const breakAt = head.lastIndexOf("\n");
    const cut = breakAt > 0 ? breakAt : limit;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut + (breakAt > 0 ? 1 : 0));
  }
  if (rest.length > 0) parts.push(rest);
  return parts;
}

async function replyFailure(ctx: Context, error: unknown): Promise<void> {
  if (error instanceof InvalidSummaryLimitError) {
    await ctx.reply(BAD_ARGUMENT);
    return;
  }
  if (error instanceof LlmProviderError) {
    await ctx.reply(summaryFailureText(error.kind));
    return;
  }
  throw error;
}
