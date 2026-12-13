import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { findMessageByTelegram, insertMessage, listMessages } from "../db/messages.js";
import { openDatabase } from "../db/open.js";
import { getPeer, listPeers, setPeerFlags, upsertPeer } from "../db/peers.js";
import type { PushApi } from "../tg/push.js";
import { createPush } from "../tg/push.js";
import type { Inbound } from "../vk/events.js";
import { createIngest, type Ingest, type IngestNames } from "./ingest.js";

type Bridge = ReturnType<typeof openDatabase>;

const NOW = 1_700_000_000;
const SENT_AT = 1_700_000_100;
const OWNER_ID = 42;
const BASE_URL = "https://bridge.example";

const PHOTO = [
  {
    type: "photo",
    photo: {
      sizes: [{ type: "m", url: "https://cdn.example/a.jpg", width: 100, height: 80 }],
    },
  },
];
const PHOTO_HTML = 'фото: <a href="https://cdn.example/a.jpg">фото</a>';

interface Sent {
  chatId: number;
  text: string;
}

interface Rig {
  ingest: Ingest;
  sent: Sent[];
  resolvePeerTitle: ReturnType<typeof vi.fn>;
  resolveSenderName: ReturnType<typeof vi.fn>;
}

describe("createIngest", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", () => {
      throw new Error("network is disabled in ingest tests");
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("pushes an incoming message, records the telegram id, and resolves names once", async () => {
    await withMemory(async (db) => {
      const rig = createRig(db, {
        titles: { 7: "Аня" },
        senders: { 7: "Аня" },
      });

      const result = await rig.ingest.handle(
        event({
          peerId: 7,
          vkMessageId: 11,
          senderVkId: 7,
          text: "привет",
          attachments: PHOTO,
          titleHint: "устарело",
          randomId: 5,
        }),
      );

      expect(result.action).toBe("pushed");
      expect(result.reason).toBeUndefined();
      expect(result.message).toMatchObject({
        peerId: 7,
        vkMessageId: 11,
        direction: "in",
        senderVkId: 7,
        senderName: "Аня",
        body: "привет",
        extra: PHOTO_HTML,
        createdAt: SENT_AT,
        tgChatId: OWNER_ID,
        tgMessageId: 701,
        randomId: 5,
      });
      expect(rig.resolvePeerTitle).toHaveBeenCalledTimes(1);
      expect(rig.resolvePeerTitle).toHaveBeenCalledWith(7);
      expect(rig.resolveSenderName).toHaveBeenCalledTimes(1);
      expect(rig.resolveSenderName).toHaveBeenCalledWith(7);
      expect(rig.sent).toHaveLength(1);
      expect(rig.sent[0]).toMatchObject({ chatId: OWNER_ID });
      expect(rig.sent[0]?.text).toContain("<b>Аня</b>");
      expect(rig.sent[0]?.text).toContain("Аня:");
      expect(rig.sent[0]?.text).toContain(PHOTO_HTML);
      expect(rig.sent[0]?.text).toContain("https://web.vk.me/convo/7");
      expect(rig.sent[0]?.text).not.toContain("устарело");
      expect(findMessageByTelegram(db, OWNER_ID, 701)?.vkMessageId).toBe(11);
      expect(getPeer(db, 7)).toMatchObject({
        title: "Аня",
        kind: "user",
        muted: false,
        excluded: false,
        lastText: "привет",
        lastAt: SENT_AT,
        updatedAt: NOW,
      });
    });
  });

  it("stores an outgoing message and does not push it", async () => {
    await withMemory(async (db) => {
      const rig = createRig(db, { titles: { 7: "Аня" }, senders: { 99: "Я" } });

      const result = await rig.ingest.handle(
        event({
          peerId: 7,
          vkMessageId: 12,
          outgoing: true,
          senderVkId: 99,
          text: "своё",
        }),
      );

      expect(result).toMatchObject({
        action: "stored",
        reason: "outgoing",
        message: {
          direction: "out",
          body: "своё",
          senderName: "Я",
          tgChatId: null,
          tgMessageId: null,
        },
      });
      expect(rig.sent).toEqual([]);
      expect(listMessages(db, 7).map((row) => row.vkMessageId)).toEqual([12]);
      expect(findMessageByTelegram(db, OWNER_ID, 701)).toBeNull();
    });
  });

  it("does not push a repeated vk message id and keeps the first row", async () => {
    await withMemory(async (db) => {
      const rig = createRig(db, { titles: { 7: "Аня" }, senders: { 7: "Аня" } });
      const first = await rig.ingest.handle(event({ peerId: 7, vkMessageId: 11, senderVkId: 7, text: "раз" }));
      const echo = await rig.ingest.handle(
        event({
          peerId: 7,
          vkMessageId: 11,
          senderVkId: 7,
          text: "эхо",
          sentAt: SENT_AT + 50,
        }),
      );

      expect(first.action).toBe("pushed");
      expect(echo).toMatchObject({
        action: "stored",
        reason: "duplicate",
        message: { id: first.message?.id, body: "раз", tgMessageId: 701 },
      });
      expect(rig.sent).toHaveLength(1);
      expect(getPeer(db, 7)).toMatchObject({ lastText: "раз", lastAt: SENT_AT });
      expect(rig.resolvePeerTitle).toHaveBeenCalledTimes(1);
    });
  });

  it("keeps an outbound row's telegram ids when the same vk id arrives again", async () => {
    await withMemory(async (db) => {
      upsertPeer(db, { peerId: 7, title: "Аня", now: 1 });
      insertMessage(
        db,
        {
          peerId: 7,
          vkMessageId: 11,
          direction: "out",
          body: "мой ответ",
          createdAt: 50,
          tgChatId: OWNER_ID,
          tgMessageId: 3,
          randomId: 4,
        },
        1,
      );
      const rig = createRig(db, { titles: { 7: "Аня" }, senders: { 99: "Я" } });

      const echo = await rig.ingest.handle(
        event({ peerId: 7, vkMessageId: 11, outgoing: true, senderVkId: 99, text: "эхо" }),
      );

      expect(echo).toMatchObject({
        action: "stored",
        reason: "duplicate",
        message: { body: "мой ответ", direction: "out", tgChatId: OWNER_ID, tgMessageId: 3 },
      });
      expect(rig.sent).toEqual([]);
      expect(findMessageByTelegram(db, OWNER_ID, 3)?.body).toBe("мой ответ");
    });
  });

  it("stores a muted incoming message and does not push it", async () => {
    await withMemory(async (db) => {
      upsertPeer(db, { peerId: 2_000_000_001, title: "Класс", now: 1 });
      setPeerFlags(db, 2_000_000_001, { muted: true }, 2);
      const rig = createRig(db, { titles: { 2_000_000_001: "Класс" }, senders: { 15: "Ира" } });

      const result = await rig.ingest.handle(
        event({
          peerId: 2_000_000_001,
          vkMessageId: 4,
          senderVkId: 15,
          text: "тихо",
        }),
      );

      expect(result).toMatchObject({
        action: "stored",
        reason: "muted",
        message: { direction: "in", body: "тихо", senderName: "Ира", tgMessageId: null },
      });
      expect(rig.sent).toEqual([]);
      expect(rig.resolvePeerTitle).not.toHaveBeenCalled();
      expect(getPeer(db, 2_000_000_001)).toMatchObject({
        muted: true,
        excluded: false,
        lastText: "тихо",
        lastAt: SENT_AT,
      });
      expect(listPeers(db).map((peer) => peer.peerId)).toEqual([2_000_000_001]);
    });
  });

  it("stores an excluded incoming message and does not push it", async () => {
    await withMemory(async (db) => {
      upsertPeer(db, { peerId: -4, title: "Клуб", now: 1 });
      setPeerFlags(db, -4, { excluded: true }, 2);
      const rig = createRig(db, { titles: { [-4]: "Клуб" }, senders: { 15: "Петя" } });

      const result = await rig.ingest.handle(
        event({ peerId: -4, vkMessageId: 8, senderVkId: 15, text: "скрыто" }),
      );

      expect(result).toMatchObject({
        action: "stored",
        reason: "excluded",
        message: { direction: "in", body: "скрыто", tgChatId: null, tgMessageId: null },
      });
      expect(rig.sent).toEqual([]);
      expect(getPeer(db, -4)).toMatchObject({ excluded: true, lastText: "скрыто" });
      expect(listPeers(db)).toEqual([]);
    });
  });

  it("pushes with the peer id when the name is unknown and does not wait for another lookup", async () => {
    await withMemory(async (db) => {
      const rig = createRig(db, {
        titles: { 8: "8" },
        senders: { 8: "8" },
      });

      const result = await rig.ingest.handle(
        event({
          peerId: 8,
          vkMessageId: 1,
          senderVkId: 8,
          text: "без имени",
          titleHint: "Черновик",
        }),
      );

      expect(result.action).toBe("pushed");
      expect(rig.resolvePeerTitle).toHaveBeenCalledTimes(1);
      expect(rig.sent).toHaveLength(1);
      expect(rig.sent[0]?.text.startsWith("<b>8</b>")).toBe(true);
      expect(rig.sent[0]?.text).not.toContain("Черновик");
      expect(getPeer(db, 8)?.title).toBe("8");
    });
  });

  it("still pushes when the name lookup throws, and does not retry it", async () => {
    await withMemory(async (db) => {
      const rig = createRig(db, {
        titleImpl: async () => {
          throw new Error("vk down");
        },
        senderImpl: async () => {
          throw new Error("vk down");
        },
      });

      const result = await rig.ingest.handle(
        event({ peerId: 9, vkMessageId: 2, senderVkId: 30, text: "живо" }),
      );

      expect(result.action).toBe("pushed");
      expect(result.message).toMatchObject({ senderName: null, tgMessageId: 701 });
      expect(rig.resolvePeerTitle).toHaveBeenCalledTimes(1);
      expect(rig.resolveSenderName).toHaveBeenCalledTimes(1);
      expect(rig.sent[0]?.text).toContain("<b>9</b>");
      expect(rig.sent[0]?.text).toContain("\n30:");
      expect(getPeer(db, 9)?.title).toBe("9");
    });
  });

  it("drops deleted and service events before any write", async () => {
    await withMemory(async (db) => {
      const rig = createRig(db, { titles: { 7: "Аня" }, senders: { 7: "Аня" } });

      const deleted = await rig.ingest.handle(event({ peerId: 7, vkMessageId: 1, deleted: true, text: "стёрто" }));
      const service = await rig.ingest.handle(
        event({ peerId: 7, vkMessageId: 2, service: true, text: "пригласил" }),
      );

      expect(deleted).toEqual({ action: "skipped", reason: "deleted", message: null });
      expect(service).toEqual({ action: "skipped", reason: "service", message: null });
      expect(rig.sent).toEqual([]);
      expect(rig.resolvePeerTitle).not.toHaveBeenCalled();
      expect(rig.resolveSenderName).not.toHaveBeenCalled();
      expect(getPeer(db, 7)).toBeNull();
      expect(listMessages(db, 7)).toEqual([]);
    });
  });

  it("dedupes per peer, so the same vk id in another dialog is pushed", async () => {
    await withMemory(async (db) => {
      const rig = createRig(db, {
        titles: { 7: "Аня", 8: "Боря" },
        senders: { 7: "Аня", 8: "Боря" },
      });

      await rig.ingest.handle(event({ peerId: 7, vkMessageId: 11, senderVkId: 7, text: "один" }));
      const other = await rig.ingest.handle(event({ peerId: 8, vkMessageId: 11, senderVkId: 8, text: "два" }));

      expect(other.action).toBe("pushed");
      expect(rig.sent).toHaveLength(2);
      expect(other.message?.tgMessageId).toBe(702);
    });
  });
});

function event(overrides: Partial<Inbound> & Pick<Inbound, "peerId" | "vkMessageId">): Inbound {
  return {
    outgoing: false,
    deleted: false,
    service: false,
    sentAt: SENT_AT,
    text: "привет",
    ...overrides,
  };
}

function createRig(
  db: Bridge,
  behavior: {
    titles?: Record<number, string>;
    senders?: Record<number, string>;
    titleImpl?: (peerId: number) => Promise<string>;
    senderImpl?: (senderVkId: number) => Promise<string>;
  },
): Rig {
  const titles = behavior.titles ?? {};
  const senders = behavior.senders ?? {};
  const resolvePeerTitle = vi.fn(async (peerId: number) => {
    if (behavior.titleImpl) return behavior.titleImpl(peerId);
    return titles[peerId] ?? String(peerId);
  });
  const resolveSenderName = vi.fn(async (senderVkId: number) => {
    if (behavior.senderImpl) return behavior.senderImpl(senderVkId);
    return senders[senderVkId] ?? String(senderVkId);
  });
  const names: IngestNames = { resolvePeerTitle, resolveSenderName };
  const sent: Sent[] = [];
  const api: PushApi = {
    async sendMessage(chatId, text) {
      sent.push({ chatId, text });
      return { message_id: 700 + sent.length, chat: { id: chatId } };
    },
  };
  const push = createPush({ ownerId: OWNER_ID, publicBaseUrl: BASE_URL, db, api });
  const ingest = createIngest({ db, names, push, now: () => NOW });
  return { ingest, sent, resolvePeerTitle, resolveSenderName };
}

function withMemory(run: (db: Bridge) => Promise<void>): Promise<void> {
  const db = openDatabase(":memory:");
  return run(db).finally(() => {
    db.close();
  });
}
