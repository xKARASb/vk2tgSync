import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { findMessageByTelegram, listMessages } from "../db/messages.js";
import { openDatabase } from "../db/open.js";
import { getPeer, setPeerFlags, upsertPeer } from "../db/peers.js";
import { VkApiError, classifyApiError } from "../vk/errors.js";
import type { SendMessageInput } from "../vk/methods.js";
import {
  OUTBOUND_TEXT_MAX,
  OutboundRefuseError,
  createOutboundSend,
  type OutboundSend,
  type VkOutbound,
} from "./send.js";

type Bridge = ReturnType<typeof openDatabase>;

const NOW = 1_700_000_000;
const INT32_MAX = 2_147_483_647;

describe("createOutboundSend", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", () => {
      throw new Error("network is disabled in outbound tests");
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("stores an outbound row with a non-zero int32 random_id and optional telegram ids", async () => {
    await withMemory(async (db) => {
      upsertPeer(db, { peerId: 7, title: "Аня", now: 1 });
      const rig = fakeSend(async () => 4242);
      const send = createOutboundSend({ db, vk: rig.vk, now: () => NOW, randomId: () => 42 });

      const row = await send.send({
        peerId: 7,
        text: "привет",
        tgChatId: 5,
        tgMessageId: 8,
      });

      expect(row).toMatchObject({
        peerId: 7,
        vkMessageId: 4242,
        direction: "out",
        body: "привет",
        createdAt: NOW,
        tgChatId: 5,
        tgMessageId: 8,
        randomId: 42,
        senderVkId: null,
        senderName: null,
      });
      expect(rig.calls).toEqual([{ peerId: 7, message: "привет", randomId: 42 }]);
      expect(findMessageByTelegram(db, 5, 8)?.vkMessageId).toBe(4242);
      expect(getPeer(db, 7)).toMatchObject({ lastText: "привет", lastAt: NOW, updatedAt: NOW });
    });
  });

  it("passes reply_to through and keeps a muted peer", async () => {
    await withMemory(async (db) => {
      upsertPeer(db, { peerId: 2000000001, title: "Чат", now: 1 });
      setPeerFlags(db, 2000000001, { muted: true }, 2);
      const rig = fakeSend(async () => 9);
      const send = createOutboundSend({ db, vk: rig.vk, now: () => NOW, randomId: () => 3 });

      const row = await send.send({
        peerId: 2000000001,
        text: "в чат",
        replyTo: 77,
      });

      expect(row.direction).toBe("out");
      expect(row.tgChatId).toBeNull();
      expect(row.tgMessageId).toBeNull();
      expect(rig.calls).toEqual([
        { peerId: 2000000001, message: "в чат", randomId: 3, replyTo: 77 },
      ]);
      expect(getPeer(db, 2000000001)?.muted).toBe(true);
    });
  });

  it("retries once without reply_to when VK rejects it, and reuses random_id", async () => {
    await withMemory(async (db) => {
      upsertPeer(db, { peerId: -4, title: "Клуб", now: 1 });
      let draws = 0;
      const rig = fakeSend(async (input) => {
        if (input.replyTo !== undefined) {
          throw vkError(100, "One of the parameters specified was missing or invalid: reply_to is invalid");
        }
        return 55;
      });
      const send = createOutboundSend({
        db,
        vk: rig.vk,
        now: () => NOW,
        randomId: () => {
          draws += 1;
          return 11;
        },
      });

      const row = await send.send({ peerId: -4, text: "ещё раз", replyTo: 12, tgMessageId: 3 });

      expect(draws).toBe(1);
      expect(rig.calls.map((call) => call.replyTo)).toEqual([12, undefined]);
      expect(rig.calls.every((call) => call.randomId === 11)).toBe(true);
      expect(row).toMatchObject({ vkMessageId: 55, randomId: 11, tgMessageId: 3, tgChatId: null });
    });
  });

  it("retries the cannot-reply wording and does not retry a different error 100", async () => {
    await withMemory(async (db) => {
      upsertPeer(db, { peerId: 7, now: 1 });
      const rejected = vkError(
        100,
        "One of the parameters specified was missing or invalid: cannot reply this message",
      );
      const other = vkError(100, "One of the parameters specified was missing or invalid: message");

      const retry = fakeSend(async (input) => {
        if (input.replyTo !== undefined) throw rejected;
        return 1;
      });
      const send = createOutboundSend({ db, vk: retry.vk, now: () => NOW, randomId: () => 8 });
      await expect(send.send({ peerId: 7, text: "retry", replyTo: 1 })).resolves.toMatchObject({
        vkMessageId: 1,
        body: "retry",
      });
      expect(retry.calls).toHaveLength(2);
      expect(retry.calls[1]?.replyTo).toBeUndefined();

      const stuck = fakeSend(async () => {
        throw other;
      });
      const once = createOutboundSend({ db, vk: stuck.vk, now: () => NOW, randomId: () => 8 });
      await expect(once.send({ peerId: 7, text: "нет", replyTo: 1 })).rejects.toBe(other);
      expect(stuck.calls).toHaveLength(1);
      expect(listMessages(db, 7).map((message) => message.body)).toEqual(["retry"]);
    });
  });

  it("stores nothing when the plain retry also fails", async () => {
    await withMemory(async (db) => {
      upsertPeer(db, { peerId: 7, now: 1 });
      const first = vkError(100, "cannot reply this message");
      const second = vkError(15, "Access denied");
      let attempt = 0;
      const rig = fakeSend(async () => {
        attempt += 1;
        throw attempt === 1 ? first : second;
      });
      const send = createOutboundSend({ db, vk: rig.vk, now: () => NOW, randomId: () => 4 });

      await expect(send.send({ peerId: 7, text: "ой", replyTo: 9 })).rejects.toBe(second);
      expect(rig.calls).toHaveLength(2);
      expect(rig.calls[1]?.replyTo).toBeUndefined();
      expect(listMessages(db, 7)).toEqual([]);
      expect(getPeer(db, 7)?.lastText).toBeNull();
    });
  });

  it("does not retry or store a row when VK fails without rejecting reply_to", async () => {
    await withMemory(async (db) => {
      upsertPeer(db, { peerId: 7, now: 1 });
      const error = vkError(15, "Access denied");
      const rig = fakeSend(async () => {
        throw error;
      });
      const send = createOutboundSend({ db, vk: rig.vk, now: () => NOW, randomId: () => 4 });

      await expect(send.send({ peerId: 7, text: "нет", replyTo: 9 })).rejects.toBe(error);
      await expect(send.send({ peerId: 7, text: "тоже" })).rejects.toThrow(/VK API 15/);
      expect(rig.calls).toHaveLength(2);
      expect(listMessages(db, 7)).toEqual([]);
    });
  });

  it("refuses empty text and text longer than 4000 without calling VK", async () => {
    await withMemory(async (db) => {
      upsertPeer(db, { peerId: 7, now: 1 });
      let nextId = 0;
      const rig = fakeSend(async () => {
        nextId += 1;
        return nextId;
      });
      const send = createOutboundSend({ db, vk: rig.vk, now: () => NOW, randomId: () => 1 });
      const exact = "я".repeat(OUTBOUND_TEXT_MAX);

      await expect(refuse(send, "")).resolves.toBe("empty");
      await expect(refuse(send, "я".repeat(OUTBOUND_TEXT_MAX + 1))).resolves.toBe("too-long");
      await expect(send.send({ peerId: 7, text: exact })).resolves.toMatchObject({ body: exact });
      await expect(send.send({ peerId: 7, text: " " })).resolves.toMatchObject({ body: " " });
      expect(rig.calls).toHaveLength(2);
      expect(listMessages(db, 7)).toHaveLength(2);
    });
  });

  it("refuses an excluded peer, including one that is also muted, and a missing peer", async () => {
    await withMemory(async (db) => {
      upsertPeer(db, { peerId: 7, now: 1 });
      upsertPeer(db, { peerId: 8, now: 1 });
      setPeerFlags(db, 7, { excluded: true }, 2);
      setPeerFlags(db, 8, { muted: true, excluded: true }, 2);
      const rig = fakeSend(async () => 1);
      const send = createOutboundSend({ db, vk: rig.vk, now: () => NOW, randomId: () => 1 });

      await expect(refuse(send, "да", 7)).resolves.toBe("excluded");
      await expect(refuse(send, "да", 8)).resolves.toBe("excluded");
      await expect(refuse(send, "да", 9)).resolves.toBe("missing");
      await expect(refuse(send, "", 9)).resolves.toBe("empty");
      expect(rig.calls).toHaveLength(0);
      expect(listMessages(db, 7)).toEqual([]);
      expect(getPeer(db, 7)?.lastText).toBeNull();
    });
  });

  it("draws a non-zero int32 when the caller does not supply one", async () => {
    await withMemory(async (db) => {
      upsertPeer(db, { peerId: 7, now: 1 });
      const rig = fakeSend(async () => 2);
      const send = createOutboundSend({ db, vk: rig.vk, now: () => NOW });

      await send.send({ peerId: 7, text: "раз" });
      await send.send({ peerId: 7, text: "два" });

      expect(rig.calls).toHaveLength(2);
      for (const call of rig.calls) {
        expect(Number.isInteger(call.randomId)).toBe(true);
        expect(call.randomId).toBeGreaterThanOrEqual(1);
        expect(call.randomId).toBeLessThanOrEqual(INT32_MAX);
      }
    });
  });

  it("rejects a zero random_id and a bad reply target before calling VK", async () => {
    await withMemory(async (db) => {
      upsertPeer(db, { peerId: 7, now: 1 });
      const rig = fakeSend(async () => 1);
      const send = createOutboundSend({ db, vk: rig.vk, now: () => NOW, randomId: () => 0 });

      await expect(send.send({ peerId: 7, text: "x" })).rejects.toThrow(/random_id/);
      const fixed = createOutboundSend({ db, vk: rig.vk, now: () => NOW, randomId: () => 5 });
      await expect(fixed.send({ peerId: 7, text: "x", replyTo: 0 })).rejects.toThrow(/replyTo/);
      expect(rig.calls).toHaveLength(0);
      expect(listMessages(db, 7)).toEqual([]);
    });
  });
});

function vkError(code: number, message: string): VkApiError {
  const classified = classifyApiError({ error: { error_code: code, error_msg: message } });
  if (!classified) throw new Error("fixture is not a VK API error");
  return new VkApiError(classified);
}

function fakeSend(handler: (input: SendMessageInput) => Promise<number>): {
  calls: SendMessageInput[];
  vk: VkOutbound;
} {
  const calls: SendMessageInput[] = [];
  return {
    calls,
    vk: {
      async send(input) {
        calls.push({ ...input });
        return handler(input);
      },
    },
  };
}

async function refuse(send: OutboundSend, text: string, peerId = 7): Promise<string> {
  try {
    await send.send({ peerId, text });
  } catch (error) {
    expect(error).toBeInstanceOf(OutboundRefuseError);
    return error instanceof OutboundRefuseError ? error.reason : "";
  }
  throw new Error("expected a refusal");
}

async function withMemory(run: (db: Bridge) => Promise<void>): Promise<void> {
  const db = openDatabase(":memory:");
  try {
    await run(db);
  } finally {
    db.close();
  }
}
