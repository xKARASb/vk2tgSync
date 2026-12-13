/**
 * Mini App media tickets and the files saved with an empty-history backfill.
 *
 * `POST /api/media/ticket` lives under initData. It returns
 * `/media/{messageId}/{index}?ticket=` signed with the bot token for that row
 * and that index, valid for 10 minutes.
 * `GET /media/...` is mounted on the app root. It does not read initData.
 * A bad or expired ticket is 401. An index that is not a stored file is 404.
 * A fresh `media_files` row is sent from disk, including `Range`. Otherwise
 * one `messages.getById` (cached in memory for two minutes, keyed by peer and
 * VK message id) supplies a URL, the bytes are downloaded, and a full success
 * is written back through media-store. The CDN request sends no Cookie and no
 * Range; the caller's Range is applied to those bytes. Above 50 MB the
 * response is 413 and the body is not kept.
 * Retention is an argument of `isFresh`. This module does not read the
 * environment. The ticket is not written next to a CDN URL.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import type Database from "better-sqlite3";
import type { FastifyInstance, FastifyReply } from "fastify";

import { isFresh, readMediaFile, saveMediaFile } from "../media/store.js";
import { DownloadBytesError, downloadBytes, type DownloadBytesResult } from "../vk/download.js";
import { parseMedia, type MediaModel, type ParsedMedia } from "../vk/media.js";

type Sqlite = Database.Database;

/** Ticket lifetime. `expiresAt` is this many seconds after the request clock. */
export const MEDIA_TICKET_TTL_SECONDS = 600;

/** Fallback `getById` URL cache. It is not a substitute for the file on disk. */
export const MEDIA_URL_CACHE_SECONDS = 120;

/** Mini App stream cap. A larger CDN object is 413 and is not stored. */
export const MEDIA_STREAM_MAX_BYTES = 50 * 1024 * 1024;

/** Photo and graffiti stored from history. */
export const PHOTO_STORAGE_MAX_BYTES = 10 * 1024 * 1024;

/** Voice, video, circle, sticker, and document stored from history. */
export const FILE_STORAGE_MAX_BYTES = 50 * 1024 * 1024;

const FILE_KINDS = new Set(["voice", "photo", "video", "sticker", "graffiti", "doc"]);

const TEXT_UNAUTHORIZED = "Нет доступа";
const TEXT_BAD_REQUEST = "Некорректный запрос";
const TEXT_NOT_FOUND = "Файл не найден";
const TEXT_TOO_LARGE = "Файл слишком большой";
const TEXT_BAD_RANGE = "Некорректный диапазон";
const TEXT_UPSTREAM = "Не удалось загрузить файл";

/**
 * Disk library and the VK reload used by history files and `GET /media`.
 * Callers pass `retentionDays`. Nothing here reads the environment.
 */
export interface MediaLibrary {
  dataDir: string;
  retentionDays: number;
  getById: (vkMessageId: number) => Promise<unknown>;
  fetch: typeof fetch;
}

interface MediaHttpOptions extends MediaLibrary {
  db: Sqlite;
  botToken: string;
  nowSeconds: () => number;
}

interface TicketMessage {
  id: number;
  peerId: number;
  vkMessageId: number;
  media: string | null;
}

interface TicketMessageRow {
  id: number;
  peer_id: number;
  vk_message_id: number;
  media: string | null;
}

interface CachedUrls {
  expiresAt: number;
  urls: ReadonlyMap<number, string>;
}

/**
 * In-memory download URLs for the disk-miss path only.
 * The key is `peerId` and `vkMessageId`. One `getById` fills every index.
 */
class FallbackUrlCache {
  private readonly entries = new Map<string, CachedUrls>();
  private readonly inflight = new Map<string, Promise<ReadonlyMap<number, string>>>();

  async url(
    peerId: number,
    vkMessageId: number,
    index: number,
    now: number,
    getById: (vkMessageId: number) => Promise<unknown>,
  ): Promise<string | undefined> {
    const urls = await this.urlsFor(peerId, vkMessageId, now, getById);
    return urls.get(index);
  }

  private urlsFor(
    peerId: number,
    vkMessageId: number,
    now: number,
    getById: (vkMessageId: number) => Promise<unknown>,
  ): Promise<ReadonlyMap<number, string>> {
    const key = `${peerId}:${vkMessageId}`;
    const cached = this.entries.get(key);
    if (cached && cached.expiresAt > now) return Promise.resolve(cached.urls);
    const pending = this.inflight.get(key);
    if (pending) return pending;
    return this.start(key, vkMessageId, now, getById);
  }

  private start(
    key: string,
    vkMessageId: number,
    now: number,
    getById: (vkMessageId: number) => Promise<unknown>,
  ): Promise<ReadonlyMap<number, string>> {
    let resolveFlight!: (value: ReadonlyMap<number, string>) => void;
    let rejectFlight!: (error: unknown) => void;
    const flight = new Promise<ReadonlyMap<number, string>>((resolve, reject) => {
      resolveFlight = resolve;
      rejectFlight = reject;
    });
    this.inflight.set(key, flight);
    void flight.finally(() => {
      if (this.inflight.get(key) === flight) this.inflight.delete(key);
    });
    void this.load(key, vkMessageId, now, getById).then(
      (urls) => resolveFlight(urls),
      (error: unknown) => rejectFlight(error),
    );
    return flight;
  }

  private async load(
    key: string,
    vkMessageId: number,
    now: number,
    getById: (vkMessageId: number) => Promise<unknown>,
  ): Promise<ReadonlyMap<number, string>> {
    const message = await getById(vkMessageId);
    const parsed = parseMedia(message);
    const urls = new Map<number, string>();
    for (let index = 0; index < parsed.length; index += 1) {
      const downloadUrl = parsed[index]?.downloadUrl;
      if (downloadUrl) urls.set(index, downloadUrl);
    }
    this.entries.set(key, { expiresAt: now + MEDIA_URL_CACHE_SECONDS, urls });
    return urls;
  }
}

/**
 * JSON stored in `messages.media`: the models only.
 * Download URLs are not copied onto the model.
 */
export function mediaModelsJson(parsed: readonly ParsedMedia[]): string | null {
  if (parsed.length === 0) return null;
  return JSON.stringify(parsed.map((item) => item.model));
}

/**
 * Bytes kept for one inserted message.
 * A poll is not a file. A document whose known size is already over the cap
 * is not requested. A download that fails or exceeds the cap leaves no row
 * in `media_files`. This never throws: the message row already exists.
 */
export async function storeIncomingFiles(
  library: MediaLibrary,
  db: Sqlite,
  messageId: number,
  parsed: readonly ParsedMedia[],
  storedAt: number,
): Promise<void> {
  for (let index = 0; index < parsed.length; index += 1) {
    const item = parsed[index];
    if (!item) continue;
    const limit = storageByteLimit(item.model);
    if (limit === null || !item.downloadUrl) continue;
    if (item.model.kind === "doc" && item.model.size !== undefined && item.model.size > limit) {
      continue;
    }
    try {
      const downloaded = await downloadBytes(item.downloadUrl, { fetch: library.fetch, limit });
      saveMediaFile(db, library.dataDir, {
        messageId,
        attachIndex: index,
        bytes: downloaded.bytes,
        contentType: downloaded.contentType,
        storedAt,
        kind: item.model.kind,
      });
    } catch {
      // The history row stays. Over the cap, or a bad response, means no file.
    }
  }
}

/** Storage cap for one model. A poll is not stored. A circle is `kind: "video"`. */
export function storageByteLimit(model: MediaModel): number | null {
  switch (model.kind) {
    case "photo":
    case "graffiti":
      return PHOTO_STORAGE_MAX_BYTES;
    case "voice":
    case "video":
    case "sticker":
    case "doc":
      return FILE_STORAGE_MAX_BYTES;
    case "poll":
      return null;
    default: {
      const unexpected: never = model;
      return unexpected;
    }
  }
}

/** HMAC token bound to the message row, the attachment index, and the expiry. */
export function signMediaTicket(
  botToken: string,
  messageId: number,
  index: number,
  expiresAt: number,
): string {
  return `${expiresAt}.${signMac(botToken, messageId, index, expiresAt)}`;
}

/**
 * `POST /api/media/ticket` on the initData plugin, and `GET /media` on the app root.
 * Both share one fallback URL cache.
 */
export function createMediaHttp(options: MediaHttpOptions): {
  registerApi(api: FastifyInstance): void;
  registerRoot(app: FastifyInstance): void;
} {
  const cache = new FallbackUrlCache();
  return {
    registerApi(api) {
      registerMediaPost(api, options);
    },
    registerRoot(app) {
      registerMediaGet(app, options, cache);
    },
  };
}

function registerMediaPost(api: FastifyInstance, options: MediaHttpOptions): void {
  api.post("/media/ticket", async (request, reply) => {
    const body = readTicketBody(request.body);
    if (!body) return reply.code(400).send({ error: TEXT_BAD_REQUEST });
    const message = findMessage(options.db, body.messageId);
    if (!message || !isFileIndex(message.media, body.index)) {
      return reply.code(404).send({ error: TEXT_NOT_FOUND });
    }
    const now = requireNow(options.nowSeconds());
    const expiresAt = now + MEDIA_TICKET_TTL_SECONDS;
    if (!Number.isSafeInteger(expiresAt)) {
      throw new RangeError("media ticket expiry is outside the safe integer range");
    }
    const ticket = signMediaTicket(options.botToken, body.messageId, body.index, expiresAt);
    return {
      url: `/media/${body.messageId}/${body.index}?ticket=${ticket}`,
      expiresAt,
    };
  });
}

function registerMediaGet(
  app: FastifyInstance,
  options: MediaHttpOptions,
  cache: FallbackUrlCache,
): void {
  app.get<{ Params: { messageId: string; index: string } }>(
    "/media/:messageId/:index",
    async (request, reply) => {
      const messageId = parsePositiveId(request.params.messageId);
      const index = parseIndex(request.params.index);
      if (messageId === null || index === null) {
        return reply.code(404).send({ error: TEXT_NOT_FOUND });
      }
      const now = requireNow(options.nowSeconds());
      const ticket = readTicketQuery(request.query);
      if (!ticket || !ticketValid(ticket, options.botToken, messageId, index, now)) {
        return reply.code(401).send({ error: TEXT_UNAUTHORIZED });
      }
      const message = findMessage(options.db, messageId);
      if (!message || !isFileIndex(message.media, index)) {
        return reply.code(404).send({ error: TEXT_NOT_FOUND });
      }
      await serveAttachment(reply, options, cache, message, index, now, request.headers.range);
    },
  );
}

async function serveAttachment(
  reply: FastifyReply,
  options: MediaHttpOptions,
  cache: FallbackUrlCache,
  message: TicketMessage,
  index: number,
  now: number,
  rangeHeader: string | string[] | undefined,
): Promise<void> {
  const stored = readMediaFile(options.db, options.dataDir, message.id, index);
  if (stored && isFresh(stored.storedAt, now, options.retentionDays)) {
    sendBytes(reply, stored.bytes, stored.contentType, rangeHeader);
    return;
  }

  const downloadUrl = await freshUrl(cache, message, index, now, options.getById);
  if (!downloadUrl) {
    reply.code(404).send({ error: TEXT_NOT_FOUND });
    return;
  }

  let downloaded: DownloadBytesResult;
  try {
    downloaded = await downloadBytes(downloadUrl, {
      fetch: options.fetch,
      limit: MEDIA_STREAM_MAX_BYTES,
    });
  } catch (error) {
    if (error instanceof DownloadBytesError && error.reason === "too-large") {
      reply.code(413).send({ error: TEXT_TOO_LARGE });
      return;
    }
    reply.code(502).send({ error: TEXT_UPSTREAM });
    return;
  }

  try {
    saveMediaFile(options.db, options.dataDir, {
      messageId: message.id,
      attachIndex: index,
      bytes: downloaded.bytes,
      contentType: downloaded.contentType,
      storedAt: now,
    });
  } catch {
    // The bytes still go to the client. The next open can try to store them.
  }
  sendBytes(reply, Buffer.from(downloaded.bytes), downloaded.contentType, rangeHeader);
}

/**
 * One lookup for this peer and VK message. Failures stay inside the function
 * so a CDN URL from the error text is not copied into a response or a log.
 */
async function freshUrl(
  cache: FallbackUrlCache,
  message: TicketMessage,
  index: number,
  now: number,
  getById: (vkMessageId: number) => Promise<unknown>,
): Promise<string | undefined> {
  try {
    return await cache.url(message.peerId, message.vkMessageId, index, now, getById);
  } catch {
    return undefined;
  }
}

function sendBytes(
  reply: FastifyReply,
  bytes: Buffer,
  contentType: string,
  rangeHeader: string | string[] | undefined,
): void {
  const range = parseRange(rangeHeader, bytes.length);
  if (range.kind === "invalid") {
    reply.header("Accept-Ranges", "bytes");
    reply.header("Content-Range", `bytes */${bytes.length}`);
    reply.code(416).send({ error: TEXT_BAD_RANGE });
    return;
  }
  reply.header("Accept-Ranges", "bytes");
  reply.header("Content-Type", safeContentType(contentType));
  if (range.kind === "absent") {
    reply.header("Content-Length", String(bytes.length));
    reply.code(200).send(bytes);
    return;
  }
  const slice = Buffer.from(bytes.subarray(range.start, range.end + 1));
  reply.header("Content-Range", `bytes ${range.start}-${range.end}/${bytes.length}`);
  reply.header("Content-Length", String(slice.length));
  reply.code(206).send(slice);
}

type ParsedRange =
  | { kind: "absent" }
  | { kind: "invalid" }
  | { kind: "ok"; start: number; end: number };

function parseRange(header: string | string[] | undefined, size: number): ParsedRange {
  if (header === undefined) return { kind: "absent" };
  if (Array.isArray(header)) return { kind: "invalid" };
  const text = header.trim();
  if (text.length === 0) return { kind: "absent" };
  const match = /^bytes\s*=\s*(\d*)-(\d*)$/i.exec(text);
  if (!match) return { kind: "invalid" };
  const startText = match[1] ?? "";
  const endText = match[2] ?? "";
  if (startText === "" && endText === "") return { kind: "invalid" };
  if (size === 0) return { kind: "invalid" };

  if (startText === "") {
    const suffix = parseCount(endText);
    if (suffix === null || suffix <= 0) return { kind: "invalid" };
    const length = Math.min(suffix, size);
    return { kind: "ok", start: size - length, end: size - 1 };
  }

  const start = parseCount(startText);
  if (start === null || start >= size) return { kind: "invalid" };
  const end = endText === "" ? size - 1 : parseCount(endText);
  if (end === null || end < start) return { kind: "invalid" };
  return { kind: "ok", start, end: Math.min(end, size - 1) };
}

function parseCount(value: string): number | null {
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) return null;
  return parsed;
}

function safeContentType(value: string): string {
  const type = value.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!/^[\w!#$&^_.+-]+\/[\w!#$&^_.+-]+$/.test(type)) return "application/octet-stream";
  return type;
}

function signMac(botToken: string, messageId: number, index: number, expiresAt: number): string {
  const payload = `${messageId}.${index}.${expiresAt}`;
  return createHmac("sha256", botToken).update(payload, "utf8").digest("base64url");
}

function ticketValid(
  ticket: string,
  botToken: string,
  messageId: number,
  index: number,
  now: number,
): boolean {
  const dot = ticket.indexOf(".");
  if (dot <= 0 || dot !== ticket.lastIndexOf(".")) return false;
  const expiresText = ticket.slice(0, dot);
  const mac = ticket.slice(dot + 1);
  if (!/^(?:0|[1-9]\d*)$/.test(expiresText)) return false;
  const expiresAt = Number(expiresText);
  if (!Number.isSafeInteger(expiresAt)) return false;
  if (!macEqual(signMac(botToken, messageId, index, expiresAt), mac)) return false;
  return expiresAt > now;
}

function macEqual(expected: string, received: string): boolean {
  const left = Buffer.from(expected, "utf8");
  const right = Buffer.from(received, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function readTicketBody(body: unknown): { messageId: number; index: number } | null {
  if (!isRecord(body)) return null;
  if (!isPositiveId(body.messageId) || !isAttachmentIndex(body.index)) return null;
  return { messageId: body.messageId, index: body.index };
}

function readTicketQuery(query: unknown): string | null {
  if (!isRecord(query)) return null;
  const ticket = query.ticket;
  if (typeof ticket !== "string" || ticket.length === 0) return null;
  return ticket;
}

function findMessage(db: Sqlite, id: number): TicketMessage | null {
  const row = db
    .prepare<[number], TicketMessageRow>(
      "SELECT id, peer_id, vk_message_id, media FROM messages WHERE id = ?",
    )
    .get(id);
  if (!row) return null;
  return {
    id: row.id,
    peerId: row.peer_id,
    vkMessageId: row.vk_message_id,
    media: row.media,
  };
}

function isFileIndex(media: string | null, index: number): boolean {
  const items = parseMediaColumn(media);
  if (!items || index >= items.length) return false;
  const item = items[index];
  if (!isRecord(item) || typeof item.kind !== "string") return false;
  return FILE_KINDS.has(item.kind);
}

function parseMediaColumn(media: string | null): unknown[] | null {
  if (media === null) return null;
  try {
    const parsed: unknown = JSON.parse(media);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parsePositiveId(value: string): number | null {
  if (!/^[1-9]\d*$/.test(value)) return null;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) return null;
  return parsed;
}

function parseIndex(value: string): number | null {
  if (!/^(?:0|[1-9]\d*)$/.test(value)) return null;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) return null;
  return parsed;
}

function isPositiveId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function isAttachmentIndex(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function requireNow(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError("nowSeconds must return a non-negative integer");
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
