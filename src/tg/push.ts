import type Database from "better-sqlite3";
import { Bot, InlineKeyboard } from "grammy";
import { getPeer, setPeerFlags } from "../db/peers.js";
import {
  addMessageTelegramId,
  getMessage,
  setMessageTelegramIds,
  type Message,
} from "../db/messages.js";
import type { StoredMediaBytes } from "../media/store.js";
import type {
  DocModel,
  GraffitiModel,
  MediaModel,
  PhotoModel,
  PollAnswer,
  PollModel,
  StickerModel,
  VideoModel,
  VoiceModel,
} from "../vk/media.js";
import { escapeHtml, formatMessage } from "./format.js";
import { pollCaption } from "./poll-caption.js";
import {
  ALBUM_MAX_ITEMS,
  PHOTO_MAX_BYTES,
  UPLOAD_MAX_BYTES,
  sendAlbum,
  sendFile,
  type FileSendApi,
  type OutboundBytes,
  type SentFile,
} from "./send-files.js";
import { withTelegramRetry } from "./telegram-retry.js";

/**
 * One VK message posted into the owner's private chat.
 * Boot passes `bot.api` and registers callbacks on the same bot that already
 * has the owner gate. This module does not read the environment and does not
 * start polling. Whether a muted or excluded peer is pushed is the caller's
 * decision; the button label follows the mute flag at send time.
 *
 * When the message row stores `media` and the caller passed `dataDir` plus
 * `readMedia`, each saved file is uploaded before the HTML post. Bytes come
 * from that reader. A VK URL is not downloaded here. Order: photo and video
 * albums (2–10), each voice, sticker / graffiti / single photo, loose video,
 * documents, then the HTML post. The keyboard is only on that post. Media
 * uploads use `disable_notification`. The post's Telegram id is the primary
 * pair; every uploaded id is also stored in `message_tg`. A missing file or a
 * refused upload leaves the document page or video player link in the post
 * and still sends the post. A poll adds its caption and one Опрос button.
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
  sendVoice?: FileSendApi["sendVoice"];
  sendAudio?: FileSendApi["sendAudio"];
  sendPhoto?: FileSendApi["sendPhoto"];
  sendVideo?: FileSendApi["sendVideo"];
  sendDocument?: FileSendApi["sendDocument"];
  sendMediaGroup?: FileSendApi["sendMediaGroup"];
}

export interface SentPush {
  message_id: number;
  chat: { id: number };
}

/**
 * Reads one stored attachment. `readMediaFile` satisfies this.
 * `messageId` is `messages.id` and `attachIndex` is the index in `messages.media`.
 */
export type PushMediaReader = (
  db: Sqlite,
  dataDir: string,
  messageId: number,
  attachIndex: number,
) => StoredMediaBytes | null;

export interface CreatePushOptions {
  ownerId: number;
  /** `https://host`, no path and no trailing slash. Open uses `{base}/?peer={id}`. */
  publicBaseUrl: string;
  db: Sqlite;
  api: PushApi;
  /**
   * Directory passed through to `readMedia`. File uploads run only when this
   * and `readMedia` are both set.
   */
  dataDir?: string;
  /** `readMediaFile` satisfies this. */
  readMedia?: PushMediaReader;
  /** Pause between Telegram send retries. Tests pass a stub. */
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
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
   * Upload stored files, then send the HTML post to the owner and store the
   * text message as `tg_chat_id` / `tg_message_id`. A refused file does not
   * cancel the post. A failed post leaves the primary pair unchanged.
   */
  send(input: PushInput): Promise<Message>;
}

const PUSH_CALLBACK = /^([mux]):(-?\d+)$/;
const SILENT = { disableNotification: true } as const;

const ANSWER_MUTE = "Чат заглушен";
const ANSWER_UNMUTE = "Звук включён";
const ANSWER_EXCLUDE = "Чат исключён";
const ANSWER_BAD = "Некорректная кнопка";
const ANSWER_MISSING = "Чат не найден";
const ANSWER_FAILED = "Не удалось обновить чат";

interface PushPiece {
  index: number;
  model: Exclude<MediaModel, PollModel>;
  stored: StoredMediaBytes | null;
}

interface ParsedColumn {
  polls: PollModel[];
  pieces: PushPiece[];
}

interface UploadContext {
  db: Sqlite;
  rowId: number;
  ownerId: number;
  api: FileSendApi;
}

export function createPush(options: CreatePushOptions): Push {
  assertSafeInteger(options.ownerId, "ownerId");
  return {
    async send(input) {
      assertSafeInteger(input.messageRowId, "messageRowId");
      assertSafeInteger(input.peerId, "peerId");
      const already = getMessage(options.db, input.messageRowId);
      if (already?.tgMessageId !== null && already?.tgMessageId !== undefined) {
        return already;
      }
      const peer = getPeer(options.db, input.peerId);
      const column = loadMediaColumn(options.db, input.messageRowId);
      const parsed = parseMediaColumn(column);
      const delivered = await deliverFiles(options, input.messageRowId, parsed);
      const formatted = formatMessage({
        peerId: input.peerId,
        title: input.title,
        senderName: input.senderName,
        text: input.text,
        attachments: [
          ...delivered.pollFragments,
          ...(input.attachments ?? []),
          ...delivered.links,
        ],
      });
      const sent = await withTelegramRetry(
        () =>
          options.api.sendMessage(options.ownerId, formatted.text, {
            parse_mode: formatted.parse_mode,
            reply_markup: pushKeyboard(
              input.peerId,
              peer?.muted ?? false,
              options.publicBaseUrl,
              input.messageRowId,
              delivered.hasPoll
                ? pollAppUrl(options.publicBaseUrl, input.peerId, input.messageRowId)
                : undefined,
            ),
          }),
        {
          ...(options.sleep ? { sleep: options.sleep } : {}),
          ...(options.log ? { log: options.log } : {}),
        },
      );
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

async function deliverFiles(
  options: CreatePushOptions,
  messageRowId: number,
  parsed: ParsedColumn,
): Promise<{ hasPoll: boolean; pollFragments: string[]; links: string[] }> {
  const sent = new Set<number>();
  const api = asFileApi(options.api);
  const dataDir = options.dataDir;
  const readMedia = options.readMedia;
  if (api && typeof dataDir === "string" && dataDir.length > 0 && readMedia) {
    attachBytes(options.db, dataDir, readMedia, messageRowId, parsed.pieces);
    await sendInOrder(
      { db: options.db, rowId: messageRowId, ownerId: options.ownerId, api },
      parsed.pieces,
      sent,
    );
  }
  return {
    hasPoll: parsed.polls.length > 0,
    pollFragments: parsed.polls.map(pollFragment),
    links: fallbackLinks(parsed.pieces, sent),
  };
}

function attachBytes(
  db: Sqlite,
  dataDir: string,
  readMedia: PushMediaReader,
  messageRowId: number,
  pieces: PushPiece[],
): void {
  for (const piece of pieces) {
    try {
      piece.stored = usableBytes(readMedia(db, dataDir, messageRowId, piece.index));
    } catch {
      piece.stored = null;
    }
  }
}

function usableBytes(value: StoredMediaBytes | null): StoredMediaBytes | null {
  if (value === null || value === undefined) return null;
  if (typeof value.contentType !== "string" || !(value.bytes instanceof Uint8Array)) return null;
  return value;
}

async function sendInOrder(
  ctx: UploadContext,
  pieces: readonly PushPiece[],
  sent: Set<number>,
): Promise<void> {
  const grouped = albumGroups(pieces.filter((piece) => isAlbumPhoto(piece) || isAlbumVideo(piece)));
  const singlePhotos = new Set(
    grouped.singles.filter((piece) => piece.model.kind === "photo").map((piece) => piece.index),
  );
  const singleVideos = new Set(
    grouped.singles.filter((piece) => piece.model.kind === "video").map((piece) => piece.index),
  );

  for (const album of grouped.albums) {
    await sendAlbumPieces(ctx, album, sent);
  }
  for (const piece of pieces) {
    if (piece.model.kind === "voice") await sendVoicePiece(ctx, piece, sent);
  }
  for (const piece of pieces) {
    if (
      piece.model.kind === "sticker" ||
      piece.model.kind === "graffiti" ||
      (piece.model.kind === "photo" && singlePhotos.has(piece.index))
    ) {
      await sendStill(ctx, piece, sent);
    }
  }
  for (const piece of pieces) {
    if (piece.model.kind === "video" && singleVideos.has(piece.index)) {
      await sendLooseVideo(ctx, piece, sent);
    }
  }
  for (const piece of pieces) {
    if (piece.model.kind === "doc") await sendDocPiece(ctx, piece, sent);
  }
}

function albumGroups(items: PushPiece[]): { albums: PushPiece[][]; singles: PushPiece[] } {
  const albums: PushPiece[][] = [];
  let rest = items;
  while (rest.length >= 2) {
    const take = Math.min(ALBUM_MAX_ITEMS, rest.length);
    albums.push(rest.slice(0, take));
    rest = rest.slice(take);
  }
  return { albums, singles: rest };
}

async function sendAlbumPieces(
  ctx: UploadContext,
  pieces: readonly PushPiece[],
  sent: Set<number>,
): Promise<void> {
  try {
    const results = await sendAlbum(
      ctx.api,
      ctx.ownerId,
      pieces.map(albumPayload),
      SILENT,
    );
    if (!Array.isArray(results) || results.length === 0) return;
    for (const result of results) remember(ctx, result);
    for (const piece of pieces) sent.add(piece.index);
  } catch {
    return;
  }
}

async function sendVoicePiece(
  ctx: UploadContext,
  piece: PushPiece,
  sent: Set<number>,
): Promise<void> {
  if (piece.model.kind !== "voice") return;
  const stored = piece.stored;
  if (!fitsUpload(stored)) return;
  if (isLottie(stored)) return;
  const voice: OutboundBytes = {
    kind: "voice",
    bytes: stored.bytes,
    filename: isOgg(stored.contentType) ? "voice.ogg" : "voice.mp3",
  };
  applyVoiceFields(voice, piece.model);
  try {
    const result = await sendFile(ctx.api, ctx.ownerId, voice, SILENT);
    remember(ctx, result);
    sent.add(piece.index);
    return;
  } catch {
    // The voice method was refused. One audio upload uses the same bytes.
  }
  const audio: OutboundBytes = {
    kind: "audio",
    bytes: stored.bytes,
    filename: "audio.mp3",
  };
  applyVoiceFields(audio, piece.model);
  await trySend(ctx, piece.index, audio, sent);
}

function applyVoiceFields(payload: OutboundBytes, model: VoiceModel): void {
  if (typeof model.transcript === "string" && model.transcript.length > 0) {
    payload.caption = model.transcript;
  }
  const duration = readDuration(model.duration);
  if (duration !== undefined) payload.duration = duration;
}

async function sendStill(
  ctx: UploadContext,
  piece: PushPiece,
  sent: Set<number>,
): Promise<void> {
  const stored = piece.stored;
  if (stored === null || isPlaylist(stored) || isLottie(stored)) return;
  if (piece.model.kind === "sticker") {
    if (stored.bytes.byteLength <= PHOTO_MAX_BYTES) {
      await trySend(
        ctx,
        piece.index,
        { kind: "photo", bytes: stored.bytes, filename: "sticker.png" },
        sent,
      );
    } else if (stored.bytes.byteLength <= UPLOAD_MAX_BYTES) {
      await trySend(
        ctx,
        piece.index,
        { kind: "document", bytes: stored.bytes, filename: "sticker.png" },
        sent,
      );
    }
    return;
  }
  if (piece.model.kind !== "photo" && piece.model.kind !== "graffiti") return;
  if (stored.bytes.byteLength > PHOTO_MAX_BYTES) return;
  const filename = piece.model.kind === "graffiti" ? "graffiti.png" : "photo.jpg";
  await trySend(ctx, piece.index, { kind: "photo", bytes: stored.bytes, filename }, sent);
}

async function sendLooseVideo(
  ctx: UploadContext,
  piece: PushPiece,
  sent: Set<number>,
): Promise<void> {
  if (piece.model.kind !== "video") return;
  const stored = piece.stored;
  if (!fitsUpload(stored)) return;
  const payload: OutboundBytes = {
    kind: "video",
    bytes: stored.bytes,
    filename: "video.mp4",
  };
  const duration = readDuration(piece.model.duration);
  if (duration !== undefined) payload.duration = duration;
  await trySend(ctx, piece.index, payload, sent);
}

async function sendDocPiece(
  ctx: UploadContext,
  piece: PushPiece,
  sent: Set<number>,
): Promise<void> {
  if (piece.model.kind !== "doc") return;
  const stored = piece.stored;
  if (!fitsUpload(stored)) return;
  const payload: OutboundBytes = { kind: "document", bytes: stored.bytes };
  const filename = oneLine(piece.model.title);
  if (filename !== undefined) payload.filename = filename;
  await trySend(ctx, piece.index, payload, sent);
}

async function trySend(
  ctx: UploadContext,
  index: number,
  file: OutboundBytes,
  sent: Set<number>,
): Promise<void> {
  try {
    const result = await sendFile(ctx.api, ctx.ownerId, file, SILENT);
    remember(ctx, result);
    sent.add(index);
  } catch {
    return;
  }
}

function remember(ctx: UploadContext, sentFile: SentFile): void {
  if (!Number.isSafeInteger(sentFile.chat.id) || !Number.isSafeInteger(sentFile.message_id)) return;
  try {
    addMessageTelegramId(ctx.db, ctx.rowId, sentFile.chat.id, sentFile.message_id);
  } catch {
    return;
  }
}

function albumPayload(piece: PushPiece): OutboundBytes {
  if (piece.stored === null) throw new TypeError("album file is missing");
  if (piece.model.kind === "video") {
    const payload: OutboundBytes = {
      kind: "video",
      bytes: piece.stored.bytes,
      filename: "video.mp4",
    };
    const duration = readDuration(piece.model.duration);
    if (duration !== undefined) payload.duration = duration;
    return payload;
  }
  return { kind: "photo", bytes: piece.stored.bytes, filename: "photo.jpg" };
}

function isAlbumPhoto(piece: PushPiece): boolean {
  const stored = piece.stored;
  if (piece.model.kind !== "photo" || stored === null) return false;
  if (isPlaylist(stored) || isLottie(stored)) return false;
  return stored.bytes.byteLength <= PHOTO_MAX_BYTES;
}

function isAlbumVideo(piece: PushPiece): boolean {
  return piece.model.kind === "video" && fitsUpload(piece.stored);
}

function fitsUpload(stored: StoredMediaBytes | null): stored is StoredMediaBytes {
  return stored !== null && !isPlaylist(stored) && stored.bytes.byteLength <= UPLOAD_MAX_BYTES;
}

function fallbackLinks(pieces: readonly PushPiece[], sent: ReadonlySet<number>): string[] {
  const links: string[] = [];
  for (const piece of pieces) {
    if (sent.has(piece.index)) continue;
    if (piece.model.kind === "doc") links.push(docLink(piece.model));
    if (piece.model.kind === "video") {
      const url = pageUrl(piece.model.playerUrl);
      if (url) links.push(videoLink(url, piece.model.title));
    }
  }
  return links;
}

function pollFragment(poll: PollModel): string {
  return pollCaption({
    question: typeof poll.question === "string" ? poll.question : "",
    votes: typeof poll.votes === "number" && Number.isFinite(poll.votes) ? poll.votes : 0,
    answers: (poll.answers ?? []).map((answer) => ({ text: answer.text, votes: answer.votes })),
  });
}

function docLink(model: DocModel): string {
  const text = oneLine(model.title) ?? "файл";
  return linkFragment("файл", `https://vk.ru/doc${model.ownerId}_${model.id}`, text);
}

function videoLink(url: string, title: string | undefined): string {
  return linkFragment("видео", url, oneLine(title) ?? "видео");
}

function linkFragment(label: string, url: string, text: string): string {
  return `${label}: <a href="${escapeAttr(url)}">${escapeHtml(text)}</a>`;
}

function pageUrl(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!/^https?:\/\/\S+$/i.test(trimmed)) return undefined;
  if (trimmed.includes("<") || trimmed.includes(">") || trimmed.includes('"')) return undefined;
  for (let index = 0; index < trimmed.length; index += 1) {
    if (trimmed.charCodeAt(index) < 32) return undefined;
  }
  const lower = trimmed.toLowerCase();
  if (lower.includes(".m3u8") || lower.includes(".mpd") || lower.includes("mpegurl")) {
    return undefined;
  }
  return trimmed;
}

function loadMediaColumn(db: Sqlite, messageRowId: number): string | null {
  const row = db
    .prepare<[number], { media: string | null }>("SELECT media FROM messages WHERE id = ?")
    .get(messageRowId);
  return row?.media ?? null;
}

function parseMediaColumn(raw: string | null): ParsedColumn {
  const polls: PollModel[] = [];
  const pieces: PushPiece[] = [];
  if (raw === null) return { polls, pieces };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { polls, pieces };
  }
  if (!Array.isArray(parsed)) return { polls, pieces };
  for (let index = 0; index < parsed.length; index += 1) {
    const model = readModel(parsed[index]);
    if (!model) continue;
    if (model.kind === "poll") polls.push(model);
    else pieces.push({ index, model, stored: null });
  }
  return { polls, pieces };
}

function readModel(value: unknown): MediaModel | null {
  if (!isRecord(value) || typeof value.kind !== "string") return null;
  switch (value.kind) {
    case "voice":
      return readVoice(value);
    case "photo":
      return readPhoto(value);
    case "video":
      return readVideo(value);
    case "sticker":
      return readSticker(value);
    case "graffiti":
      return readGraffiti(value);
    case "doc":
      return readDoc(value);
    case "poll":
      return readPoll(value);
    default:
      return null;
  }
}

function readVoice(record: Record<string, unknown>): VoiceModel | null {
  const ownerId = readInt(record.ownerId);
  const id = readInt(record.id);
  if (ownerId === undefined || id === undefined) return null;
  const model: VoiceModel = { kind: "voice", ownerId, id };
  const duration = readDuration(record.duration);
  if (duration !== undefined) model.duration = duration;
  if (typeof record.transcript === "string" && record.transcript.length > 0) {
    model.transcript = record.transcript;
  }
  return model;
}

function readPhoto(record: Record<string, unknown>): PhotoModel | null {
  const ownerId = readInt(record.ownerId);
  const id = readInt(record.id);
  if (ownerId === undefined || id === undefined) return null;
  return { kind: "photo", ownerId, id };
}

function readVideo(record: Record<string, unknown>): VideoModel | null {
  const ownerId = readInt(record.ownerId);
  const id = readInt(record.id);
  if (ownerId === undefined || id === undefined) return null;
  if (record.shape !== "video" && record.shape !== "video_message") return null;
  const model: VideoModel = { kind: "video", ownerId, id, shape: record.shape };
  const duration = readDuration(record.duration);
  if (duration !== undefined) model.duration = duration;
  const title = oneLine(typeof record.title === "string" ? record.title : undefined);
  if (title !== undefined) model.title = title;
  if (typeof record.playerUrl === "string" && record.playerUrl.length > 0) {
    model.playerUrl = record.playerUrl;
  }
  return model;
}

function readSticker(record: Record<string, unknown>): StickerModel | null {
  const stickerId = readInt(record.stickerId);
  if (stickerId === undefined) return null;
  const model: StickerModel = { kind: "sticker", stickerId };
  const productId = readInt(record.productId);
  if (productId !== undefined) model.productId = productId;
  return model;
}

function readGraffiti(record: Record<string, unknown>): GraffitiModel | null {
  const ownerId = readInt(record.ownerId);
  const id = readInt(record.id);
  if (ownerId === undefined || id === undefined) return null;
  return { kind: "graffiti", ownerId, id };
}

function readDoc(record: Record<string, unknown>): DocModel | null {
  const ownerId = readInt(record.ownerId);
  const id = readInt(record.id);
  if (ownerId === undefined || id === undefined) return null;
  const model: DocModel = { kind: "doc", ownerId, id };
  const title = oneLine(typeof record.title === "string" ? record.title : undefined);
  if (title !== undefined) model.title = title;
  const size = readInt(record.size);
  if (size !== undefined && size >= 0) model.size = size;
  if (typeof record.ext === "string" && record.ext.length > 0 && record.ext.length <= 32) {
    model.ext = record.ext;
  }
  return model;
}

function readPoll(record: Record<string, unknown>): PollModel | null {
  const pollId = readInt(record.pollId);
  if (pollId === undefined) return null;
  const model: PollModel = {
    kind: "poll",
    ownerId: readInt(record.ownerId) ?? 0,
    pollId,
  };
  if (typeof record.question === "string") model.question = record.question;
  if (typeof record.votes === "number" && Number.isFinite(record.votes)) model.votes = record.votes;
  const answers = readAnswers(record.answers);
  if (answers.length > 0) model.answers = answers;
  return model;
}

function readAnswers(value: unknown): PollAnswer[] {
  if (!Array.isArray(value)) return [];
  const answers: PollAnswer[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.text !== "string") continue;
    const votes = typeof item.votes === "number" && Number.isFinite(item.votes) ? item.votes : 0;
    const rate = typeof item.rate === "number" && Number.isFinite(item.rate) ? item.rate : 0;
    answers.push({ id: readInt(item.id) ?? 0, text: item.text, votes, rate });
  }
  return answers;
}

/**
 * The same object the caller passed, so grammY methods keep their receiver.
 * A text-only stub has no file methods and uploads are skipped.
 */
function asFileApi(api: PushApi): FileSendApi | null {
  if (
    typeof api.sendVoice !== "function" ||
    typeof api.sendAudio !== "function" ||
    typeof api.sendPhoto !== "function" ||
    typeof api.sendVideo !== "function" ||
    typeof api.sendDocument !== "function" ||
    typeof api.sendMediaGroup !== "function"
  ) {
    return null;
  }
  return api as FileSendApi;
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
  pollUrl?: string,
): InlineKeyboard {
  const label = muted ? "Unmute" : "Mute";
  const data = muted ? `u:${peerId}` : `m:${peerId}`;
  const keyboard = new InlineKeyboard()
    .text(label, data)
    .text("Exclude", `x:${peerId}`)
    .webApp("Open", openAppUrl(publicBaseUrl, peerId));
  if (pollUrl !== undefined) keyboard.webApp("Опрос", pollUrl);
  // `s:<peerId>:<rowId>` stays under Telegram's 64-byte callback_data cap
  // for peer 2000000125 and a safe-integer row id (at most 16 digits).
  keyboard.row().text("Сводка", `s:${peerId}:${messageRowId}`);
  return keyboard;
}

function openAppUrl(publicBaseUrl: string, peerId: number): string {
  return `${siteBase(publicBaseUrl)}/?peer=${peerId}`;
}

function pollAppUrl(publicBaseUrl: string, peerId: number, messageRowId: number): string {
  return `${siteBase(publicBaseUrl)}/?peer=${peerId}&msg=${messageRowId}`;
}

function siteBase(publicBaseUrl: string): string {
  return publicBaseUrl.replace(/\/+$/, "");
}

function isOgg(contentType: string): boolean {
  return contentType.toLowerCase().includes("ogg");
}

function isPlaylist(stored: StoredMediaBytes): boolean {
  const type = stored.contentType.toLowerCase();
  if (
    type.includes("mpegurl") ||
    type.includes("m3u8") ||
    type.includes("dash") ||
    type.includes(".mpd")
  ) {
    return true;
  }
  const head = Buffer.from(stored.bytes.subarray(0, 16)).toString("utf8");
  return head.startsWith("#EXTM3U");
}

function isLottie(stored: StoredMediaBytes): boolean {
  const type = stored.contentType.toLowerCase();
  if (type.includes("json") || type.includes("lottie")) return true;
  if (type.startsWith("image/")) return false;
  const head = Buffer.from(stored.bytes.subarray(0, 64)).toString("utf8").trimStart();
  return head.startsWith("{") || head.startsWith("[");
}

function oneLine(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const collapsed = value.replace(/\s+/g, " ").trim();
  return collapsed.length > 0 ? collapsed : undefined;
}

function escapeAttr(value: string): string {
  return escapeHtml(value).replaceAll('"', "&quot;");
}

function readInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) return undefined;
  return value;
}

function readDuration(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return undefined;
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertSafeInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value)) {
    throw new TypeError(`${name} must be a safe integer`);
  }
}
