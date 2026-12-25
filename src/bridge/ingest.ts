/**
 * Long-poll consumer for `runVkLongPoll`'s `onEvent`.
 *
 * Drops deleted and service events. Upserts the peer, and when the stored
 * title is still empty or the decimal peer id, asks `resolvePeerTitle` once.
 * A title hint on the event is not the chat name. Sender names go through
 * `resolveSenderName`, which shares that cache. Attachments become the same
 * newline-joined HTML fragments the history backfill stores.
 *
 * The row is inserted with INSERT OR IGNORE on the VK message id. A repeat
 * that already has a Telegram id is not pushed again. A repeat whose
 * `tg_message_id` is still null is retried when the peer is neither muted
 * nor excluded. Outgoing rows are stored and not pushed. Incoming rows are
 * pushed only when the peer is neither muted nor excluded, and the Telegram
 * id is written on that row so a reply can find the dialog. When the name
 * was not learned, the header is the peer id and the push is not deferred.
 * A Telegram send failure is logged and the row stays stored with
 * `tg_message_id` null. `retryUndelivered` later resends recent incoming
 * rows in that state, including media rows, without a second post once the
 * Telegram id is written.
 *
 * Before the insert, attachments become the stable media model. The column
 * gets that model and not a download URL. `extra` is still
 * `summarizeAttachments`. When `getById` is passed, `resolveMedia` may load
 * the message once. After a new row is stored, voice, photo, video (including
 * a circle), sticker, graffiti, and doc are downloaded within that kind's cap
 * and saved. A poll is not a file. A known size above the cap, or a download
 * error, leaves the row and writes no file. A UNIQUE repeat downloads nothing.
 * Outgoing rows keep the file and are not pushed. Push receives the row id
 * and the model, not a URL.
 *
 * This module does not read the environment. `getById`, `download`, and the
 * store are passed in. Tests stub them and do not use the network.
 */

import type Database from "better-sqlite3";

import {
  getMessage,
  insertMessage,
  listUndeliveredInbound,
  UNDELIVERED_MAX_AGE_SECONDS,
  type Message,
} from "../db/messages.js";
import { getPeer, upsertPeer, type Peer } from "../db/peers.js";
import { saveMediaFile } from "../media/store.js";
import type { Push, PushInput } from "../tg/push.js";
import { summarizeAttachments } from "../vk/attachments.js";
import { downloadBytes } from "../vk/download.js";
import type { Inbound } from "../vk/events.js";
import { parseMedia, type MediaModel, type ParsedMedia } from "../vk/media.js";
import { resolveMedia } from "../vk/resolve-media.js";

type Sqlite = Database.Database;

/** `VkMethods` satisfies this. Tests pass a stub and never call the network. */
export interface IngestNames {
  resolvePeerTitle(peerId: number): Promise<string>;
  resolveSenderName(senderVkId: number): Promise<string>;
}

/**
 * Where a saved attachment goes. `save` defaults to `saveMediaFile`.
 * The caller passes `dataDir`. This module does not read `DATA_DIR`.
 */
export interface IngestMediaStore {
  dataDir: string;
  save?: typeof saveMediaFile;
}

export interface CreateIngestOptions {
  db: Sqlite;
  names: IngestNames;
  /** `createPush` satisfies this. */
  push: Pick<Push, "send">;
  /** Unix seconds for peer `updated_at` and `media_files.stored_at`. Defaults to the current time. */
  now?: () => number;
  /**
   * `messages.getById` for one VK message id. When set, `resolveMedia` may
   * call it once before the insert. When omitted, the event is parsed as it is.
   */
  getById?: (vkMessageId: number) => Promise<unknown>;
  /**
   * `fetch` for `downloadBytes`. Files are kept only when this and `store`
   * are both set. The request sends no cookie and no token.
   */
  download?: typeof fetch;
  /** `saveMediaFile` target. Tests pass a stub. */
  store?: IngestMediaStore;
  log?: (message: string) => void;
}

export type IngestReason =
  | "deleted"
  | "service"
  | "duplicate"
  | "outgoing"
  | "muted"
  | "excluded"
  | "undelivered";

export interface IngestResult {
  action: "skipped" | "stored" | "pushed";
  /** Why the event was not pushed. Absent when `action` is `pushed`. */
  reason?: IngestReason;
  message: Message | null;
}

export interface Ingest {
  /** One long-poll or history event. The same function is the long-poll `onEvent`. */
  handle(event: Inbound): Promise<IngestResult>;
  /**
   * Resend recent incoming rows whose Telegram id is still null.
   * Muted, excluded, outgoing, and older than seven days are skipped.
   * A row that already has a Telegram id is not posted again.
   */
  retryUndelivered(): Promise<void>;
}

export function createIngest(options: CreateIngestOptions): Ingest {
  const now = options.now ?? (() => Math.floor(Date.now() / 1000));
  const db = options.db;
  const names = options.names;
  const push = options.push;
  const log = options.log ?? (() => undefined);

  const pushStored = async (
    row: Message,
    peer: Peer,
    fragments: readonly string[],
    models: readonly MediaModel[],
  ): Promise<IngestResult> => {
    const current = getMessage(db, row.id) ?? row;
    if (current.tgMessageId !== null) {
      return { action: "stored", reason: "duplicate", message: current };
    }
    try {
      const message = await push.send(
        withMediaModel(
          {
            messageRowId: current.id,
            peerId: current.peerId,
            title: headerTitle(peer, current.peerId),
            senderName: senderLabel(current.senderName, current.senderVkId ?? undefined, current.peerId),
            text: current.body,
            attachments: fragments,
          },
          models,
        ),
      );
      return { action: "pushed", message };
    } catch (error) {
      log(`vk2tg telegram send failed: ${error instanceof Error ? error.message : "error"}`);
      return { action: "stored", reason: "undelivered", message: getMessage(db, current.id) ?? current };
    }
  };

  return {
    async retryUndelivered() {
      const stamp = requireNow(now());
      const since = stamp - UNDELIVERED_MAX_AGE_SECONDS;
      const rows = listUndeliveredInbound(db, { since, limit: 50 });
      for (const row of rows) {
        const peer = getPeer(db, row.peerId);
        if (!peer || peer.muted || peer.excluded) continue;
        const fresh = getMessage(db, row.id);
        if (!fresh || fresh.tgMessageId !== null || fresh.direction !== "in") continue;
        const fragments = extraFragments(fresh.extra);
        const models = parseStoredModels(fresh.media);
        await pushStored(fresh, peer, fragments, models);
      }
    },

    async handle(event) {
      if (event.deleted) return skipped("deleted");
      if (event.service) return skipped("service");

      const stamp = requireNow(now());
      let peer = upsertPeer(db, { peerId: event.peerId, now: stamp });
      const [learnedTitle, senderName] = await Promise.all([
        titleIsPlaceholder(peer, event.peerId) ? learnTitle(names, event.peerId) : Promise.resolve(peer.title),
        learnSender(names, event.senderVkId),
      ]);
      if (learnedTitle !== null && learnedTitle !== peer.title) {
        peer = upsertPeer(db, { peerId: event.peerId, title: learnedTitle, now: stamp });
      }

      const fragments = attachmentFragments(event.attachments, event.peerId);
      const parsed = await incomingMedia(event, options.getById);
      const models = parsed.map((item) => item.model);
      const inserted = insertMessage(
        db,
        {
          peerId: event.peerId,
          vkMessageId: event.vkMessageId,
          direction: event.outgoing ? "out" : "in",
          senderVkId: event.senderVkId ?? null,
          senderName,
          body: event.text,
          extra: fragments.length > 0 ? fragments.join("\n") : null,
          media: models.length > 0 ? JSON.stringify(models) : null,
          createdAt: event.sentAt,
          randomId: event.randomId ?? null,
        },
        stamp,
      );

      if (!inserted.inserted) {
        if (
          inserted.message.direction === "in" &&
          inserted.message.tgMessageId === null &&
          !peer.excluded &&
          !peer.muted &&
          inserted.message.createdAt >= stamp - UNDELIVERED_MAX_AGE_SECONDS
        ) {
          return pushStored(inserted.message, peer, fragments, models);
        }
        return { action: "stored", reason: "duplicate", message: inserted.message };
      }
      await keepFiles(db, inserted.message.id, parsed, stamp, options.download, options.store);
      if (event.outgoing) {
        return { action: "stored", reason: "outgoing", message: inserted.message };
      }
      if (peer.excluded) {
        return { action: "stored", reason: "excluded", message: inserted.message };
      }
      if (peer.muted) {
        return { action: "stored", reason: "muted", message: inserted.message };
      }

      return pushStored(inserted.message, peer, fragments, models);
    },
  };
}

function extraFragments(extra: string | null): string[] {
  if (extra === null || extra.length === 0) return [];
  return extra.split("\n").filter((line) => line.length > 0);
}

function parseStoredModels(raw: string | null): MediaModel[] {
  if (raw === null) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is MediaModel => {
      return typeof item === "object" && item !== null && "kind" in item;
    });
  } catch {
    return [];
  }
}

function skipped(reason: "deleted" | "service"): IngestResult {
  return { action: "skipped", reason, message: null };
}

/** Empty and the decimal peer id both mean the name is not known yet. */
function titleIsPlaceholder(peer: Peer, peerId: number): boolean {
  return peer.title.trim().length === 0 || peer.title.trim() === String(peerId);
}

/**
 * One lookup. A throw or an unanswered id does not retry and does not block
 * the push: the caller keeps the peer id already stored on the row.
 */
async function learnTitle(names: IngestNames, peerId: number): Promise<string | null> {
  try {
    const resolved = await names.resolvePeerTitle(peerId);
    return usableName(resolved, peerId);
  } catch {
    return null;
  }
}

async function learnSender(names: IngestNames, senderVkId: number | undefined): Promise<string | null> {
  if (senderVkId === undefined) return null;
  try {
    const resolved = await names.resolveSenderName(senderVkId);
    if (typeof resolved !== "string" || resolved.trim().length === 0) return null;
    return resolved;
  } catch {
    return null;
  }
}

function usableName(value: unknown, peerId: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed === String(peerId)) return null;
  return value;
}

function headerTitle(peer: Peer, peerId: number): string {
  if (peer.title.trim().length === 0) return String(peerId);
  return peer.title;
}

function senderLabel(name: string | null, senderVkId: number | undefined, peerId: number): string {
  if (name !== null && name.trim().length > 0) return name;
  if (senderVkId !== undefined) return String(senderVkId);
  return String(peerId);
}

function attachmentFragments(attachments: unknown, peerId: number): string[] {
  return summarizeAttachments(attachments, peerId).fragments.filter((line) => line.length > 0);
}

/** `resolveMedia` when `getById` is configured. Otherwise parse the event as it arrived. */
async function incomingMedia(
  event: Inbound,
  getById: CreateIngestOptions["getById"],
): Promise<ParsedMedia[]> {
  if (!getById) return parseMedia(event.attachments);
  return resolveMedia({
    attachments: event.attachments,
    vkMessageId: event.vkMessageId,
    getById,
  });
}

/**
 * Push keeps its current fields. The model rides along when `PushInput`
 * grows an optional `media` field, and is already on the object for that
 * reader. A download URL is not one of the fields.
 */
function withMediaModel(input: PushInput, models: readonly MediaModel[]): PushInput {
  if (models.length === 0) return input;
  const payload: PushInput & { media: readonly MediaModel[] } = { ...input, media: models };
  return payload;
}

const MIB = 1024 * 1024;
/** voice, video, video_message, doc, and sticker. */
const CAP_FILE = 50 * MIB;
/** photo and graffiti. */
const CAP_IMAGE = 10 * MIB;

/**
 * Byte cap for a file kind. A poll is not a file. `video_message` is stored
 * as `kind: "video"` and uses the file cap.
 */
function byteCap(model: MediaModel): number | undefined {
  switch (model.kind) {
    case "voice":
    case "video":
    case "sticker":
    case "doc":
      return CAP_FILE;
    case "photo":
    case "graffiti":
      return CAP_IMAGE;
    case "poll":
      return undefined;
    default: {
      const unexpected: never = model;
      return unexpected;
    }
  }
}

/**
 * Byte length already on the model. `doc.size` is that length. A video has
 * no byte length on the model; `downloadBytes` applies the cap to
 * Content-Length and the body.
 */
function declaredBytes(model: MediaModel): number | undefined {
  if (model.kind === "doc") return model.size;
  return undefined;
}

/**
 * Download each file attachment and save it. A duplicate row never reaches
 * this. One failure does not remove the message or the other files.
 */
async function keepFiles(
  db: Sqlite,
  messageId: number,
  parsed: readonly ParsedMedia[],
  storedAt: number,
  download: CreateIngestOptions["download"],
  store: CreateIngestOptions["store"],
): Promise<void> {
  if (!download || !store) return;
  const save = store.save ?? saveMediaFile;
  for (let index = 0; index < parsed.length; index += 1) {
    const item = parsed[index];
    if (!item) continue;
    try {
      await keepOne(db, store.dataDir, save, messageId, index, item, storedAt, download);
    } catch {
      // The message row stays. This attachment has no file.
    }
  }
}

async function keepOne(
  db: Sqlite,
  dataDir: string,
  save: typeof saveMediaFile,
  messageId: number,
  index: number,
  item: ParsedMedia,
  storedAt: number,
  download: typeof fetch,
): Promise<void> {
  const cap = byteCap(item.model);
  if (cap === undefined) return;
  const declared = declaredBytes(item.model);
  if (declared !== undefined && declared > cap) return;
  const url = item.downloadUrl;
  if (url === undefined || url.length === 0) return;
  const file = await downloadBytes(url, { fetch: download, limit: cap });
  save(db, dataDir, {
    messageId,
    attachIndex: index,
    bytes: file.bytes,
    contentType: file.contentType,
    storedAt,
    kind: item.model.kind,
  });
}

function requireNow(value: number): number {
  if (!Number.isSafeInteger(value)) throw new TypeError("now must be a safe integer");
  return value;
}
