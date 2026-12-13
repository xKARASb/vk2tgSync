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
 * is not pushed. Outgoing rows are stored and not pushed. Incoming rows are
 * pushed only when the peer is neither muted nor excluded, and the Telegram
 * id is written on that row so a reply can find the dialog. When the name
 * was not learned, the header is the peer id and the push is not deferred.
 * This module does not read the environment and does not touch the network.
 */

import type Database from "better-sqlite3";

import { insertMessage, type Message } from "../db/messages.js";
import { upsertPeer, type Peer } from "../db/peers.js";
import type { Push } from "../tg/push.js";
import { summarizeAttachments } from "../vk/attachments.js";
import type { Inbound } from "../vk/events.js";

type Sqlite = Database.Database;

/** `VkMethods` satisfies this. Tests pass a stub and never call the network. */
export interface IngestNames {
  resolvePeerTitle(peerId: number): Promise<string>;
  resolveSenderName(senderVkId: number): Promise<string>;
}

export interface CreateIngestOptions {
  db: Sqlite;
  names: IngestNames;
  /** `createPush` satisfies this. */
  push: Pick<Push, "send">;
  /** Unix seconds for peer `updated_at`. Defaults to the current time. */
  now?: () => number;
}

export type IngestReason = "deleted" | "service" | "duplicate" | "outgoing" | "muted" | "excluded";

export interface IngestResult {
  action: "skipped" | "stored" | "pushed";
  /** Why the event was not pushed. Absent when `action` is `pushed`. */
  reason?: IngestReason;
  message: Message | null;
}

export interface Ingest {
  /** One long-poll or history event. The same function is the long-poll `onEvent`. */
  handle(event: Inbound): Promise<IngestResult>;
}

export function createIngest(options: CreateIngestOptions): Ingest {
  const now = options.now ?? (() => Math.floor(Date.now() / 1000));
  const db = options.db;
  const names = options.names;
  const push = options.push;

  return {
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
          createdAt: event.sentAt,
          randomId: event.randomId ?? null,
        },
        stamp,
      );

      if (!inserted.inserted) {
        return { action: "stored", reason: "duplicate", message: inserted.message };
      }
      if (event.outgoing) {
        return { action: "stored", reason: "outgoing", message: inserted.message };
      }
      if (peer.excluded) {
        return { action: "stored", reason: "excluded", message: inserted.message };
      }
      if (peer.muted) {
        return { action: "stored", reason: "muted", message: inserted.message };
      }

      const message = await push.send({
        messageRowId: inserted.message.id,
        peerId: event.peerId,
        title: headerTitle(peer, event.peerId),
        senderName: senderLabel(senderName, event.senderVkId, event.peerId),
        text: event.text,
        attachments: fragments,
      });
      return { action: "pushed", message };
    },
  };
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

function requireNow(value: number): number {
  if (!Number.isSafeInteger(value)) throw new TypeError("now must be a safe integer");
  return value;
}
