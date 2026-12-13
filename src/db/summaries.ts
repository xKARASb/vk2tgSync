import type Database from "better-sqlite3";
import type { Message, MessageDirection } from "./messages.js";

/**
 * Peer message windows, the peer_reads cursor, and the summaries cache.
 *
 * No network, no model call, and no `process.env`. Times are Unix seconds
 * passed in by the caller. This module does not write an owner-facing sentence.
 *
 * Boundaries are messages.id, not vk message ids. A window is one peer, both
 * directions, oldest first. At most SUMMARY_WINDOW_CAP rows come back, the
 * newest ones. truncated is true when older rows of that window were left out.
 * An empty window has no rows and null start and end ids.
 *
 * Exported functions summarize calls later:
 * - loadSinceWindow(db, peerId, messageId)
 * - loadLastWindow(db, peerId, limit) — throws InvalidSummaryLimitError
 * - loadHoursWindow(db, peerId, hours, now)
 * - loadUnreadWindow(db, peerId, now) — adds cursorMissing; does not move the cursor
 * - readSummary(db, key) — the body, or null unless peer, model, and both ids match
 * - writeSummary(db, key, body, createdAt) — refuses an empty body
 * - readPeerRead(db, peerId)
 * - setPeerRead(db, peerId, messageId, updatedAt) — the only write to peer_reads
 */

type Sqlite = Database.Database;

/** Newest rows kept from any window. last N cannot ask for more than this. */
export const SUMMARY_WINDOW_CAP = 500;

/** Hours used when unread has no peer_reads row. Not the whole history. */
export const UNREAD_FALLBACK_HOURS = 24;

const SECONDS_PER_HOUR = 3600;

export interface SummaryWindow {
  messages: Message[];
  /** True when the window had more than SUMMARY_WINDOW_CAP rows and older ones were dropped. */
  truncated: boolean;
  /** messages.id of the oldest returned row. Null when the window is empty. */
  startMessageId: number | null;
  /** messages.id of the newest returned row. Null when the window is empty. */
  endMessageId: number | null;
}

export interface UnreadSummaryWindow extends SummaryWindow {
  /**
   * True when this peer had no peer_reads row.
   * The messages are then the last UNREAD_FALLBACK_HOURS hours.
   */
  cursorMissing: boolean;
}

/** Cache key. Window mode is not part of it. */
export interface SummaryCacheKey {
  peerId: number;
  model: string;
  startMessageId: number;
  endMessageId: number;
}

export interface PeerRead {
  peerId: number;
  messageId: number;
  updatedAt: number;
}

/**
 * limit was not an integer from 1 to SUMMARY_WINDOW_CAP.
 * Callers map kind to HTTP 400. This text is not for the owner.
 */
export class InvalidSummaryLimitError extends Error {
  readonly kind = "invalid_limit" as const;

  constructor() {
    super(`summary limit must be an integer from 1 to ${SUMMARY_WINDOW_CAP}`);
    this.name = "InvalidSummaryLimitError";
  }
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

interface PeerReadRow {
  peer_id: number;
  message_id: number;
  updated_at: number;
}

const SELECT_MESSAGE =
  "SELECT id, peer_id, vk_message_id, direction, sender_vk_id, sender_name, body, extra, media, created_at, tg_chat_id, tg_message_id, random_id FROM messages";

const NEWEST_FIRST = "ORDER BY created_at DESC, id DESC";

const LAST_SQL = `${SELECT_MESSAGE}
  WHERE peer_id = ?
  ${NEWEST_FIRST}
  LIMIT ?`;

const SINCE_SQL = `${SELECT_MESSAGE}
  WHERE peer_id = ?
    AND (created_at > ? OR (created_at = ? AND id >= ?))
  ${NEWEST_FIRST}
  LIMIT ?`;

const HOURS_SQL = `${SELECT_MESSAGE}
  WHERE peer_id = ?
    AND created_at >= ?
  ${NEWEST_FIRST}
  LIMIT ?`;

const UNREAD_SQL = `${SELECT_MESSAGE}
  WHERE peer_id = ?
    AND (created_at > ? OR (created_at = ? AND id > ?))
  ${NEWEST_FIRST}
  LIMIT ?`;

/**
 * The given message and every newer row in this peer.
 * Newer means a later created_at, or the same created_at and a greater id.
 * An id from another peer, or an id that is not in the table, is an empty window.
 */
export function loadSinceWindow(db: Sqlite, peerId: number, messageId: number): SummaryWindow {
  assertSafeInteger(peerId, "peerId");
  assertSafeInteger(messageId, "messageId");
  const anchor = findMessage(db, messageId);
  if (!anchor || anchor.peerId !== peerId) return emptyWindow();
  return selectNewest(
    db,
    SINCE_SQL,
    [peerId, anchor.createdAt, anchor.createdAt, anchor.id],
    SUMMARY_WINDOW_CAP,
    true,
  );
}

/**
 * The limit newest rows of this peer.
 * limit is an integer from 1 to SUMMARY_WINDOW_CAP. The default of 50 belongs to the caller.
 * Throws InvalidSummaryLimitError otherwise.
 */
export function loadLastWindow(db: Sqlite, peerId: number, limit: number): SummaryWindow {
  assertSafeInteger(peerId, "peerId");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > SUMMARY_WINDOW_CAP) {
    throw new InvalidSummaryLimitError();
  }
  return selectNewest(db, LAST_SQL, [peerId], limit, false);
}

/**
 * Rows whose created_at is not older than hours before now.
 * now and created_at are Unix seconds. hours is a positive integer.
 * Does not read the wall clock.
 */
export function loadHoursWindow(
  db: Sqlite,
  peerId: number,
  hours: number,
  now: number,
): SummaryWindow {
  assertSafeInteger(peerId, "peerId");
  const cutoff = hourCutoff(now, hours);
  return selectNewest(db, HOURS_SQL, [peerId, cutoff], SUMMARY_WINDOW_CAP, true);
}

/**
 * Rows strictly newer than this peer's peer_reads cursor.
 * No cursor: the last UNREAD_FALLBACK_HOURS hours and cursorMissing true,
 * not the whole history. Does not move the cursor.
 */
export function loadUnreadWindow(db: Sqlite, peerId: number, now: number): UnreadSummaryWindow {
  assertSafeInteger(peerId, "peerId");
  assertSafeInteger(now, "now");
  const cursor = readPeerRead(db, peerId);
  if (!cursor) {
    const window = loadHoursWindow(db, peerId, UNREAD_FALLBACK_HOURS, now);
    return { ...window, cursorMissing: true };
  }
  const anchor = findMessage(db, cursor.messageId);
  if (!anchor || anchor.peerId !== peerId) {
    throw new Error("peer read cursor does not point at a message in this peer");
  }
  const window = selectNewest(
    db,
    UNREAD_SQL,
    [peerId, anchor.createdAt, anchor.createdAt, anchor.id],
    SUMMARY_WINDOW_CAP,
    true,
  );
  return { ...window, cursorMissing: false };
}

/**
 * Cached summary body for this peer, model, and boundary ids.
 * Any other key is null. Window mode is not part of the key.
 */
export function readSummary(db: Sqlite, key: SummaryCacheKey): string | null {
  assertCacheKey(key);
  const row = db
    .prepare<[number, string, number, number], { body: string }>(
      `SELECT body FROM summaries
       WHERE peer_id = ? AND model = ? AND start_message_id = ? AND end_message_id = ?`,
    )
    .get(key.peerId, key.model, key.startMessageId, key.endMessageId);
  if (!row) return null;
  if (typeof row.body !== "string") throw new TypeError("summary body is not text");
  return row.body;
}

/**
 * Store a summary body and createdAt for this key.
 * Refuses an empty body and does not insert it. createdAt is the caller's clock.
 * A later write of the same key replaces the body and createdAt.
 * The peer must already exist.
 */
export function writeSummary(
  db: Sqlite,
  key: SummaryCacheKey,
  body: string,
  createdAt: number,
): void {
  assertCacheKey(key);
  if (typeof body !== "string" || body.length === 0) {
    throw new TypeError("summary body must be a non-empty string");
  }
  assertSafeInteger(createdAt, "createdAt");
  db.prepare(
    `INSERT INTO summaries (
       peer_id, model, start_message_id, end_message_id, body, created_at
     ) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (peer_id, model, start_message_id, end_message_id) DO UPDATE SET
       body = excluded.body,
       created_at = excluded.created_at`,
  ).run(
    key.peerId,
    key.model,
    key.startMessageId,
    key.endMessageId,
    body,
    createdAt,
  );
}

/** The peer_reads row, or null when this peer has no cursor. */
export function readPeerRead(db: Sqlite, peerId: number): PeerRead | null {
  assertSafeInteger(peerId, "peerId");
  const row = db
    .prepare<[number], PeerReadRow>(
      "SELECT peer_id, message_id, updated_at FROM peer_reads WHERE peer_id = ?",
    )
    .get(peerId);
  if (!row) return null;
  return {
    peerId: row.peer_id,
    messageId: row.message_id,
    updatedAt: row.updated_at,
  };
}

/**
 * Move this peer's cursor to messageId at updatedAt.
 * The only function that writes peer_reads. Window loads do not call it.
 * The peer must already exist (foreign key), and messageId must be a message in that peer.
 */
export function setPeerRead(
  db: Sqlite,
  peerId: number,
  messageId: number,
  updatedAt: number,
): PeerRead {
  assertSafeInteger(peerId, "peerId");
  assertSafeInteger(messageId, "messageId");
  assertSafeInteger(updatedAt, "updatedAt");

  const run = db.transaction((): PeerRead => {
    const anchor = findMessage(db, messageId);
    if (!anchor || anchor.peerId !== peerId) {
      throw new TypeError("messageId must be a message in this peer");
    }
    db.prepare(
      `INSERT INTO peer_reads (peer_id, message_id, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT (peer_id) DO UPDATE SET
         message_id = excluded.message_id,
         updated_at = excluded.updated_at`,
    ).run(peerId, messageId, updatedAt);
    const stored = readPeerRead(db, peerId);
    if (!stored) throw new Error("peer read cursor is missing");
    return stored;
  });

  return run();
}

function selectNewest(
  db: Sqlite,
  sql: string,
  params: readonly number[],
  cap: number,
  detectTruncation: boolean,
): SummaryWindow {
  const limit = detectTruncation ? cap + 1 : cap;
  const rows = db.prepare<number[], MessageRow>(sql).all(...params, limit);
  const truncated = detectTruncation && rows.length > cap;
  const kept = truncated ? rows.slice(0, cap) : rows;
  return windowFromNewestFirst(kept, truncated);
}

function windowFromNewestFirst(rows: readonly MessageRow[], truncated: boolean): SummaryWindow {
  const messages = rows.slice().reverse().map(mapMessage);
  const start = messages[0];
  const end = messages[messages.length - 1];
  if (!start || !end) return emptyWindow();
  return {
    messages,
    truncated,
    startMessageId: start.id,
    endMessageId: end.id,
  };
}

function emptyWindow(): SummaryWindow {
  return {
    messages: [],
    truncated: false,
    startMessageId: null,
    endMessageId: null,
  };
}

function hourCutoff(now: number, hours: number): number {
  assertSafeInteger(now, "now");
  if (!Number.isSafeInteger(hours) || hours < 1) {
    throw new TypeError("hours must be a positive integer");
  }
  const span = hours * SECONDS_PER_HOUR;
  if (!Number.isSafeInteger(span)) throw new TypeError("hours is too large");
  const cutoff = now - span;
  if (!Number.isSafeInteger(cutoff)) return Number.MIN_SAFE_INTEGER;
  return cutoff;
}

function findMessage(db: Sqlite, id: number): Message | null {
  const row = db.prepare<[number], MessageRow>(`${SELECT_MESSAGE} WHERE id = ?`).get(id);
  return row ? mapMessage(row) : null;
}

function assertCacheKey(key: SummaryCacheKey): void {
  assertSafeInteger(key.peerId, "peerId");
  assertSafeInteger(key.startMessageId, "startMessageId");
  assertSafeInteger(key.endMessageId, "endMessageId");
  if (typeof key.model !== "string" || key.model.length === 0) {
    throw new TypeError("model must be a non-empty string");
  }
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

function assertSafeInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value)) {
    throw new TypeError(`${name} must be a safe integer`);
  }
}
