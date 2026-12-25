import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { findMessageByTelegram, insertMessage, listMessages } from "../db/messages.js";
import { openDatabase } from "../db/open.js";
import { getPeer, listPeers, setPeerFlags, upsertPeer } from "../db/peers.js";
import type { PushApi, PushInput } from "../tg/push.js";
import { createPush } from "../tg/push.js";
import { summarizeAttachments } from "../vk/attachments.js";
import type { Inbound } from "../vk/events.js";
import { parseMedia } from "../vk/media.js";
import { createIngest, type Ingest, type IngestMediaStore, type IngestNames } from "./ingest.js";
import { runVkLongPoll } from "../vk/longpoll.js";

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

  it("keeps the row undelivered when telegram send fails and does not throw", async () => {
    await withMemory(async (db) => {
      const names: IngestNames = {
        resolvePeerTitle: async () => "Аня",
        resolveSenderName: async () => "Аня",
      };
      const push = createPush({
        ownerId: OWNER_ID,
        publicBaseUrl: BASE_URL,
        db,
        api: {
          async sendMessage() {
            throw new Error("telegram down");
          },
        },
      });
      const ingest = createIngest({ db, names, push, now: () => NOW });
      const result = await ingest.handle(
        event({ peerId: 7, vkMessageId: 11, senderVkId: 7, text: "привет" }),
      );
      expect(result).toMatchObject({
        action: "stored",
        reason: "undelivered",
        message: { body: "привет", tgMessageId: null },
      });
      expect(listMessages(db, 7)).toHaveLength(1);
    });
  });

  it("retries already-stored incoming text and media rows without duplicating a later send", async () => {
    await withMemory(async (db) => {
      upsertPeer(db, { peerId: 7, title: "Аня", now: 1 });
      const text = insertMessage(db, {
        peerId: 7,
        vkMessageId: 11,
        direction: "in",
        senderName: "Аня",
        body: "после сбоя",
        createdAt: NOW - 60,
      });
      const media = insertMessage(db, {
        peerId: 7,
        vkMessageId: 12,
        direction: "in",
        senderName: "Аня",
        body: "",
        extra: PHOTO_HTML,
        media: JSON.stringify([{ kind: "photo", ownerId: 1, id: 2 }]),
        createdAt: NOW - 30,
      });
      insertMessage(db, {
        peerId: 7,
        vkMessageId: 13,
        direction: "in",
        body: "старое",
        createdAt: NOW - 8 * 24 * 60 * 60,
      });
      const rig = createRig(db, { titles: { 7: "Аня" }, senders: { 7: "Аня" } });

      await rig.ingest.retryUndelivered();
      expect(rig.sent).toHaveLength(2);
      expect(rig.sent[0]?.text).toContain("после сбоя");
      expect(rig.sent[1]?.text).toContain(PHOTO_HTML);
      expect(listMessages(db, 7).find((row) => row.id === text.message.id)?.tgMessageId).toBe(701);
      expect(listMessages(db, 7).find((row) => row.id === media.message.id)?.tgMessageId).toBe(702);

      await rig.ingest.retryUndelivered();
      const echo = await rig.ingest.handle(
        event({ peerId: 7, vkMessageId: 11, senderVkId: 7, text: "эхо" }),
      );
      expect(echo.reason).toBe("duplicate");
      expect(rig.sent).toHaveLength(2);
    });
  });

  it("does not stop the long poll loop when telegram send fails", async () => {
    await withMemory(async (db) => {
      const names: IngestNames = {
        resolvePeerTitle: async () => "Аня",
        resolveSenderName: async () => "Аня",
      };
      let sends = 0;
      const push = createPush({
        ownerId: OWNER_ID,
        publicBaseUrl: BASE_URL,
        db,
        api: {
          async sendMessage() {
            sends += 1;
            throw new Error("HttpError: Network request for 'sendMessage' failed!");
          },
        },
      });
      const ingest = createIngest({ db, names, push, now: () => NOW });
      const controller = new AbortController();
      let checks = 0;

      await runVkLongPoll({
        db,
        signal: controller.signal,
        sleep: async () => undefined,
        log: () => undefined,
        methods: {
          async getLongPollServer() {
            return { server: "queue.vk.ru/im1", key: "k", ts: "10", pts: "1" };
          },
          async getLongPollHistory() {
            throw new Error("history was not expected");
          },
        },
        fetch: async () => {
          checks += 1;
          if (checks === 1) {
            return new Response(
              JSON.stringify({
                ts: "11",
                updates: [[4, 21, 0, 7, SENT_AT, "после сети", {}]],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          controller.abort();
          throw new DOMException("The operation was aborted", "AbortError");
        },
        onEvent: async (event) => {
          await ingest.handle(event);
        },
      });

      expect(sends).toBe(1);
      expect(checks).toBe(2);
      expect(listMessages(db, 7)[0]).toMatchObject({ body: "после сети", tgMessageId: null });
    });
  });
});

const MIB = 1024 * 1024;
const CAP_FILE = 50 * MIB;
const CAP_IMAGE = 10 * MIB;
const DATA_DIR = "/tmp/vk2tg-ingest-media";
const PHOTO_URL = "https://sun9-1.userapi.com/base.jpg?as=1&from=2&quality=3&u=4";
const DOC_URL = "https://vk.ru/doc3_7?api=1&dl=1&hash=doc-hash&no_preview=1";
const MP4_URL = "https://vkvd1.okcdn.ru/720.mp4?expires=1&sig=cdn-sig";
const CIRCLE_URL = "https://vkvd2.okcdn.ru/480.mp4?expires=2";
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]);

const fullPhoto = {
  type: "photo",
  photo: {
    id: 55,
    owner_id: -200,
    sizes: [{ type: "base", url: PHOTO_URL, width: 1280, height: 720 }],
  },
};

const fullPoll = {
  type: "poll",
  poll: {
    id: 15,
    owner_id: 42,
    question: "Куда?",
    votes: 0,
    answers: [],
    multiple: false,
    anonymous: true,
    can_vote: true,
    closed: false,
    disable_unvote: false,
    is_board: false,
  },
};

describe("createIngest media", () => {
  let network: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    network = vi.fn(() => {
      throw new Error("network is disabled in ingest tests");
    });
    vi.stubGlobal("fetch", network);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("stores a full photo and a poll without getById, and does not download the poll", async () => {
    await withMemory(async (db) => {
      const download = fileFetch(JPEG, "image/jpeg");
      const rig = openMedia(db, { download });
      const attachments = [fullPhoto, fullPoll];
      const models = parseMedia(attachments).map((item) => item.model);

      const result = await rig.ingest.handle(
        event({ peerId: 7, vkMessageId: 11, senderVkId: 7, text: "смотри", attachments }),
      );

      expect(result.action).toBe("pushed");
      expect(result.message?.extra).toBe(summarizeAttachments(attachments, 7).fragments.join("\n"));
      expect(result.message?.media).toBe(JSON.stringify(models));
      expect(result.message?.media).not.toContain(PHOTO_URL);
      expect(result.message?.media).not.toContain("downloadUrl");
      expect(download).toHaveBeenCalledTimes(1);
      expect(download.mock.calls[0]?.[0]).toBe(PHOTO_URL);
      expect(rig.save).toHaveBeenCalledTimes(1);
      expect(rig.save).toHaveBeenCalledWith(db, DATA_DIR, {
        messageId: result.message?.id,
        attachIndex: 0,
        bytes: JPEG,
        contentType: "image/jpeg",
        storedAt: NOW,
        kind: "photo",
      });
      const pushed = pushPayload(rig.send.mock.calls[0]?.[0]);
      expect(pushed.messageRowId).toBe(result.message?.id);
      expect(pushed.media).toEqual(models);
      expect(JSON.stringify(pushed.media)).not.toContain(PHOTO_URL);
      expect(JSON.stringify(pushed.media)).not.toContain("http");
      expect(network).not.toHaveBeenCalled();
      expect(mediaFileCount(db)).toBe(0);
    });
  });

  it("loads a bare attach1 with one getById and downloads that file", async () => {
    await withMemory(async (db) => {
      const download = fileFetch(JPEG, "image/jpeg");
      const loaded = { id: 21, attachments: [fullPhoto] };
      const getById = vi.fn(async (id: number) => {
        expect(id).toBe(21);
        return loaded;
      });
      const rig = openMedia(db, { download, getById });

      const result = await rig.ingest.handle(
        event({
          peerId: 7,
          vkMessageId: 21,
          senderVkId: 7,
          text: "id",
          attachments: { attach1_type: "photo", attach1: "3_4" },
        }),
      );

      expect(getById).toHaveBeenCalledTimes(1);
      expect(getById).toHaveBeenCalledWith(21);
      expect(result.message?.extra).toBe("фото");
      expect(JSON.parse(result.message?.media ?? "null")).toEqual(
        parseMedia(loaded).map((item) => item.model),
      );
      expect(result.message?.media).not.toContain(PHOTO_URL);
      expect(download).toHaveBeenCalledTimes(1);
      expect(download.mock.calls[0]?.[0]).toBe(PHOTO_URL);
      expect(rig.save).toHaveBeenCalledTimes(1);
      expect(rig.save.mock.calls[0]?.[2]).toMatchObject({ attachIndex: 0, kind: "photo" });
      expect(network).not.toHaveBeenCalled();
    });
  });

  it("does not download a duplicate vk message", async () => {
    await withMemory(async (db) => {
      const download = fileFetch(JPEG, "image/jpeg");
      const rig = openMedia(db, { download });
      const first = await rig.ingest.handle(
        event({ peerId: 7, vkMessageId: 11, senderVkId: 7, attachments: [fullPhoto] }),
      );
      const echo = await rig.ingest.handle(
        event({
          peerId: 7,
          vkMessageId: 11,
          senderVkId: 7,
          text: "эхо",
          attachments: [fullPhoto],
        }),
      );

      expect(first.action).toBe("pushed");
      expect(echo).toMatchObject({
        action: "stored",
        reason: "duplicate",
        message: { id: first.message?.id, body: "привет" },
      });
      expect(download).toHaveBeenCalledTimes(1);
      expect(rig.save).toHaveBeenCalledTimes(1);
      expect(rig.send).toHaveBeenCalledTimes(1);
    });
  });

  it("keeps the row and skips the file when the known size is above the cap", async () => {
    await withMemory(async (db) => {
      const download = fileFetch(JPEG, "application/pdf");
      const rig = openMedia(db, { download });
      const doc = {
        type: "doc",
        doc: {
          id: 7,
          owner_id: 3,
          title: "big.pdf",
          size: CAP_FILE + 1,
          ext: "pdf",
          url: DOC_URL,
        },
      };

      const result = await rig.ingest.handle(
        event({ peerId: 7, vkMessageId: 30, senderVkId: 7, text: "файл", attachments: [doc] }),
      );

      expect(result.action).toBe("pushed");
      expect(result.message?.id).toBeGreaterThan(0);
      expect(JSON.parse(result.message?.media ?? "null")).toEqual(
        parseMedia([doc]).map((item) => item.model),
      );
      expect(result.message?.media).not.toContain(DOC_URL);
      expect(result.message?.media).toContain(String(CAP_FILE + 1));
      expect(download).not.toHaveBeenCalled();
      expect(rig.save).not.toHaveBeenCalled();
      expect(mediaFileCount(db)).toBe(0);
      expect(listMessages(db, 7)).toHaveLength(1);
      const pushed = pushPayload(rig.send.mock.calls[0]?.[0]);
      expect(pushed.messageRowId).toBe(result.message?.id);
      expect(JSON.stringify(pushed.media)).not.toContain(DOC_URL);

      const exact = {
        type: "doc",
        doc: { id: 8, owner_id: 3, title: "fit.pdf", size: CAP_FILE, ext: "pdf", url: DOC_URL },
      };
      await rig.ingest.handle(
        event({ peerId: 7, vkMessageId: 31, senderVkId: 7, attachments: [exact] }),
      );
      expect(download).toHaveBeenCalledTimes(1);
      expect(rig.save).toHaveBeenCalledTimes(1);
    });
  });

  it("does not save a video or a circle when Content-Length is above the cap", async () => {
    await withMemory(async (db) => {
      const video = oversizedFetch();
      const rig = openMedia(db, { download: video.fetchImpl });
      const stored = await rig.ingest.handle(
        event({
          peerId: 7,
          vkMessageId: 40,
          senderVkId: 7,
          attachments: [
            {
              type: "video",
              video: {
                id: 88,
                owner_id: 4242,
                duration: 64,
                width: 1280,
                height: 720,
                player: "https://vk.ru/video4242_88",
                files: { mp4_720: MP4_URL },
              },
            },
          ],
        }),
      );
      expect(stored.action).toBe("pushed");
      expect(stored.message?.media).not.toContain(MP4_URL);
      expect(stored.message?.media).toContain("https://vk.ru/video4242_88");
      // Node pulls a Response body once when fetch settles. The cap stops the rest.
      expect(video.pulls()).toBe(1);
      expect(rig.save).not.toHaveBeenCalled();
      expect(mediaFileCount(db)).toBe(0);
      expect(listMessages(db, 7)).toHaveLength(1);

      const round = await rig.ingest.handle(
        event({
          peerId: 7,
          vkMessageId: 41,
          senderVkId: 7,
          attachments: [
            {
              type: "video_message",
              video_message: {
                id: 5,
                owner_id: 9,
                duration: 3,
                width: 480,
                height: 480,
                files: { mp4_480: CIRCLE_URL },
              },
            },
          ],
        }),
      );
      expect(round.action).toBe("pushed");
      expect(round.message?.media).not.toContain(CIRCLE_URL);
      expect(video.pulls()).toBe(2);
      expect(rig.save).not.toHaveBeenCalled();
    });
  });

  it("uses the image cap for a photo and the file cap for a sticker", async () => {
    await withMemory(async (db) => {
      const photo = oversizedFetch(CAP_IMAGE + 1);
      const rig = openMedia(db, { download: photo.fetchImpl });
      await rig.ingest.handle(
        event({ peerId: 7, vkMessageId: 50, senderVkId: 7, attachments: [fullPhoto] }),
      );
      expect(photo.pulls()).toBe(1);
      expect(rig.save).not.toHaveBeenCalled();
      expect(listMessages(db, 7)).toHaveLength(1);
    });

    await withMemory(async (db) => {
      const sticker = oversizedFetch(CAP_IMAGE + 1);
      const rig = openMedia(db, { download: sticker.fetchImpl });
      await rig.ingest.handle(
        event({
          peerId: 7,
          vkMessageId: 51,
          senderVkId: 7,
          attachments: [
            {
              type: "sticker",
              sticker: {
                sticker_id: 3145,
                product_id: 90,
                images: [{ url: "https://vk.ru/sticker/1-3145-512.png", width: 512, height: 512 }],
              },
            },
          ],
        }),
      );
      expect(sticker.pulls()).toBeGreaterThan(1);
      expect(rig.save).not.toHaveBeenCalled();
      expect(listMessages(db, 7)).toHaveLength(1);
    });
  });

  it("saves an outgoing file and does not push it", async () => {
    await withMemory(async (db) => {
      const download = fileFetch(JPEG, "image/jpeg");
      const rig = openMedia(db, { download });

      const result = await rig.ingest.handle(
        event({
          peerId: 7,
          vkMessageId: 12,
          outgoing: true,
          senderVkId: 99,
          text: "своё",
          attachments: [fullPhoto],
        }),
      );

      expect(result).toMatchObject({ action: "stored", reason: "outgoing" });
      expect(result.message?.media).toBe(JSON.stringify(parseMedia([fullPhoto]).map((item) => item.model)));
      expect(download).toHaveBeenCalledTimes(1);
      expect(rig.save).toHaveBeenCalledTimes(1);
      expect(rig.save.mock.calls[0]?.[2]).toMatchObject({ kind: "photo", messageId: result.message?.id });
      expect(rig.send).not.toHaveBeenCalled();
      expect(rig.sent).toEqual([]);
    });
  });

  it("keeps the row when the download fails", async () => {
    await withMemory(async (db) => {
      const download = vi.fn<typeof fetch>(async () => {
        throw new Error("cdn down");
      });
      const rig = openMedia(db, { download });

      const result = await rig.ingest.handle(
        event({ peerId: 7, vkMessageId: 60, senderVkId: 7, text: "мимо", attachments: [fullPhoto] }),
      );

      expect(result.action).toBe("pushed");
      expect(result.message?.media).toBe(JSON.stringify(parseMedia([fullPhoto]).map((item) => item.model)));
      expect(rig.save).not.toHaveBeenCalled();
      expect(mediaFileCount(db)).toBe(0);
      expect(listMessages(db, 7)).toHaveLength(1);
      expect(network).not.toHaveBeenCalled();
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

function openMedia(
  db: Bridge,
  hooks: {
    download: typeof fetch;
    getById?: (vkMessageId: number) => Promise<unknown>;
  },
) {
  const resolvePeerTitle = vi.fn(async () => "Аня");
  const resolveSenderName = vi.fn(async (senderVkId: number) => (senderVkId === 99 ? "Я" : "Аня"));
  const names: IngestNames = { resolvePeerTitle, resolveSenderName };
  const sent: { chatId: number; text: string }[] = [];
  const api: PushApi = {
    async sendMessage(chatId, text) {
      sent.push({ chatId, text });
      return { message_id: 700 + sent.length, chat: { id: chatId } };
    },
  };
  const push = createPush({ ownerId: OWNER_ID, publicBaseUrl: BASE_URL, db, api });
  const send = vi.spyOn(push, "send");
  const save = vi.fn<NonNullable<IngestMediaStore["save"]>>();
  const ingest = createIngest({
    db,
    names,
    push,
    now: () => NOW,
    download: hooks.download,
    store: { dataDir: DATA_DIR, save },
    ...(hooks.getById ? { getById: hooks.getById } : {}),
  });
  return { ingest, save, send, sent };
}

function fileFetch(bytes: Uint8Array, contentType: string) {
  return vi.fn<typeof fetch>(async () => {
    return new Response(bytes, {
      status: 200,
      headers: {
        "content-type": contentType,
        "content-length": String(bytes.byteLength),
      },
    });
  });
}

function oversizedFetch(contentLength = CAP_FILE + 1): { fetchImpl: typeof fetch; pulls: () => number } {
  let pulls = 0;
  const fetchImpl: typeof fetch = async () => {
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        // Node pulls once when fetch settles. A later pull means the cap let the body through.
        if (pulls > 1) {
          controller.error(new Error("body was read after the size header"));
          return;
        }
        controller.enqueue(new Uint8Array([1, 2, 3, 4]));
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(contentLength),
      },
    });
  };
  return { fetchImpl, pulls: () => pulls };
}

function pushPayload(input: unknown): PushInput & { media?: unknown } {
  return input as PushInput & { media?: unknown };
}

function mediaFileCount(db: Bridge): number {
  const row = db.prepare<[], { n: number }>("SELECT COUNT(*) AS n FROM media_files").get();
  return row?.n ?? 0;
}
