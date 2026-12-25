import type Database from "better-sqlite3";
import { recordPeerActivity } from "./peers.js";

/**
 * Message history. INSERT OR IGNORE on (peer_id, vk_message_id) makes a
 * long-poll echo and a history backfill idempotent: the second write does
 * not change the row and does not move the peer preview.
 *
 * `media` is JSON text. It is stored and read exactly as given. This module
 * does not write `media_files`. The columns `tg_chat_id` and `tg_message_id`
 * stay the primary Telegram pair. Further ids for the same row go in
 * `message_tg`, which reply lookup checks before those columns.
 */

type Sqlite = Database.Database;

/** Mini App history page size. */
export const MESSAGE_PAGE_SIZE = 40;

export type MessageDirection = "in" | "out";

export interface Message {
  id: number;
  peerId: number;
  vkMessageId: number;
  direction: MessageDirection;
  senderVkId: number | null;
  senderName: string | null;
  body: string;
  extra: string | null;
  /** JSON text from `messages.media`, or null when the row has none. */
  media: string | null;
  createdAt: number;
  tgChatId: number | null;
  tgMessageId: number | null;
  randomId: number | null;
}

export interface NewMessage {
  peerId: number;
  vkMessageId: number;
  direction: MessageDirection;
  senderVkId?: number | null;
  senderName?: string | null;
  body: string;
  extra?: string | null;
  /** JSON text stored as given. Omit it to leave the column null. */
  media?: string | null;
  createdAt: number;
  tgChatId?: number | null;
  tgMessageId?: number | null;
  randomId?: number | null;
}

export interface InsertMessageResult {
  /** False when this peer already has this vk message id. */
  inserted: boolean;
  message: Message;
}

/** How far back undelivered inbound retry looks. */
export const UNDELIVERED_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;

export interface ListUndeliveredInboundOptions {
  /** Unix seconds. Rows with `created_at` strictly older than this are omitted. */
  since: number;
  /** Defaults to 50. */
  limit?: number;
}

export interface ListMessagesOptions {
  /**
   * Row id already shown to the reader. The page is strictly older than that
   * row (by created_at, then id). Omit it for the newest page.
   */
  before?: number;
  /** Defaults to MESSAGE_PAGE_SIZE. */
  limit?: number;
}

interface MessageRow {
  id: number;
  peer_id: number;
  vk_message_id: number;
  direction: string;
  sender_vk_id: number | null;
  sender_name: string | null;
  body: string;
  extra: string | null;
  media: string | null;
  created_at: number;
  tg_chat_id: number | null;
  tg_message_id: number | null;
  random_id: number | null;
}

const SELECT_MESSAGE =
  "SELECT id, peer_id, vk_message_id, direction, sender_vk_id, sender_name, body, extra, media, created_at, tg_chat_id, tg_message_id, random_id FROM messages";

const PAGE_SQL = `${SELECT_MESSAGE}
  WHERE peer_id = ?
    AND (
      ? IS NULL
      OR created_at < ?
      OR (created_at = ? AND id < ?)
    )
  ORDER BY created_at DESC, id DESC
  LIMIT ?`;

/**
 * Insert a message, or keep the existing row when the vk id repeats.
 * A new row moves last_text and last_at forward when created_at is newer.
 * The peer must already exist.
 * `now` is the peer updated_at used when the preview moves.
 * `media` is written on the first insert and left untouched when the vk id repeats.
 */
export function insertMessage(
  db: Sqlite,
  input: NewMessage,
  now?: number,
): InsertMessageResult {
  const message = normalizeNewMessage(input);
  if (now !== undefined) assertSafeInteger(now, "now");

  const run = db.transaction((row: NewMessage): InsertMessageResult => {
    const result = db
      .prepare(
        `INSERT OR IGNORE INTO messages (
           peer_id, vk_message_id, direction, sender_vk_id, sender_name,
           body, extra, media, created_at, tg_chat_id, tg_message_id, random_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.peerId,
        row.vkMessageId,
        row.direction,
        row.senderVkId ?? null,
        row.senderName ?? null,
        row.body,
        row.extra ?? null,
        row.media ?? null,
        row.createdAt,
        row.tgChatId ?? null,
        row.tgMessageId ?? null,
        row.randomId ?? null,
      );

    if (result.changes === 0) {
      const existing = findByVk(db, row.peerId, row.vkMessageId);
      if (!existing) throw new Error("duplicate message row is missing");
      return { inserted: false, message: existing };
    }

    recordPeerActivity(db, row.peerId, row.body, row.createdAt, now);
    const stored = getMessage(db, insertedId(result.lastInsertRowid));
    if (!stored) throw new Error("inserted message is missing");
    return { inserted: true, message: stored };
  });

  return run(message);
}

/**
 * The reply map: peer and vk id for a Telegram message the bridge posted.
 * `message_tg` wins when the pair is there. Otherwise the columns on the
 * message row still match rows written before that table was filled.
 */
export function findMessageByTelegram(
  db: Sqlite,
  tgChatId: number,
  tgMessageId: number,
): Message | null {
  assertSafeInteger(tgChatId, "tgChatId");
  assertSafeInteger(tgMessageId, "tgMessageId");
  const linked = db
    .prepare<[number, number], MessageRow>(
      `${SELECT_MESSAGE} WHERE id = (
         SELECT message_id FROM message_tg
         WHERE tg_chat_id = ? AND tg_message_id = ?
       )`,
    )
    .get(tgChatId, tgMessageId);
  if (linked) return mapMessage(linked);
  const row = db
    .prepare<[number, number], MessageRow>(
      `${SELECT_MESSAGE} WHERE tg_chat_id = ? AND tg_message_id = ?`,
    )
    .get(tgChatId, tgMessageId);
  return row ? mapMessage(row) : null;
}

/**
 * One history page, oldest message first.
 * The newest page is at most 40 rows. Pass the id of the oldest row the
 * reader already has as `before` to load the previous page.
 */
export function listMessages(
  db: Sqlite,
  peerId: number,
  options: ListMessagesOptions = {},
): Message[] {
  assertSafeInteger(peerId, "peerId");
  const limit = options.limit ?? MESSAGE_PAGE_SIZE;
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new TypeError("limit must be a non-negative integer");
  }

  let beforeId: number | null = null;
  let beforeCreatedAt: number | null = null;
  if (options.before !== undefined) {
    assertSafeInteger(options.before, "before");
    const cursor = getMessage(db, options.before);
    if (!cursor || cursor.peerId !== peerId) return [];
    beforeId = cursor.id;
    beforeCreatedAt = cursor.createdAt;
  }

  const rows = db
    .prepare<
      [number, number | null, number | null, number | null, number | null, number],
      MessageRow
    >(PAGE_SQL)
    .all(peerId, beforeId, beforeCreatedAt, beforeCreatedAt, beforeId, limit);

  return rows.reverse().map(mapMessage);
}

/** One stored row, or null when `id` is missing. */
export function getMessage(db: Sqlite, id: number): Message | null {
  assertSafeInteger(id, "id");
  const row = db.prepare<[number], MessageRow>(`${SELECT_MESSAGE} WHERE id = ?`).get(id);
  return row ? mapMessage(row) : null;
}

/**
 * Incoming rows that never received a Telegram id. Muted and excluded peers
 * are omitted. Oldest first so a retry keeps conversation order.
 */
export function listUndeliveredInbound(
  db: Sqlite,
  options: ListUndeliveredInboundOptions,
): Message[] {
  assertSafeInteger(options.since, "since");
  const limit = options.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new TypeError("limit must be a non-negative integer");
  }
  const rows = db
    .prepare<[number, number], MessageRow>(
      `${SELECT_MESSAGE}
       WHERE direction = 'in'
         AND tg_message_id IS NULL
         AND created_at >= ?
         AND peer_id IN (SELECT peer_id FROM peers WHERE muted = 0 AND excluded = 0)
       ORDER BY created_at ASC, id ASC
       LIMIT ?`,
    )
    .all(options.since, limit);
  return rows.map(mapMessage);
}

/**
 * Write the Telegram ids after a push or an owner reply.
 * The columns stay the primary pair. The same pair is inserted into
 * `message_tg`. A later call with a new pair updates the columns and adds
 * that pair; earlier `message_tg` rows stay. Returns null when the row
 * does not exist.
 */
export function setMessageTelegramIds(
  db: Sqlite,
  id: number,
  tgChatId: number,
  tgMessageId: number,
): Message | null {
  assertSafeInteger(id, "id");
  assertSafeInteger(tgChatId, "tgChatId");
  assertSafeInteger(tgMessageId, "tgMessageId");
  const run = db.transaction((): Message | null => {
    if (!getMessage(db, id)) return null;
    db.prepare("UPDATE messages SET tg_chat_id = ?, tg_message_id = ? WHERE id = ?").run(
      tgChatId,
      tgMessageId,
      id,
    );
    insertMessageTg(db, id, tgChatId, tgMessageId);
    const message = getMessage(db, id);
    if (!message) throw new Error(`message ${id} is missing`);
    return message;
  });
  return run();
}

/**
 * Record another Telegram message id for this row in `message_tg`.
 * The primary pair on the message columns is left as it is.
 * Returns null when the row does not exist. The same pair on this row
 * is kept once. A pair already stored for another row raises the
 * primary-key constraint.
 */
export function addMessageTelegramId(
  db: Sqlite,
  id: number,
  tgChatId: number,
  tgMessageId: number,
): Message | null {
  assertSafeInteger(id, "id");
  assertSafeInteger(tgChatId, "tgChatId");
  assertSafeInteger(tgMessageId, "tgMessageId");
  const run = db.transaction((): Message | null => {
    const existing = getMessage(db, id);
    if (!existing) return null;
    insertMessageTg(db, id, tgChatId, tgMessageId);
    return existing;
  });
  return run();
}

/**
 * Replace the media JSON of one message. The string is stored as given.
 * Returns null when the row does not exist.
 */
export function updateMessageMedia(db: Sqlite, id: number, media: string): Message | null {
  assertSafeInteger(id, "id");
  if (typeof media !== "string") throw new TypeError("media must be a string");
  const existing = getMessage(db, id);
  if (!existing) return null;
  db.prepare("UPDATE messages SET media = ? WHERE id = ?").run(media, id);
  const message = getMessage(db, id);
  if (!message) throw new Error(`message ${id} is missing`);
  return message;
}

/**
 * Link a Telegram pair to a message. The same pair on the same row is a no-op.
 * A pair already stored for a different row fails the primary key.
 */
function insertMessageTg(db: Sqlite, messageId: number, tgChatId: number, tgMessageId: number): void {
  const existing = db
    .prepare<[number, number], { message_id: number }>(
      "SELECT message_id FROM message_tg WHERE tg_chat_id = ? AND tg_message_id = ?",
    )
    .get(tgChatId, tgMessageId);
  if (existing?.message_id === messageId) return;
  db.prepare(
    "INSERT INTO message_tg (tg_chat_id, tg_message_id, message_id) VALUES (?, ?, ?)",
  ).run(tgChatId, tgMessageId, messageId);
}

function findByVk(db: Sqlite, peerId: number, vkMessageId: number): Message | null {
  const row = db
    .prepare<[number, number], MessageRow>(
      `${SELECT_MESSAGE} WHERE peer_id = ? AND vk_message_id = ?`,
    )
    .get(peerId, vkMessageId);
  return row ? mapMessage(row) : null;
}

function normalizeNewMessage(input: NewMessage): NewMessage {
  assertSafeInteger(input.peerId, "peerId");
  assertSafeInteger(input.vkMessageId, "vkMessageId");
  assertSafeInteger(input.createdAt, "createdAt");
  if (input.direction !== "in" && input.direction !== "out") {
    throw new TypeError("direction must be in or out");
  }
  if (typeof input.body !== "string") throw new TypeError("body must be a string");
  return {
    peerId: input.peerId,
    vkMessageId: input.vkMessageId,
    direction: input.direction,
    senderVkId: nullableInt(input.senderVkId, "senderVkId"),
    senderName: nullableString(input.senderName, "senderName"),
    body: input.body,
    extra: nullableString(input.extra, "extra"),
    media: nullableString(input.media, "media"),
    createdAt: input.createdAt,
    tgChatId: nullableInt(input.tgChatId, "tgChatId"),
    tgMessageId: nullableInt(input.tgMessageId, "tgMessageId"),
    randomId: nullableInt(input.randomId, "randomId"),
  };
}

function nullableInt(value: number | null | undefined, name: string): number | null {
  if (value === undefined || value === null) return null;
  assertSafeInteger(value, name);
  return value;
}

function nullableString(value: string | null | undefined, name: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new TypeError(`${name} must be a string`);
  return value;
}

function mapMessage(row: MessageRow): Message {
  return {
    id: row.id,
    peerId: row.peer_id,
    vkMessageId: row.vk_message_id,
    direction: asDirection(row.direction),
    senderVkId: row.sender_vk_id,
    senderName: row.sender_name,
    body: row.body,
    extra: row.extra,
    media: row.media,
    createdAt: row.created_at,
    tgChatId: row.tg_chat_id,
    tgMessageId: row.tg_message_id,
    randomId: row.random_id,
  };
}

function asDirection(value: string): MessageDirection {
  if (value === "in" || value === "out") return value;
  throw new Error(`unknown direction ${value}`);
}

function insertedId(value: number | bigint): number {
  const id = typeof value === "bigint" ? Number(value) : value;
  if (!Number.isSafeInteger(id)) throw new Error("inserted row id is not a safe integer");
  return id;
}

function assertSafeInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value)) {
    throw new TypeError(`${name} must be a safe integer`);
  }
}
