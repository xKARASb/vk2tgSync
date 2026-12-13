/**
 * Shared VK send for a Telegram reply and the Mini App composer.
 *
 * Draws a non-zero int32 `random_id`, then calls `messages.send`. When VK
 * rejects `reply_to`, the same `random_id` is sent once more without it.
 * Success stores one `direction = out` row, including optional Telegram ids.
 * A VK error stores nothing. Empty text and text longer than 4000 characters
 * are refused before the call. An excluded peer is refused; a muted peer is sent.
 * This module does not read the environment and does not touch the network itself.
 */

import { randomInt } from "node:crypto";

import type Database from "better-sqlite3";

import { insertMessage, type Message } from "../db/messages.js";
import { getPeer } from "../db/peers.js";
import { VkApiError } from "../vk/errors.js";
import type { SendMessageInput } from "../vk/methods.js";

type Sqlite = Database.Database;

/** Bridge cap. VK itself allows more; the composer and the reply path share this. */
export const OUTBOUND_TEXT_MAX = 4000;

/** Largest positive int32. Zero would turn VK dedup off. */
const INT32_MAX = 2_147_483_647;

/**
 * Error 100 whose text names `reply_to`, including "cannot reply this message".
 * Other codes, including captcha and flood, are not retried.
 */
const REPLY_REJECTED = /reply_to|cannot reply|can't reply/i;

export type OutboundRefuseReason = "empty" | "too-long" | "excluded" | "missing";

/** Refusal before `messages.send`. The database is unchanged. */
export class OutboundRefuseError extends Error {
  readonly reason: OutboundRefuseReason;

  constructor(reason: OutboundRefuseReason) {
    super(refuseText(reason));
    this.name = "OutboundRefuseError";
    this.reason = reason;
  }
}

/** `VkMethods` satisfies this. Tests pass a stub and never call the network. */
export interface VkOutbound {
  send(input: SendMessageInput): Promise<number>;
}

export interface CreateOutboundSendOptions {
  db: Sqlite;
  vk: VkOutbound;
  /** Unix seconds for the stored row. Defaults to the current time. */
  now?: () => number;
  /** Non-zero int32. Defaults to a cryptographic draw from 1 to 2^31−1. */
  randomId?: () => number;
}

export interface OutboundInput {
  peerId: number;
  text: string;
  /** `vk_message_id` of the message being answered. Omitted for a plain send. */
  replyTo?: number;
  tgChatId?: number;
  tgMessageId?: number;
}

export interface OutboundSend {
  /**
   * Send `text` into `peerId`. Returns the stored outbound row.
   * Throws `OutboundRefuseError` when the text or the peer is refused.
   * A VK error is rethrown and leaves no new row.
   */
  send(input: OutboundInput): Promise<Message>;
}

export function createOutboundSend(options: CreateOutboundSendOptions): OutboundSend {
  const now = options.now ?? (() => Math.floor(Date.now() / 1000));
  const nextRandomId = options.randomId ?? defaultRandomId;
  const db = options.db;
  const vk = options.vk;

  return {
    async send(input) {
      const peerId = requirePeerId(input.peerId);
      const text = requireText(input.text);
      const replyTo = optionalPositive(input.replyTo, "replyTo");
      const tgChatId = optionalInt(input.tgChatId, "tgChatId");
      const tgMessageId = optionalInt(input.tgMessageId, "tgMessageId");
      if (text.length === 0) throw new OutboundRefuseError("empty");
      if (text.length > OUTBOUND_TEXT_MAX) throw new OutboundRefuseError("too-long");

      const peer = getPeer(db, peerId);
      if (!peer) throw new OutboundRefuseError("missing");
      if (peer.excluded) throw new OutboundRefuseError("excluded");

      const createdAt = requireNow(now());
      const randomId = requireRandomId(nextRandomId());
      const vkMessageId = await deliver(vk, {
        peerId,
        message: text,
        randomId,
        ...(replyTo === undefined ? {} : { replyTo }),
      });

      return insertMessage(
        db,
        {
          peerId,
          vkMessageId,
          direction: "out",
          body: text,
          createdAt,
          tgChatId,
          tgMessageId,
          randomId,
        },
        createdAt,
      ).message;
    },
  };
}

async function deliver(vk: VkOutbound, input: SendMessageInput): Promise<number> {
  try {
    return await vk.send(input);
  } catch (error) {
    if (input.replyTo === undefined || !isReplyRejected(error)) throw error;
  }
  return vk.send({
    peerId: input.peerId,
    message: input.message,
    randomId: input.randomId,
  });
}

function isReplyRejected(error: unknown): boolean {
  return error instanceof VkApiError && error.code === 100 && REPLY_REJECTED.test(error.message);
}

function defaultRandomId(): number {
  return randomInt(1, INT32_MAX + 1);
}

function refuseText(reason: OutboundRefuseReason): string {
  switch (reason) {
    case "empty":
      return "Outbound text is empty";
    case "too-long":
      return "Outbound text is longer than 4000 characters";
    case "excluded":
      return "Peer is excluded";
    case "missing":
      return "Peer is missing";
  }
}

function requirePeerId(value: number): number {
  if (!Number.isSafeInteger(value)) throw new TypeError("peerId must be a safe integer");
  return value;
}

function requireText(value: string): string {
  if (typeof value !== "string") throw new TypeError("text must be a string");
  return value;
}

function optionalPositive(value: number | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive integer`);
  }
  return value;
}

function optionalInt(value: number | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value)) throw new TypeError(`${name} must be a safe integer`);
  return value;
}

function requireNow(value: number): number {
  if (!Number.isSafeInteger(value)) throw new TypeError("now must be a safe integer");
  return value;
}

function requireRandomId(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > INT32_MAX) {
    throw new TypeError("random_id must be a non-zero int32");
  }
  return value;
}
