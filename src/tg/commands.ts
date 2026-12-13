import type Database from "better-sqlite3";
import { GrammyError, InlineKeyboard, type Bot, type Context } from "grammy";
import { findMessageByTelegram } from "../db/messages.js";
import { listMutedOrExcludedPeers, setPeerFlags, type Peer } from "../db/peers.js";

/**
 * Owner commands for the private chat.
 * Boot registers this on the bot from grammy-owner-gate, after that gate.
 * Polling is not started here.
 *
 * /mute, /unmute, /exclude and /include use the bridge message that was replied to.
 * /list is the way back: a muted or excluded chat never arrived, so there is nothing to reply to.
 *
 * List buttons use lu:<peerId> (unmute) and li:<peerId> (include).
 * The post buttons m:, u: and x: belong to tg-push and are not handled here.
 */

type Sqlite = Database.Database;

type PeerCommand = "mute" | "unmute" | "exclude" | "include";

const REPLY_HINT = "Ответьте на сообщение моста или откройте /list";

const START_HELP = [
  "Ответ на сообщение уходит в тот же диалог ВК.",
  "Mute глушит пуши. Exclude ещё и прячет чат в приложении.",
  "Меню бота открывает приложение.",
  "Команды /mute, /unmute, /exclude и /include действуют на сообщение, на которое вы ответили. Если ответить не на что, откройте /list.",
].join("\n");

/** Stay under Telegram's 4096-character message limit, with room for the tail. */
const LIST_TEXT_LIMIT = 3500;

/** Inline button text limit, in UTF-16 code units, as Telegram counts it. */
const BUTTON_TEXT_LIMIT = 64;

/** answerCallbackQuery notification text limit. */
const CALLBACK_TEXT_LIMIT = 200;

const LIST_CALLBACK = /^l([ui]):(-?\d+)$/;

export function registerCommands(bot: Bot, db: Sqlite): void {
  bot.command("start", async (ctx) => {
    await ctx.reply(START_HELP);
  });
  bot.command("mute", async (ctx) => onPeerCommand(ctx, db, "mute"));
  bot.command("unmute", async (ctx) => onPeerCommand(ctx, db, "unmute"));
  bot.command("exclude", async (ctx) => onPeerCommand(ctx, db, "exclude"));
  bot.command("include", async (ctx) => onPeerCommand(ctx, db, "include"));
  bot.command("list", async (ctx) => sendList(ctx, db));
  bot.callbackQuery(LIST_CALLBACK, async (ctx) => onListCallback(ctx, db));
}

async function onPeerCommand(ctx: Context, db: Sqlite, command: PeerCommand): Promise<void> {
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

  const peer = setPeerFlags(db, linked.peerId, patchFor(command));
  if (!peer) {
    await ctx.reply("Чат не найден.");
    return;
  }
  await ctx.reply(confirmation(command, peer));
}

async function sendList(ctx: Context, db: Sqlite): Promise<void> {
  const view = renderList(listMutedOrExcludedPeers(db));
  if (view.keyboard.inline_keyboard.length === 0) {
    await ctx.reply(view.text);
    return;
  }
  await ctx.reply(view.text, { reply_markup: view.keyboard });
}

async function onListCallback(ctx: Context, db: Sqlite): Promise<void> {
  const parsed = parseListCallback(ctx.callbackQuery?.data ?? "");
  if (!parsed) {
    await ctx.answerCallbackQuery({ text: "Чат не найден." });
    return;
  }

  const patch = parsed.action === "u" ? { muted: false } : { excluded: false };
  const peer = setPeerFlags(db, parsed.peerId, patch);
  await ctx.answerCallbackQuery({
    text: peer ? callbackToast(parsed.action, peer) : "Чат не найден.",
  });
  // A missing peer does not change the list. Skip the edit so Telegram is not
  // asked to replace a message with the same text.
  if (!peer || !ctx.callbackQuery?.message) return;

  const view = renderList(listMutedOrExcludedPeers(db));
  try {
    await ctx.editMessageText(view.text, { reply_markup: view.keyboard });
  } catch (error) {
    // The flag is already saved and the query is answered. A rejected edit
    // (message unchanged, already deleted) must not take the bot down.
    if (!(error instanceof GrammyError)) throw error;
  }
}

function patchFor(command: PeerCommand): { muted?: boolean; excluded?: boolean } {
  switch (command) {
    case "mute":
      return { muted: true };
    case "unmute":
      return { muted: false };
    case "exclude":
      return { excluded: true };
    case "include":
      return { excluded: false };
  }
}

function confirmation(command: PeerCommand, peer: Peer): string {
  const title = oneLine(peer.title, peer.peerId);
  switch (command) {
    case "mute":
      return `«${title}» заглушён: новые сообщения не приходят в Telegram.`;
    case "unmute":
      return `«${title}»: пуши снова приходят.`;
    case "exclude":
      return `«${title}» исключён: пуши не приходят и чат скрыт в приложении.`;
    case "include":
      return `«${title}» снова в списке приложения.`;
  }
}

function callbackToast(action: "u" | "i", peer: Peer): string {
  const title = oneLine(peer.title, peer.peerId);
  const text =
    action === "u"
      ? `«${title}»: пуши снова приходят.`
      : `«${title}» снова в списке приложения.`;
  return clip(text, CALLBACK_TEXT_LIMIT);
}

interface ListView {
  text: string;
  keyboard: InlineKeyboard;
}

function renderList(peers: Peer[]): ListView {
  if (peers.length === 0) {
    return {
      text: "Нет замьюченных и исключённых чатов.",
      keyboard: InlineKeyboard.from([]),
    };
  }

  const header = "Замьюченные и исключённые чаты:";
  const shown: Peer[] = [];
  const lines: string[] = [];
  for (const peer of peers) {
    const line = `• ${oneLine(peer.title, peer.peerId)} — ${peerState(peer)}`;
    const next = [header, ...lines, line].join("\n");
    if (shown.length > 0 && next.length > LIST_TEXT_LIMIT) break;
    shown.push(peer);
    lines.push(line);
  }

  const hidden = peers.length - shown.length;
  const tail = hidden > 0 ? `\nПоказаны не все чаты (${hidden} ещё).` : "";
  return {
    text: `${header}\n${lines.join("\n")}${tail}`,
    keyboard: keyboardFor(shown),
  };
}

function keyboardFor(peers: Peer[]): InlineKeyboard {
  const rows = peers.map((peer) => {
    const action = returnAction(peer);
    const title = oneLine(peer.title, peer.peerId);
    return [
      InlineKeyboard.text(
        buttonText(action.label, title),
        listCallbackData(action.code, peer.peerId),
      ),
    ];
  });
  return InlineKeyboard.from(rows);
}

/** Excluded is the stronger lock, so that chat offers Include. Mute alone offers Unmute. */
function returnAction(peer: Peer): { label: "Unmute" | "Include"; code: "u" | "i" } {
  if (peer.excluded) return { label: "Include", code: "i" };
  return { label: "Unmute", code: "u" };
}

function peerState(peer: Peer): string {
  if (peer.excluded && peer.muted) return "исключён и заглушён";
  if (peer.excluded) return "исключён";
  return "заглушён";
}

function parseListCallback(data: string): { action: "u" | "i"; peerId: number } | null {
  const match = LIST_CALLBACK.exec(data);
  if (!match) return null;
  const action = match[1];
  if (action !== "u" && action !== "i") return null;
  const peerId = Number(match[2]);
  if (!Number.isSafeInteger(peerId)) return null;
  return { action, peerId };
}

function listCallbackData(code: "u" | "i", peerId: number): string {
  return `l${code}:${peerId}`;
}

function oneLine(title: string, peerId: number): string {
  const clean = title.replace(/\s+/g, " ").trim();
  const text = clean === "" ? String(peerId) : clean;
  return clip(text, 200);
}

function buttonText(label: "Unmute" | "Include", title: string): string {
  return clip(`${label} · ${title}`, BUTTON_TEXT_LIMIT);
}

function clip(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit - 1)}…`;
}
