/**
 * Mini App `/api` for the chat list, history, send, mute/exclude, and one-peer summary.
 *
 * Register through `createServer({ registerApi: createApiRegistration(...) })`,
 * which mounts these routes after `/healthz` and before static files.
 * Every `/api` request needs `Authorization: tma <initData>`. `/healthz` stays open.
 * The first read of an empty peer loads the last 50 messages with
 * `messages.getHistory` and `INSERT OR IGNORE`. That backfill stores the media
 * model without a download URL and, when `media` is set, the same files ingest
 * stores. A repeat of a VK message id does not download again. A `before` page
 * does not call VK.
 * `POST /api/media/ticket` and `GET /media/...` are registered when `media` is
 * set. The GET route is on the app root and does not use initData.
 * Sending goes through outbound-send. A VK failure is 502 and writes no outbound row.
 * `POST /peers/:id/summary` calls the optional `summarize` function with the
 * model string and the `nowSeconds` clock. Without that function, or without a
 * model string, the route says the feature is off. This module does not read
 * the environment and does not touch the network itself.
 */

import type Database from "better-sqlite3";
import type { FastifyInstance } from "fastify";

import {
  OUTBOUND_TEXT_MAX,
  OutboundRefuseError,
  type OutboundRefuseReason,
  type OutboundSend,
} from "../bridge/send.js";
import {
  insertMessage,
  listMessages,
  MESSAGE_PAGE_SIZE,
  type Message,
  type NewMessage,
} from "../db/messages.js";
import { getPeer, listPeers, setPeerFlags, type Peer, type PeerFlagPatch } from "../db/peers.js";
import { InvalidSummaryLimitError, SUMMARY_WINDOW_CAP } from "../db/summaries.js";
import { LlmProviderError } from "../llm/provider.js";
import { summaryFailureText, type SummaryResult } from "../llm/summarize.js";
import { summarizeAttachments } from "../vk/attachments.js";
import { VkApiError } from "../vk/errors.js";
import { parseVkEvent, type Inbound } from "../vk/events.js";
import { parseMedia, type ParsedMedia } from "../vk/media.js";
import { resolveMedia } from "../vk/resolve-media.js";
import { verifyInitData } from "./init-data.js";
import {
  createMediaHttp,
  mediaModelsJson,
  storeIncomingFiles,
  type MediaLibrary,
} from "./media-ticket.js";
import type { RegisterApi } from "./server.js";

type Sqlite = Database.Database;

/** `messages.getHistory` count when a peer has no stored rows yet. */
export const HISTORY_BACKFILL_COUNT = 50;

/** `VkMethods` satisfies this. Tests pass a stub and never call the network. */
export interface MessageHistory {
  getHistory(input: { peerId: number; count: number }): Promise<{ items: readonly unknown[] }>;
}

/** Window accepted by `POST /api/peers/:id/summary`. `since` is not part of this route. */
export type ApiSummaryWindow =
  | { mode: "unread" }
  | { mode: "last"; limit: number }
  | { mode: "hours"; hours: number };

/**
 * Arguments passed into the injected summary function.
 * `now` is Unix seconds from `nowSeconds`. `model` is the option string.
 */
export interface ApiSummaryRequest {
  peerId: number;
  model: string;
  now: number;
  window: ApiSummaryWindow;
}

/**
 * Injected summary. Tests pass a fake. Boot wraps `summarize` from `src/llm/summarize.ts`.
 * The route does not import a provider.
 */
export type ApiSummarize = (input: ApiSummaryRequest) => Promise<SummaryResult>;

export interface ApiRoutesOptions {
  db: Sqlite;
  botToken: string;
  ownerId: number;
  /** Passed to initData verification. Defaults to one day. */
  maxAgeSeconds?: number;
  /** Unix seconds. Defaults to the current time. Tests pass this in. */
  nowSeconds?: () => number;
  outbound: OutboundSend;
  history: MessageHistory;
  /**
   * File library for the empty-history backfill and for media tickets.
   * Omit it to leave `GET /media` unregistered. Retention is this object's
   * `retentionDays`, not the environment.
   */
  media?: MediaLibrary;
  /**
   * Optional. When omitted, `POST /api/peers/:id/summary` says the feature is off.
   * Other routes do not use it.
   */
  summarize?: ApiSummarize;
  /**
   * Model name passed into `summarize`. When the function is set and this string
   * is missing or empty, the summary route says the feature is off.
   */
  model?: string;
}

/** JSON peer. Flags are booleans. `updatedAt` stays in SQLite. */
export interface PeerJson {
  peerId: number;
  title: string;
  kind: string;
  muted: boolean;
  excluded: boolean;
  lastText: string | null;
  lastAt: number | null;
}

/** JSON message. Telegram ids and the VK random id stay in SQLite. */
export interface MessageJson {
  id: number;
  peerId: number;
  vkMessageId: number;
  direction: "in" | "out";
  senderName: string | null;
  body: string;
  extra: string | null;
  /** Parsed `messages.media`, or null when the row has none. */
  media: unknown[] | null;
  createdAt: number;
}

const TEXT_UNAUTHORIZED = "Нет доступа";
const TEXT_BAD_REQUEST = "Некорректный запрос";
const TEXT_EMPTY = "Пустое сообщение";
const TEXT_TOO_LONG = "Слишком длинное сообщение";
const TEXT_EXCLUDED = "Этот чат исключён";
const TEXT_MISSING = "Чат не найден";
const TEXT_SEND_FAILED = "Не удалось отправить";
const TEXT_HISTORY_FAILED = "Не удалось загрузить сообщения";
const TEXT_SUMMARY_OFF = "Сводка выключена.";

/** The only `hours` value this route accepts. Other intervals are not a button. */
const SUMMARY_HOURS = 24;

/**
 * Registrar for `createServer`. The promise settles after the `/api` plugin is ready.
 */
export function createApiRegistration(options: ApiRoutesOptions): RegisterApi {
  return (app) => registerApiRoutes(app, options);
}

/** Mount `/api` on an existing Fastify instance. */
export async function registerApiRoutes(app: FastifyInstance, options: ApiRoutesOptions): Promise<void> {
  const settings = checkOptions(options);
  const mediaHttp = settings.media
    ? createMediaHttp({
        db: settings.db,
        botToken: settings.botToken,
        nowSeconds: settings.nowSeconds ?? (() => Math.floor(Date.now() / 1000)),
        dataDir: settings.media.dataDir,
        retentionDays: settings.media.retentionDays,
        getById: settings.media.getById,
        fetch: settings.media.fetch,
      })
    : undefined;
  await app.register(
    async (api) => {
      api.addHook("onRequest", async (request, reply) => {
        if (!authorized(request.headers.authorization, settings)) {
          return reply.code(401).send({ error: TEXT_UNAUTHORIZED });
        }
      });

      api.get("/peers", async () => {
        return { peers: listPeers(settings.db).map(toPeerJson) };
      });

      api.post<{ Params: { id: string } }>("/peers/:id", async (request, reply) => {
        const peerId = parsePeerId(request.params.id);
        const flags = readFlags(request.body);
        if (peerId === null || flags === null) {
          return reply.code(400).send({ error: TEXT_BAD_REQUEST });
        }
        const peer = setPeerFlags(settings.db, peerId, flags);
        if (!peer) return reply.code(404).send({ error: TEXT_MISSING });
        return toPeerJson(peer);
      });

      api.get<{ Params: { id: string } }>("/peers/:id/messages", async (request, reply) => {
        const peerId = parsePeerId(request.params.id);
        const before = parseBefore(request.query);
        if (peerId === null || !before.ok) {
          return reply.code(400).send({ error: TEXT_BAD_REQUEST });
        }
        if (!getPeer(settings.db, peerId)) {
          return reply.code(404).send({ error: TEXT_MISSING });
        }
        if (before.value === undefined && !hasMessages(settings.db, peerId)) {
          try {
            await backfillHistory(settings, peerId);
          } catch (error) {
            return reply.code(502).send(vkFailure(error, TEXT_HISTORY_FAILED));
          }
        }
        const page = listMessages(
          settings.db,
          peerId,
          before.value === undefined
            ? { limit: MESSAGE_PAGE_SIZE }
            : { before: before.value, limit: MESSAGE_PAGE_SIZE },
        );
        return { messages: page.map(toMessageJson) };
      });

      if (mediaHttp) mediaHttp.registerApi(api);

      api.post<{ Params: { id: string } }>("/peers/:id/messages", async (request, reply) => {
        const peerId = parsePeerId(request.params.id);
        const text = readText(request.body);
        if (peerId === null || text === null) {
          return reply.code(400).send({ error: TEXT_BAD_REQUEST });
        }
        if (text.length === 0) return reply.code(400).send({ error: TEXT_EMPTY });
        if (text.length > OUTBOUND_TEXT_MAX) {
          return reply.code(400).send({ error: TEXT_TOO_LONG });
        }
        try {
          const message = await settings.outbound.send({ peerId, text });
          return toMessageJson(message);
        } catch (error) {
          if (error instanceof OutboundRefuseError) {
            return reply.code(refuseStatus(error.reason)).send({ error: refuseText(error.reason) });
          }
          return reply.code(502).send(vkFailure(error, TEXT_SEND_FAILED));
        }
      });

      api.post<{ Params: { id: string } }>("/peers/:id/summary", async (request, reply) => {
        if (!summaryReady(settings)) {
          return reply.code(503).send({ error: TEXT_SUMMARY_OFF });
        }
        const peerId = parsePeerId(request.params.id);
        const window = readSummaryWindow(request.body);
        if (peerId === null || window === null) {
          return reply.code(400).send({ error: TEXT_BAD_REQUEST });
        }
        const peer = getPeer(settings.db, peerId);
        // Same body as a missing chat, so a hidden id cannot be told apart.
        if (!peer || peer.excluded) {
          return reply.code(404).send({ error: TEXT_MISSING });
        }
        try {
          const result = await settings.summarize({
            peerId,
            model: settings.model,
            now: clock(settings),
            window,
          });
          return toSummaryJson(result);
        } catch (error) {
          if (error instanceof InvalidSummaryLimitError) {
            return reply.code(400).send({ error: TEXT_BAD_REQUEST });
          }
          if (error instanceof LlmProviderError) {
            return reply.code(502).send({ error: summaryFailureText(error.kind) });
          }
          throw error;
        }
      });
    },
    { prefix: "/api" },
  );
  if (mediaHttp) mediaHttp.registerRoot(app);
}

function checkOptions(options: ApiRoutesOptions): ApiRoutesOptions {
  if (typeof options.botToken !== "string" || options.botToken.length === 0) {
    throw new TypeError("botToken must be a non-empty string");
  }
  if (!Number.isSafeInteger(options.ownerId)) {
    throw new TypeError("ownerId must be a safe integer");
  }
  if (options.maxAgeSeconds !== undefined) {
    if (!Number.isSafeInteger(options.maxAgeSeconds) || options.maxAgeSeconds < 0) {
      throw new TypeError("maxAgeSeconds must be a non-negative integer");
    }
  }
  if (options.nowSeconds !== undefined && typeof options.nowSeconds !== "function") {
    throw new TypeError("nowSeconds must be a function");
  }
  if (options.summarize !== undefined && typeof options.summarize !== "function") {
    throw new TypeError("summarize must be a function");
  }
  if (options.model !== undefined && typeof options.model !== "string") {
    throw new TypeError("model must be a string");
  }
  readMediaLibrary(options.media);
  return options;
}

function readMediaLibrary(media: MediaLibrary | undefined): void {
  if (media === undefined) return;
  if (typeof media.dataDir !== "string" || media.dataDir.length === 0 || media.dataDir.includes("\0")) {
    throw new TypeError("dataDir must be a non-empty string");
  }
  if (!Number.isSafeInteger(media.retentionDays) || media.retentionDays < 0) {
    throw new TypeError("retentionDays must be a non-negative integer");
  }
  if (typeof media.getById !== "function") throw new TypeError("getById must be a function");
  if (typeof media.fetch !== "function") throw new TypeError("fetch must be a function");
}

function summaryReady(options: ApiRoutesOptions): options is ApiRoutesOptions & {
  summarize: ApiSummarize;
  model: string;
} {
  return typeof options.summarize === "function" && typeof options.model === "string" && options.model.length > 0;
}

function clock(options: ApiRoutesOptions): number {
  return options.nowSeconds ? options.nowSeconds() : Math.floor(Date.now() / 1000);
}

function readSummaryWindow(body: unknown): ApiSummaryWindow | null {
  if (!isRecord(body) || typeof body.mode !== "string") return null;
  if (body.mode === "unread") return { mode: "unread" };
  if (body.mode === "last") {
    if (!isSummaryLimit(body.limit)) return null;
    return { mode: "last", limit: body.limit };
  }
  if (body.mode === "hours") {
    if (body.hours !== SUMMARY_HOURS) return null;
    return { mode: "hours", hours: SUMMARY_HOURS };
  }
  return null;
}

function isSummaryLimit(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= SUMMARY_WINDOW_CAP;
}

function toSummaryJson(result: SummaryResult): SummaryResult {
  return {
    text: result.text,
    startMessageId: result.startMessageId,
    endMessageId: result.endMessageId,
    cached: result.cached,
    truncated: result.truncated,
  };
}

function authorized(header: string | string[] | undefined, options: ApiRoutesOptions): boolean {
  const initData = readTmaHeader(header);
  if (initData === null) return false;
  const verdict = verifyInitData(initData, {
    botToken: options.botToken,
    ownerId: options.ownerId,
    ...(options.maxAgeSeconds === undefined ? {} : { maxAgeSeconds: options.maxAgeSeconds }),
    ...(options.nowSeconds === undefined ? {} : { nowSeconds: options.nowSeconds() }),
  });
  return verdict.ok;
}

/** `Authorization: tma <initData>`. The scheme is case-insensitive. The payload is not trimmed. */
function readTmaHeader(header: string | string[] | undefined): string | null {
  if (typeof header !== "string") return null;
  const match = /^tma ([\s\S]+)$/i.exec(header);
  if (!match) return null;
  return match[1] ?? null;
}

interface PreparedHistory {
  row: NewMessage;
  parsed: ParsedMedia[];
}

async function backfillHistory(options: ApiRoutesOptions, peerId: number): Promise<void> {
  const page = await options.history.getHistory({ peerId, count: HISTORY_BACKFILL_COUNT });
  if (!page || !Array.isArray(page.items)) {
    throw new TypeError("messages.getHistory items are missing");
  }
  const storedAt = options.media ? currentSeconds(options) : 0;
  const prepared = await prepareHistory(options, peerId, page.items);
  const inserted: Array<{ messageId: number; parsed: ParsedMedia[] }> = [];
  const insert = options.db.transaction(() => {
    for (const item of prepared) {
      const result = insertMessage(options.db, item.row);
      if (result.inserted) inserted.push({ messageId: result.message.id, parsed: item.parsed });
    }
  });
  insert();
  if (!options.media) return;
  for (const item of inserted) {
    await storeIncomingFiles(options.media, options.db, item.messageId, item.parsed, storedAt);
  }
}

/**
 * One row per VK message id. A second copy in the same page, or a row that
 * is already stored, is not resolved and is not downloaded.
 */
async function prepareHistory(
  options: ApiRoutesOptions,
  peerId: number,
  items: readonly unknown[],
): Promise<PreparedHistory[]> {
  const prepared: PreparedHistory[] = [];
  const seen = new Set<number>();
  for (const item of items) {
    const event = parseVkEvent(item);
    if (!event || event.deleted || event.service || event.peerId !== peerId) continue;
    if (seen.has(event.vkMessageId) || vkMessageStored(options.db, peerId, event.vkMessageId)) {
      continue;
    }
    seen.add(event.vkMessageId);
    const parsed = await resolveHistoryMedia(options, event);
    prepared.push({
      parsed,
      row: {
        peerId,
        vkMessageId: event.vkMessageId,
        direction: event.outgoing ? "out" : "in",
        senderVkId: event.senderVkId ?? null,
        body: event.text,
        extra: extraHtml(event.attachments, peerId),
        media: mediaModelsJson(parsed),
        createdAt: event.sentAt,
        randomId: event.randomId ?? null,
      },
    });
  }
  return prepared;
}

async function resolveHistoryMedia(options: ApiRoutesOptions, event: Inbound): Promise<ParsedMedia[]> {
  if (!options.media) return parseMedia(event.attachments);
  return resolveMedia({
    attachments: event.attachments,
    vkMessageId: event.vkMessageId,
    getById: options.media.getById,
  });
}

function vkMessageStored(db: Sqlite, peerId: number, vkMessageId: number): boolean {
  const row = db
    .prepare<[number, number], { ok: number }>(
      "SELECT 1 AS ok FROM messages WHERE peer_id = ? AND vk_message_id = ?",
    )
    .get(peerId, vkMessageId);
  return row !== undefined;
}

function currentSeconds(options: ApiRoutesOptions): number {
  const now = options.nowSeconds ? options.nowSeconds() : Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(now) || now < 0) {
    throw new TypeError("nowSeconds must return a non-negative integer");
  }
  return now;
}

function extraHtml(attachments: unknown, peerId: number): string | null {
  const fragments = summarizeAttachments(attachments, peerId).fragments.filter((line) => line.length > 0);
  if (fragments.length === 0) return null;
  return fragments.join("\n");
}

function hasMessages(db: Sqlite, peerId: number): boolean {
  return listMessages(db, peerId, { limit: 1 }).length > 0;
}

function toPeerJson(peer: Peer): PeerJson {
  return {
    peerId: peer.peerId,
    title: peer.title,
    kind: peer.kind,
    muted: peer.muted,
    excluded: peer.excluded,
    lastText: peer.lastText,
    lastAt: peer.lastAt,
  };
}

function toMessageJson(message: Message): MessageJson {
  return {
    id: message.id,
    peerId: message.peerId,
    vkMessageId: message.vkMessageId,
    direction: message.direction,
    senderName: message.senderName,
    body: message.body,
    extra: message.extra,
    media: mediaJsonValue(message.media),
    createdAt: message.createdAt,
  };
}

function mediaJsonValue(raw: string | null): unknown[] | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parsePeerId(value: string): number | null {
  if (value === "-0" || !/^-?(?:0|[1-9]\d*)$/.test(value)) return null;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) return null;
  return parsed;
}

function parseBefore(query: unknown): { ok: true; value?: number } | { ok: false } {
  if (!isRecord(query) || !Object.hasOwn(query, "before")) return { ok: true };
  const value = query.before;
  if (typeof value !== "string" || !/^[1-9]\d*$/.test(value)) return { ok: false };
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) return { ok: false };
  return { ok: true, value: parsed };
}

function readFlags(body: unknown): PeerFlagPatch | null {
  if (!isRecord(body)) return null;
  const muted = optionalBoolean(body.muted);
  const excluded = optionalBoolean(body.excluded);
  if (muted === "invalid" || excluded === "invalid") return null;
  const flags: PeerFlagPatch = {};
  if (typeof muted === "boolean") flags.muted = muted;
  if (typeof excluded === "boolean") flags.excluded = excluded;
  return flags;
}

function readText(body: unknown): string | null {
  if (!isRecord(body) || typeof body.text !== "string") return null;
  return body.text.trim();
}

function optionalBoolean(value: unknown): boolean | undefined | "invalid" {
  if (value === undefined) return undefined;
  if (typeof value === "boolean") return value;
  return "invalid";
}

function refuseStatus(reason: OutboundRefuseReason): number {
  switch (reason) {
    case "empty":
    case "too-long":
      return 400;
    case "excluded":
      return 403;
    case "missing":
      return 404;
  }
}

function refuseText(reason: OutboundRefuseReason): string {
  switch (reason) {
    case "empty":
      return TEXT_EMPTY;
    case "too-long":
      return TEXT_TOO_LONG;
    case "excluded":
      return TEXT_EXCLUDED;
    case "missing":
      return TEXT_MISSING;
  }
}

function vkFailure(error: unknown, fallback: string): { error_code?: number; error_text: string } {
  if (error instanceof VkApiError) {
    return { error_code: error.code, error_text: vkErrorText(error) };
  }
  return { error_text: fallback };
}

function vkErrorText(error: VkApiError): string {
  const prefixed = `VK API ${error.code}: `;
  if (error.message.startsWith(prefixed)) {
    const text = error.message.slice(prefixed.length).trim();
    if (text.length > 0) return text;
  }
  const fallback = error.message.trim();
  return fallback.length > 0 ? fallback : "Ошибка ВК";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
