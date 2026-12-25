import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InputFile, type Bot } from "grammy";
import { afterEach, describe, expect, it, vi } from "vitest";
import { findMessageByTelegram, insertMessage, listMessages } from "../db/messages.js";
import { openDatabase } from "../db/open.js";
import { getPeer, setPeerFlags, upsertPeer } from "../db/peers.js";
import { readMediaFile, saveMediaFile } from "../media/store.js";
import { createBot } from "./bot.js";
import { formatMessage } from "./format.js";
import {
  createPush,
  registerPushCallbacks,
  type PushApi,
  type PushMediaReader,
  type SentPush,
} from "./push.js";
import { CAPTION_MAX_LENGTH, PHOTO_MAX_BYTES, UPLOAD_MAX_BYTES } from "./send-files.js";

const TOKEN = "0:test";
const OWNER_ID = 4242;
const STRANGER_ID = 7;
const BASE_URL = "https://bridge.example";
const COOKIE = "remixsid=super-secret-cookie; p=another-secret";
const BOT_TOKEN = "123456:super-secret-token";

const BOT_INFO = {
  id: 1,
  is_bot: true as const,
  first_name: "bridge",
  can_join_groups: false,
  can_read_all_group_messages: false,
  supports_guest_queries: false,
  supports_inline_queries: false,
  needs_inline_query_location: false,
  can_connect_to_business: false,
  has_main_web_app: false,
  has_topics_enabled: false,
  allows_users_to_create_topics: false,
  has_topic_sidebar: false,
  can_manage_bots: false,
  supports_join_request_queries: false,
};

type Bridge = ReturnType<typeof openDatabase>;
type TgUpdate = Parameters<Bot["handleUpdate"]>[0];

interface ApiCall {
  method: string;
  payload: Record<string, unknown>;
}

function withMemory(run: (db: Bridge) => Promise<void> | void): Promise<void> {
  const db = openDatabase(":memory:");
  const done = (async () => {
    await run(db);
  })();
  return done.finally(() => {
    try {
      db.close();
    } catch {
      // The failure test closes the handle before this cleanup.
    }
  });
}

function user(id: number) {
  return { id, is_bot: false, first_name: "User" };
}

function callbackUpdate(
  updateId: number,
  chatId: number,
  fromId: number,
  data: string,
  chatType: "private" | "group" = "private",
): TgUpdate {
  const chat =
    chatType === "private"
      ? { id: chatId, type: "private" as const, first_name: "User" }
      : { id: chatId, type: "group" as const, title: "Group" };
  return {
    update_id: updateId,
    callback_query: {
      id: `cb-${updateId}`,
      from: user(fromId),
      chat_instance: "instance",
      data,
      message: {
        message_id: 1,
        date: 1_700_000_000,
        chat,
        text: "post",
      },
    },
  };
}

function stubBot(failSend = false): { bot: Bot; calls: ApiCall[] } {
  const bot = createBot({ token: TOKEN, ownerId: OWNER_ID });
  bot.botInfo = BOT_INFO;
  const calls: ApiCall[] = [];
  bot.api.config.use((_prev, method, payload) => {
    const body = payload as Record<string, unknown>;
    calls.push({ method, payload: body });
    if (method === "sendMessage") {
      if (failSend) throw new Error("telegram down");
      const chatId = typeof body.chat_id === "number" ? body.chat_id : OWNER_ID;
      const sent: SentPush = {
        message_id: 501,
        chat: { id: chatId },
      };
      return Promise.resolve({
        ok: true,
        result: {
          ...sent,
          date: 1_700_000_000,
          chat: { id: chatId, type: "private", first_name: "Owner" },
          text: typeof body.text === "string" ? body.text : "",
        },
      } as never);
    }
    if (method === "answerCallbackQuery") {
      return Promise.resolve({ ok: true, result: true } as never);
    }
    throw new Error(`unexpected Bot API method ${method}`);
  });
  return { bot, calls };
}

function keyboardOf(call: ApiCall | undefined): unknown[][] {
  const markup = call?.payload.reply_markup as { inline_keyboard?: unknown[][] } | undefined;
  return markup?.inline_keyboard ?? [];
}

function pushApi(bot: Bot): PushApi {
  return bot.api;
}

describe("createPush", () => {
  const envKeys = ["TG_BOT_TOKEN", "TG_OWNER_ID", "VK_COOKIES", "PUBLIC_BASE_URL"] as const;
  const previous = new Map<string, string | undefined>();

  afterEach(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    previous.clear();
  });

  function plantSecrets() {
    for (const key of envKeys) previous.set(key, process.env[key]);
    process.env.TG_BOT_TOKEN = BOT_TOKEN;
    process.env.TG_OWNER_ID = String(OWNER_ID);
    process.env.VK_COOKIES = COOKIE;
    process.env.PUBLIC_BASE_URL = "https://secret.example";
  }

  it("sends the formatted HTML post with Mute, Exclude, and Open", async () => {
    plantSecrets();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network"));
    try {
      await withMemory(async (db) => {
        upsertPeer(db, { peerId: 10, title: "A < B", now: 1 });
        const inserted = insertMessage(db, {
          peerId: 10,
          vkMessageId: 3,
          direction: "in",
          senderName: "C & D",
          body: "x > y",
          createdAt: 1_700_000_100,
        });
        const { bot, calls } = stubBot();
        const fragment = 'фото: <a href="https://cdn.example/a.jpg?x=1&amp;y=2">a</a>';
        const input = {
          peerId: 10,
          title: "A < B",
          senderName: "C & D",
          text: "",
          attachments: [fragment],
        };
        const stored = await createPush({
          ownerId: OWNER_ID,
          publicBaseUrl: `${BASE_URL}/`,
          db,
          api: pushApi(bot),
        }).send({ ...input, messageRowId: inserted.message.id });

        expect(bot.isRunning()).toBe(false);
        expect(calls.map((call) => call.method)).toEqual(["sendMessage"]);
        const formatted = formatMessage(input);
        expect(calls[0]?.payload).toMatchObject({
          chat_id: OWNER_ID,
          text: formatted.text,
          parse_mode: "HTML",
        });
        expect(formatted.text).toContain(fragment);
        expect(formatted.text).not.toContain("&amp;amp;");
        expect(keyboardOf(calls[0])).toEqual([
          [
            { text: "Mute", callback_data: "m:10" },
            { text: "Exclude", callback_data: "x:10" },
            { text: "Open", web_app: { url: `${BASE_URL}/?peer=10` } },
          ],
          [{ text: "Сводка", callback_data: `s:10:${inserted.message.id}` }],
        ]);
        for (const row of keyboardOf(calls[0])) {
          for (const button of row) {
            const data = (button as { callback_data?: string }).callback_data;
            if (data) expect(Buffer.byteLength(data)).toBeLessThanOrEqual(64);
          }
        }
        expect(Buffer.byteLength(`s:2000000125:${Number.MAX_SAFE_INTEGER}`)).toBeLessThanOrEqual(64);
        expect(stored).toMatchObject({ tgChatId: OWNER_ID, tgMessageId: 501 });
        expect(findMessageByTelegram(db, OWNER_ID, 501)?.id).toBe(inserted.message.id);
        const posted = JSON.stringify(calls[0]?.payload);
        expect(posted).not.toContain(COOKIE);
        expect(posted).not.toContain(BOT_TOKEN);
        expect(posted).not.toContain("secret.example");
        expect(fetchSpy).not.toHaveBeenCalled();
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("shows Unmute when the peer is muted and keeps a negative peer id in the URL", async () => {
    await withMemory(async (db) => {
      upsertPeer(db, { peerId: -15, title: "Club", now: 1 });
      setPeerFlags(db, -15, { muted: true }, 2);
      const inserted = insertMessage(db, {
        peerId: -15,
        vkMessageId: 8,
        direction: "in",
        body: "hi",
        createdAt: 20,
      });
      const { bot, calls } = stubBot();
      await createPush({
        ownerId: OWNER_ID,
        publicBaseUrl: BASE_URL,
        db,
        api: pushApi(bot),
      }).send({
        messageRowId: inserted.message.id,
        peerId: -15,
        title: "Club",
        senderName: "Ann",
        text: "hi",
      });

      expect(keyboardOf(calls[0])).toEqual([
        [
          { text: "Unmute", callback_data: "u:-15" },
          { text: "Exclude", callback_data: "x:-15" },
          { text: "Open", web_app: { url: `${BASE_URL}/?peer=-15` } },
        ],
        [{ text: "Сводка", callback_data: `s:-15:${inserted.message.id}` }],
      ]);
      expect(Buffer.byteLength("m:2000000001")).toBeLessThanOrEqual(64);
      expect(Buffer.byteLength(`s:2000000125:${Number.MAX_SAFE_INTEGER}`)).toBeLessThanOrEqual(64);
    });
  });

  it("leaves the row unchanged when send fails and throws when the row is missing", async () => {
    await withMemory(async (db) => {
      upsertPeer(db, { peerId: 10, title: "Ann", now: 1 });
      setPeerFlags(db, 10, { muted: true }, 2);
      const inserted = insertMessage(db, {
        peerId: 10,
        vkMessageId: 1,
        direction: "in",
        body: "hi",
        createdAt: 30,
      });
      const failing = stubBot(true);
      await expect(
        createPush({
          ownerId: OWNER_ID,
          publicBaseUrl: BASE_URL,
          db,
          api: pushApi(failing.bot),
        }).send({
          messageRowId: inserted.message.id,
          peerId: 10,
          title: "Ann",
          senderName: "Ann",
          text: "hi",
        }),
      ).rejects.toThrow("telegram down");
      expect(listMessages(db, 10)[0]).toMatchObject({ tgChatId: null, tgMessageId: null });

      const { bot, calls } = stubBot();
      await expect(
        createPush({
          ownerId: OWNER_ID,
          publicBaseUrl: BASE_URL,
          db,
          api: pushApi(bot),
        }).send({
          messageRowId: 999,
          peerId: 10,
          title: "Ann",
          senderName: "Ann",
          text: "hi",
        }),
      ).rejects.toThrow("message 999 is missing");
      expect(calls).toHaveLength(1);
      expect(keyboardOf(calls[0])[0]?.[0]).toEqual({ text: "Unmute", callback_data: "u:10" });
      expect(listMessages(db, 10)).toHaveLength(1);
    });
  });
});

describe("registerPushCallbacks", () => {
  it("mutes, unmutes, and excludes, and answers again when the flag is already set", async () => {
    await withMemory(async (db) => {
      upsertPeer(db, { peerId: 10, title: "Ann", now: 1 });
      upsertPeer(db, { peerId: -4, title: "Group", now: 1 });
      upsertPeer(db, { peerId: 2_000_000_001, title: "Chat", now: 1 });
      const { bot, calls } = stubBot();
      registerPushCallbacks(bot, db);
      const later: string[] = [];
      bot.on("callback_query:data", (ctx) => {
        later.push(ctx.callbackQuery.data ?? "");
      });

      await bot.handleUpdate(callbackUpdate(1, OWNER_ID, OWNER_ID, "m:10"));
      expect(getPeer(db, 10)).toMatchObject({ muted: true, excluded: false });
      await bot.handleUpdate(callbackUpdate(2, OWNER_ID, OWNER_ID, "m:10"));
      expect(getPeer(db, 10)).toMatchObject({ muted: true, excluded: false });

      await bot.handleUpdate(callbackUpdate(3, OWNER_ID, OWNER_ID, "u:10"));
      expect(getPeer(db, 10)).toMatchObject({ muted: false, excluded: false });
      await bot.handleUpdate(callbackUpdate(4, OWNER_ID, OWNER_ID, "u:10"));
      expect(getPeer(db, 10)).toMatchObject({ muted: false });

      await bot.handleUpdate(callbackUpdate(5, OWNER_ID, OWNER_ID, "x:-4"));
      expect(getPeer(db, -4)).toMatchObject({ excluded: true, muted: false });
      await bot.handleUpdate(callbackUpdate(6, OWNER_ID, OWNER_ID, "x:-4"));
      expect(getPeer(db, -4)).toMatchObject({ excluded: true, muted: false });

      await bot.handleUpdate(callbackUpdate(7, OWNER_ID, OWNER_ID, "m:2000000001"));
      expect(getPeer(db, 2_000_000_001)).toMatchObject({ muted: true, excluded: false });

      expect(calls.map((call) => call.payload.text)).toEqual([
        "Чат заглушен",
        "Чат заглушен",
        "Звук включён",
        "Звук включён",
        "Чат исключён",
        "Чат исключён",
        "Чат заглушен",
      ]);
      expect(calls.every((call) => call.method === "answerCallbackQuery")).toBe(true);
      expect(calls[0]?.payload.callback_query_id).toBe("cb-1");
      expect(later).toEqual([]);
      expect(bot.isRunning()).toBe(false);
    });
  });

  it("answers for a missing peer and a non-canonical id without writing", async () => {
    await withMemory(async (db) => {
      const { bot, calls } = stubBot();
      registerPushCallbacks(bot, db);

      await bot.handleUpdate(callbackUpdate(1, OWNER_ID, OWNER_ID, "m:404"));
      await bot.handleUpdate(callbackUpdate(2, OWNER_ID, OWNER_ID, "u:01"));
      await bot.handleUpdate(callbackUpdate(3, OWNER_ID, OWNER_ID, `x:${"9".repeat(20)}`));

      expect(getPeer(db, 404)).toBeNull();
      expect(getPeer(db, 1)).toBeNull();
      expect(calls.map((call) => call.payload.text)).toEqual([
        "Чат не найден",
        "Некорректная кнопка",
        "Некорректная кнопка",
      ]);
    });
  });

  it("answers when the database fails and still reports the error", async () => {
    await withMemory(async (db) => {
      upsertPeer(db, { peerId: 10, title: "Ann", now: 1 });
      const { bot, calls } = stubBot();
      registerPushCallbacks(bot, db);
      db.close();

      await expect(bot.handleUpdate(callbackUpdate(1, OWNER_ID, OWNER_ID, "m:10"))).rejects.toThrow(
        /not open/,
      );
      expect(calls).toEqual([
        {
          method: "answerCallbackQuery",
          payload: { callback_query_id: "cb-1", text: "Не удалось обновить чат" },
        },
      ]);
    });
  });

  it("drops strangers and groups and leaves other callback data alone", async () => {
    await withMemory(async (db) => {
      upsertPeer(db, { peerId: 10, title: "Ann", now: 1 });
      const { bot, calls } = stubBot();
      const seen: string[] = [];
      registerPushCallbacks(bot, db);
      bot.on("callback_query:data", (ctx) => {
        seen.push(ctx.callbackQuery.data ?? "");
      });

      await bot.handleUpdate(callbackUpdate(1, STRANGER_ID, STRANGER_ID, "m:10"));
      await bot.handleUpdate(callbackUpdate(2, -100, OWNER_ID, "x:10", "group"));
      await bot.handleUpdate(callbackUpdate(3, OWNER_ID, OWNER_ID, "i:10"));
      await bot.handleUpdate(callbackUpdate(4, OWNER_ID, OWNER_ID, "s:10:1"));
      await bot.handleUpdate(callbackUpdate(5, OWNER_ID, OWNER_ID, "s:2000000125:9007199254740991"));

      expect(getPeer(db, 10)).toMatchObject({ muted: false, excluded: false });
      expect(calls).toEqual([]);
      expect(seen).toEqual(["i:10", "s:10:1", "s:2000000125:9007199254740991"]);
      expect(bot.isRunning()).toBe(false);
    });
  });
});

const STUB_DIR = "/tmp/vk2tg-push-stub";
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0x00]);
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47]);
const OGG = Uint8Array.from([0x4f, 0x67, 0x67, 0x53]);
const MP3 = Uint8Array.from([0xff, 0xfb, 0x90, 0x00]);
const MP4 = Uint8Array.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);
const PDF = Uint8Array.from([0x25, 0x50, 0x44, 0x46]);

interface RecordedCall {
  method: string;
  args: unknown[];
  ids: number[];
}

interface StoredStub {
  bytes: Uint8Array;
  contentType: string;
}

function seed(db: Bridge, media: unknown, peerId = 10): number {
  upsertPeer(db, { peerId, title: "Ann", now: 1 });
  const inserted = insertMessage(db, {
    peerId,
    vkMessageId: 3,
    direction: "in",
    senderName: "Ann",
    body: "",
    createdAt: 30,
    media: typeof media === "string" ? media : JSON.stringify(media),
  });
  return inserted.message.id;
}

function linkedIds(db: Bridge, messageId: number): number[] {
  return db
    .prepare<[number], { tg_message_id: number }>(
      "SELECT tg_message_id FROM message_tg WHERE message_id = ? ORDER BY tg_message_id",
    )
    .all(messageId)
    .map((row) => row.tg_message_id);
}

let nextTgId = 800;

function mediaApi(refuse: ReadonlySet<string> = new Set()): { api: PushApi; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  function allocate(chatId: number): SentPush {
    nextTgId += 1;
    return { message_id: nextTgId, chat: { id: chatId } };
  }
  function note(method: string, args: unknown[], ids: number[]): void {
    calls.push({ method, args, ids });
    if (refuse.has(method)) throw new Error(`${method} refused`);
  }
  const api: PushApi = {
    async sendMessage(chatId, text, extra) {
      const sent = allocate(chatId);
      note("sendMessage", [chatId, text, extra], [sent.message_id]);
      return sent;
    },
    async sendVoice(chatId, voice, extra) {
      const sent = allocate(chatId);
      note("sendVoice", [chatId, voice, extra], [sent.message_id]);
      return sent;
    },
    async sendAudio(chatId, audio, extra) {
      const sent = allocate(chatId);
      note("sendAudio", [chatId, audio, extra], [sent.message_id]);
      return sent;
    },
    async sendPhoto(chatId, photo, extra) {
      const sent = allocate(chatId);
      note("sendPhoto", [chatId, photo, extra], [sent.message_id]);
      return sent;
    },
    async sendVideo(chatId, video, extra) {
      const sent = allocate(chatId);
      note("sendVideo", [chatId, video, extra], [sent.message_id]);
      return sent;
    },
    async sendDocument(chatId, document, extra) {
      const sent = allocate(chatId);
      note("sendDocument", [chatId, document, extra], [sent.message_id]);
      return sent;
    },
    async sendMediaGroup(chatId, media, extra) {
      const sent = media.map(() => allocate(chatId));
      note(
        "sendMediaGroup",
        [chatId, media, extra],
        sent.map((item) => item.message_id),
      );
      return sent;
    },
  };
  return { api, calls };
}

function mapReader(files: ReadonlyMap<number, StoredStub>, seen?: number[]): PushMediaReader {
  return (_db, dataDir, messageId, index) => {
    seen?.push(index);
    expect(dataDir).toBeTypeOf("string");
    expect(messageId).toBeTypeOf("number");
    const file = files.get(index);
    if (!file) return null;
    return { bytes: Buffer.from(file.bytes), contentType: file.contentType, storedAt: 50 };
  };
}

function callMethods(calls: readonly RecordedCall[]): string[] {
  return calls.map((call) => call.method);
}

function textCall(calls: readonly RecordedCall[]): RecordedCall | undefined {
  return calls.find((call) => call.method === "sendMessage");
}

function textOf(call: RecordedCall | undefined): string {
  return typeof call?.args[1] === "string" ? call.args[1] : "";
}

function extraOf(call: RecordedCall | undefined): Record<string, unknown> {
  const extra = call?.args[2];
  return extra !== null && typeof extra === "object" ? (extra as Record<string, unknown>) : {};
}

function keyboardFrom(call: RecordedCall | undefined): unknown[][] {
  const markup = extraOf(call).reply_markup as { inline_keyboard?: unknown[][] } | undefined;
  return markup?.inline_keyboard ?? [];
}

function expectSilent(call: RecordedCall): void {
  const extra = extraOf(call);
  expect(extra.disable_notification).toBe(true);
  expect(extra).not.toHaveProperty("reply_markup");
}

async function expectFileSize(file: unknown, byteLength: number, filename: string): Promise<void> {
  expect(file).toBeInstanceOf(InputFile);
  const input = file as InputFile;
  expect(input.filename).toBe(filename);
  const raw = await input.toRaw();
  expect(raw).toBeInstanceOf(Uint8Array);
  expect((raw as Uint8Array).byteLength).toBe(byteLength);
}

async function expectBytes(file: unknown, bytes: Uint8Array, filename: string): Promise<void> {
  expect(file).toBeInstanceOf(InputFile);
  const input = file as InputFile;
  expect(input.filename).toBe(filename);
  expect(String(input.filename).startsWith("http://")).toBe(false);
  expect(String(input.filename).startsWith("https://")).toBe(false);
  const raw = await input.toRaw();
  expect(Buffer.from(raw as Uint8Array)).toEqual(Buffer.from(bytes));
}

async function withNetwork(run: () => Promise<void>): Promise<void> {
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network"));
  try {
    await run();
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    fetchSpy.mockRestore();
  }
}

describe("stored media", () => {
  it("does not read the environment or download a URL", () => {
    const source = readFileSync(new URL("./push.ts", import.meta.url), "utf8");
    expect(source.includes("process.env")).toBe(false);
    expect(source.includes("fetch(")).toBe(false);
    expect(source.includes("node:http")).toBe(false);
    expect(source.includes("node:https")).toBe(false);
    expect(source.includes("download.js")).toBe(false);
  });

  it("uploads an album, then voice, still images, and the document, then the post", async () => {
    await withNetwork(() =>
      withMemory(async (db) => {
        const media = [
          { kind: "photo", ownerId: 1, id: 1 },
          { kind: "voice", ownerId: 1, id: 9, duration: 3, transcript: "привет" },
          { kind: "photo", ownerId: 1, id: 2 },
          { kind: "sticker", stickerId: 4, productId: 8 },
          { kind: "graffiti", ownerId: 1, id: 5 },
          { kind: "doc", ownerId: -5, id: 9, title: "a/b/notes.pdf", size: 4, ext: "pdf" },
          {
            kind: "poll",
            ownerId: 1,
            pollId: 3,
            question: "a & b <c>",
            votes: 10,
            answers: [
              { id: 1, text: "Да", votes: 8, rate: 80 },
              { id: 2, text: "Нет", votes: 2, rate: 20 },
            ],
          },
        ];
        const rowId = seed(db, media);
        const seen: number[] = [];
        const files = new Map<number, StoredStub>([
          [0, { bytes: JPEG, contentType: "image/jpeg" }],
          [1, { bytes: OGG, contentType: "audio/ogg" }],
          [2, { bytes: Uint8Array.from([0xff, 0xd8, 0xff, 0x01]), contentType: "image/jpeg" }],
          [3, { bytes: PNG, contentType: "image/png" }],
          [4, { bytes: Uint8Array.from([0x89, 0x50, 0x4e, 0x48]), contentType: "image/png" }],
          [5, { bytes: PDF, contentType: "application/pdf" }],
        ]);
        const { api, calls } = mediaApi();
        const stored = await createPush({
          ownerId: OWNER_ID,
          publicBaseUrl: `${BASE_URL}/`,
          db,
          api,
          dataDir: STUB_DIR,
          readMedia: mapReader(files, seen),
        }).send({
          messageRowId: rowId,
          peerId: 10,
          title: "Ann",
          senderName: "Ann",
          text: "",
          attachments: ["заметка"],
        });

        expect(callMethods(calls)).toEqual([
          "sendMediaGroup",
          "sendVoice",
          "sendPhoto",
          "sendPhoto",
          "sendDocument",
          "sendMessage",
        ]);
        expect(seen).toEqual([0, 1, 2, 3, 4, 5]);
        for (const call of calls) {
          expect(call.args[0]).toBe(OWNER_ID);
          if (call.method !== "sendMessage") expectSilent(call);
        }

        const album = calls[0]?.args[1] as { type: string; media: InputFile; caption?: string }[];
        expect(album.map((item) => item.type)).toEqual(["photo", "photo"]);
        expect(album.every((item) => item.caption === undefined)).toBe(true);
        await expectBytes(album[0]?.media, JPEG, "photo.jpg");
        await expectBytes(album[1]?.media, files.get(2)?.bytes ?? JPEG, "photo.jpg");
        expect(extraOf(calls[0])).toEqual({ disable_notification: true });

        await expectBytes(calls[1]?.args[1], OGG, "voice.ogg");
        expect(extraOf(calls[1])).toEqual({
          caption: "привет",
          duration: 3,
          disable_notification: true,
        });
        await expectBytes(calls[2]?.args[1], PNG, "sticker.png");
        await expectBytes(calls[3]?.args[1], files.get(4)?.bytes ?? PNG, "graffiti.png");
        await expectBytes(calls[4]?.args[1], PDF, "notes.pdf");

        const post = textCall(calls);
        expect(extraOf(post).parse_mode).toBe("HTML");
        expect(extraOf(post)).not.toHaveProperty("disable_notification");
        const text = textOf(post);
        expect(text.indexOf("Опрос: a &amp; b &lt;c&gt;")).toBeGreaterThan(-1);
        expect(text).toContain("• Да — 8");
        expect(text).toContain("• Нет — 2");
        expect(text).toContain("Голосов: 10");
        expect(text.indexOf("Опрос:")).toBeLessThan(text.indexOf("заметка"));
        expect(text).not.toContain("https://vk.ru/doc");
        expect(text).not.toContain("okcdn");
        expect(keyboardFrom(post)).toEqual([
          [
            { text: "Mute", callback_data: "m:10" },
            { text: "Exclude", callback_data: "x:10" },
            { text: "Open", web_app: { url: `${BASE_URL}/?peer=10` } },
            { text: "Опрос", web_app: { url: `${BASE_URL}/?peer=10&msg=${rowId}` } },
          ],
          [{ text: "Сводка", callback_data: `s:10:${rowId}` }],
        ]);

        const textId = post?.ids[0];
        expect(stored).toMatchObject({ tgChatId: OWNER_ID, tgMessageId: textId });
        expect(listMessages(db, 10)[0]).toMatchObject({ tgChatId: OWNER_ID, tgMessageId: textId });
        const allIds = calls.flatMap((call) => call.ids);
        expect(linkedIds(db, rowId)).toEqual(allIds);
        for (const id of allIds) {
          expect(findMessageByTelegram(db, OWNER_ID, id)?.id).toBe(rowId);
        }
      }),
    );
  });

  it("packs photos and videos into albums of at most 10 and sends a leftover photo alone", async () => {
    await withNetwork(() =>
      withMemory(async (db) => {
        const media = Array.from({ length: 11 }, (_item, index) => ({
          kind: "photo",
          ownerId: 1,
          id: index + 1,
        }));
        const rowId = seed(db, media);
        const files = new Map<number, StoredStub>(
          media.map((_item, index) => [index, { bytes: Uint8Array.of(index), contentType: "image/jpeg" }]),
        );
        const { api, calls } = mediaApi();
        await createPush({
          ownerId: OWNER_ID,
          publicBaseUrl: BASE_URL,
          db,
          api,
          dataDir: STUB_DIR,
          readMedia: mapReader(files),
        }).send({
          messageRowId: rowId,
          peerId: 10,
          title: "Ann",
          senderName: "Ann",
          text: "",
        });

        expect(callMethods(calls)).toEqual(["sendMediaGroup", "sendPhoto", "sendMessage"]);
        const album = calls[0]?.args[1] as unknown[];
        expect(album).toHaveLength(10);
        await expectBytes(calls[1]?.args[1], Uint8Array.of(10), "photo.jpg");
        expectSilent(calls[0]!);
        expectSilent(calls[1]!);
      }),
    );
  });

  it("sends one album for ten photos and keeps a video inside a mixed album", async () => {
    await withNetwork(() =>
      withMemory(async (db) => {
        const photos = Array.from({ length: 10 }, (_item, index) => ({
          kind: "photo" as const,
          ownerId: 1,
          id: index + 1,
        }));
        const ten = seed(db, photos);
        const tenFiles = new Map<number, StoredStub>(
          photos.map((_item, index) => [index, { bytes: Uint8Array.of(index), contentType: "image/jpeg" }]),
        );
        const tenApi = mediaApi();
        await createPush({
          ownerId: OWNER_ID,
          publicBaseUrl: BASE_URL,
          db,
          api: tenApi.api,
          dataDir: STUB_DIR,
          readMedia: mapReader(tenFiles),
        }).send({
          messageRowId: ten,
          peerId: 10,
          title: "Ann",
          senderName: "Ann",
          text: "",
        });
        expect(callMethods(tenApi.calls)).toEqual(["sendMediaGroup", "sendMessage"]);
        expect(tenApi.calls[0]?.args[1]).toHaveLength(10);

        upsertPeer(db, { peerId: 11, title: "Other", now: 1 });
        const mixedId = insertMessage(db, {
          peerId: 11,
          vkMessageId: 4,
          direction: "in",
          senderName: "Ann",
          body: "",
          createdAt: 31,
          media: JSON.stringify([
            { kind: "photo", ownerId: 1, id: 1 },
            {
              kind: "video",
              ownerId: 1,
              id: 7,
              shape: "video",
              duration: 4,
              playerUrl: "https://vk.ru/video1_7",
            },
            { kind: "photo", ownerId: 1, id: 2 },
          ]),
        }).message.id;
        const mixedFiles = new Map<number, StoredStub>([
          [0, { bytes: JPEG, contentType: "image/jpeg" }],
          [1, { bytes: MP4, contentType: "video/mp4" }],
          [2, { bytes: PNG, contentType: "image/jpeg" }],
        ]);
        const mixed = mediaApi();
        await createPush({
          ownerId: OWNER_ID,
          publicBaseUrl: BASE_URL,
          db,
          api: mixed.api,
          dataDir: STUB_DIR,
          readMedia: mapReader(mixedFiles),
        }).send({
          messageRowId: mixedId,
          peerId: 11,
          title: "Other",
          senderName: "Ann",
          text: "",
        });
        expect(callMethods(mixed.calls)).toEqual(["sendMediaGroup", "sendMessage"]);
        const items = mixed.calls[0]?.args[1] as { type: string; media: InputFile; duration?: number }[];
        expect(items.map((item) => item.type)).toEqual(["photo", "video", "photo"]);
        expect(items[1]?.duration).toBe(4);
        await expectBytes(items[1]?.media, MP4, "video.mp4");
        expect(textOf(textCall(mixed.calls))).not.toContain("https://vk.ru/video1_7");
        expect(extraOf(mixed.calls[0])).not.toHaveProperty("reply_markup");
      }),
    );
  });

  it("sends a lone video and a circle with sendVideo", async () => {
    await withNetwork(() =>
      withMemory(async (db) => {
        const rowId = seed(db, [
          { kind: "video", ownerId: 1, id: 8, shape: "video_message", duration: 2 },
        ]);
        const { api, calls } = mediaApi();
        await createPush({
          ownerId: OWNER_ID,
          publicBaseUrl: BASE_URL,
          db,
          api,
          dataDir: STUB_DIR,
          readMedia: mapReader(new Map([[0, { bytes: MP4, contentType: "video/mp4" }]])),
        }).send({
          messageRowId: rowId,
          peerId: 10,
          title: "Ann",
          senderName: "Ann",
          text: "hi",
        });
        expect(callMethods(calls)).toEqual(["sendVideo", "sendMessage"]);
        await expectBytes(calls[0]?.args[1], MP4, "video.mp4");
        expect(extraOf(calls[0])).toEqual({ duration: 2, disable_notification: true });
      }),
    );
  });

  it("keeps the document page and the player link when no file is stored", async () => {
    await withNetwork(() =>
      withMemory(async (db) => {
        const rowId = seed(db, [
          {
            kind: "doc",
            ownerId: -5,
            id: 9,
            title: "a < b & c",
          },
          {
            kind: "video",
            ownerId: 1,
            id: 2,
            shape: "video",
            playerUrl: "https://vk.ru/video?z=1&id=2",
            downloadUrl: "https://vkvd.okcdn.ru/clip.mp4",
          },
        ]);
        const seen: number[] = [];
        const { api, calls } = mediaApi();
        await createPush({
          ownerId: OWNER_ID,
          publicBaseUrl: BASE_URL,
          db,
          api,
          dataDir: STUB_DIR,
          readMedia: mapReader(new Map(), seen),
        }).send({
          messageRowId: rowId,
          peerId: 10,
          title: "Ann",
          senderName: "Ann",
          text: "",
        });
        expect(callMethods(calls)).toEqual(["sendMessage"]);
        expect(seen).toEqual([0, 1]);
        const text = textOf(textCall(calls));
        expect(text).toContain(
          'файл: <a href="https://vk.ru/doc-5_9">a &lt; b &amp; c</a>',
        );
        expect(text).toContain('href="https://vk.ru/video?z=1&amp;id=2"');
        expect(text).not.toContain("okcdn");
        expect(text).not.toContain(".m3u8");
      }),
    );
  });

  it("does not upload HLS, DASH, or a Lottie sticker", async () => {
    await withNetwork(() =>
      withMemory(async (db) => {
        const rowId = seed(db, [
          {
            kind: "video",
            ownerId: 1,
            id: 1,
            shape: "video",
            playerUrl: "https://vk.ru/video1_1",
          },
          {
            kind: "video",
            ownerId: 1,
            id: 2,
            shape: "video_message",
            playerUrl: "https://vkvideo.ru/video-1_2",
          },
          { kind: "sticker", stickerId: 3 },
          { kind: "sticker", stickerId: 4 },
          {
            kind: "video",
            ownerId: 1,
            id: 5,
            shape: "video",
            playerUrl: "https://vk.ru/video1_5",
          },
        ]);
        const files = new Map<number, StoredStub>([
          [0, { bytes: Uint8Array.from(Buffer.from("#EXTM3U\n")), contentType: "application/vnd.apple.mpegurl" }],
          [1, { bytes: Uint8Array.from(Buffer.from("<MPD>")), contentType: "application/dash+xml" }],
          [2, { bytes: Uint8Array.from(Buffer.from('{"v":"5.5.2"}')), contentType: "application/json" }],
          [3, { bytes: Uint8Array.from(Buffer.from("[1]")), contentType: "application/octet-stream" }],
          [4, { bytes: Uint8Array.from(Buffer.from("#EXTM3U\n")), contentType: "video/mp4" }],
        ]);
        const { api, calls } = mediaApi();
        await createPush({
          ownerId: OWNER_ID,
          publicBaseUrl: BASE_URL,
          db,
          api,
          dataDir: STUB_DIR,
          readMedia: mapReader(files),
        }).send({
          messageRowId: rowId,
          peerId: 10,
          title: "Ann",
          senderName: "Ann",
          text: "",
        });
        expect(callMethods(calls)).toEqual(["sendMessage"]);
        const text = textOf(textCall(calls));
        expect(text).toContain("https://vk.ru/video1_1");
        expect(text).toContain("https://vkvideo.ru/video-1_2");
        expect(text).toContain("https://vk.ru/video1_5");
        expect(text).not.toContain(".m3u8");
        expect(text).not.toContain("#EXTM3U");
      }),
    );
  });

  it("sends an mp3 voice as sendVoice and falls back to sendAudio when that is refused", async () => {
    await withNetwork(() =>
      withMemory(async (db) => {
        const mp3Id = seed(db, [{ kind: "voice", ownerId: 1, id: 1, duration: 5, transcript: "a" }]);
        const mp3 = mediaApi();
        await createPush({
          ownerId: OWNER_ID,
          publicBaseUrl: BASE_URL,
          db,
          api: mp3.api,
          dataDir: STUB_DIR,
          readMedia: mapReader(new Map([[0, { bytes: MP3, contentType: "audio/mpeg" }]])),
        }).send({
          messageRowId: mp3Id,
          peerId: 10,
          title: "Ann",
          senderName: "Ann",
          text: "",
        });
        expect(callMethods(mp3.calls)).toEqual(["sendVoice", "sendMessage"]);
        await expectBytes(mp3.calls[0]?.args[1], MP3, "voice.mp3");
        expect(extraOf(mp3.calls[0])).toMatchObject({ duration: 5, caption: "a" });

        const refusedId = insertMessage(db, {
          peerId: 10,
          vkMessageId: 4,
          direction: "in",
          senderName: "Ann",
          body: "",
          createdAt: 31,
          media: JSON.stringify([{ kind: "voice", ownerId: 1, id: 2, duration: 1, transcript: "б" }]),
        }).message.id;
        const refused = mediaApi(new Set(["sendVoice"]));
        const stored = await createPush({
          ownerId: OWNER_ID,
          publicBaseUrl: BASE_URL,
          db,
          api: refused.api,
          dataDir: STUB_DIR,
          readMedia: mapReader(new Map([[0, { bytes: OGG, contentType: "audio/ogg" }]])),
        }).send({
          messageRowId: refusedId,
          peerId: 10,
          title: "Ann",
          senderName: "Ann",
          text: "",
        });
        expect(callMethods(refused.calls)).toEqual(["sendVoice", "sendAudio", "sendMessage"]);
        await expectBytes(refused.calls[1]?.args[1], OGG, "audio.mp3");
        expect(extraOf(refused.calls[1])).toEqual({
          caption: "б",
          duration: 1,
          disable_notification: true,
        });
        expect(stored.tgMessageId).toBe(textCall(refused.calls)?.ids[0]);
        expect(linkedIds(db, refusedId)).toEqual([
          refused.calls[1]?.ids[0] ?? 0,
          textCall(refused.calls)?.ids[0] ?? 0,
        ]);
      }),
    );
  });

  it("clips a voice caption to 1024 characters", async () => {
    await withNetwork(() =>
      withMemory(async (db) => {
        const transcript = "б".repeat(CAPTION_MAX_LENGTH + 40);
        const rowId = seed(db, [{ kind: "voice", ownerId: 1, id: 1, transcript }]);
        const { api, calls } = mediaApi();
        await createPush({
          ownerId: OWNER_ID,
          publicBaseUrl: BASE_URL,
          db,
          api,
          dataDir: STUB_DIR,
          readMedia: mapReader(new Map([[0, { bytes: OGG, contentType: "audio/ogg" }]])),
        }).send({
          messageRowId: rowId,
          peerId: 10,
          title: "Ann",
          senderName: "Ann",
          text: "",
        });
        expect(extraOf(calls[0]).caption).toBe("б".repeat(CAPTION_MAX_LENGTH));
      }),
    );
  });

  it("sends a sticker photo up to 10 MB and a larger sticker as a document", async () => {
    await withNetwork(() =>
      withMemory(async (db) => {
        const small = Buffer.alloc(PHOTO_MAX_BYTES, 1);
        const large = Buffer.alloc(PHOTO_MAX_BYTES + 1, 2);
        const smallId = seed(db, [{ kind: "sticker", stickerId: 1 }]);
        const smallApi = mediaApi();
        await createPush({
          ownerId: OWNER_ID,
          publicBaseUrl: BASE_URL,
          db,
          api: smallApi.api,
          dataDir: STUB_DIR,
          readMedia: mapReader(new Map([[0, { bytes: small, contentType: "image/png" }]])),
        }).send({
          messageRowId: smallId,
          peerId: 10,
          title: "Ann",
          senderName: "Ann",
          text: "",
        });
        expect(callMethods(smallApi.calls)).toEqual(["sendPhoto", "sendMessage"]);
        await expectFileSize(smallApi.calls[0]?.args[1], PHOTO_MAX_BYTES, "sticker.png");

        const largeId = insertMessage(db, {
          peerId: 10,
          vkMessageId: 4,
          direction: "in",
          senderName: "Ann",
          body: "",
          createdAt: 31,
          media: JSON.stringify([{ kind: "sticker", stickerId: 2 }]),
        }).message.id;
        const largeApi = mediaApi();
        await createPush({
          ownerId: OWNER_ID,
          publicBaseUrl: BASE_URL,
          db,
          api: largeApi.api,
          dataDir: STUB_DIR,
          readMedia: mapReader(new Map([[0, { bytes: large, contentType: "image/png" }]])),
        }).send({
          messageRowId: largeId,
          peerId: 10,
          title: "Ann",
          senderName: "Ann",
          text: "",
        });
        expect(callMethods(largeApi.calls)).toEqual(["sendDocument", "sendMessage"]);
        await expectFileSize(largeApi.calls[0]?.args[1], PHOTO_MAX_BYTES + 1, "sticker.png");
      }),
    );
  });

  it("leaves the document link when the file is above 50 MB", async () => {
    await withNetwork(() =>
      withMemory(async (db) => {
        const rowId = seed(db, [{ kind: "doc", ownerId: 4, id: 8, title: "big.bin" }]);
        const { api, calls } = mediaApi();
        await createPush({
          ownerId: OWNER_ID,
          publicBaseUrl: BASE_URL,
          db,
          api,
          dataDir: STUB_DIR,
          readMedia: mapReader(
            new Map([[0, { bytes: Buffer.alloc(UPLOAD_MAX_BYTES + 1), contentType: "application/octet-stream" }]]),
          ),
        }).send({
          messageRowId: rowId,
          peerId: 10,
          title: "Ann",
          senderName: "Ann",
          text: "",
        });
        expect(callMethods(calls)).toEqual(["sendMessage"]);
        expect(textOf(textCall(calls))).toContain("https://vk.ru/doc4_8");
      }),
    );
  });

  it("still sends later files and the post when one upload is refused", async () => {
    await withNetwork(() =>
      withMemory(async (db) => {
        const rowId = seed(db, [
          { kind: "photo", ownerId: 1, id: 1 },
          { kind: "doc", ownerId: 2, id: 3, title: "notes.pdf" },
        ]);
        const files = new Map<number, StoredStub>([
          [0, { bytes: JPEG, contentType: "image/jpeg" }],
          [1, { bytes: PDF, contentType: "application/pdf" }],
        ]);
        const { api, calls } = mediaApi(new Set(["sendPhoto"]));
        const stored = await createPush({
          ownerId: OWNER_ID,
          publicBaseUrl: BASE_URL,
          db,
          api,
          dataDir: STUB_DIR,
          readMedia: mapReader(files),
        }).send({
          messageRowId: rowId,
          peerId: 10,
          title: "Ann",
          senderName: "Ann",
          text: "hi",
        });
        expect(callMethods(calls)).toEqual(["sendPhoto", "sendDocument", "sendMessage"]);
        expect(textOf(textCall(calls))).not.toContain("https://vk.ru/doc");
        expect(stored.tgMessageId).toBe(textCall(calls)?.ids[0]);
        expect(linkedIds(db, rowId)).toEqual([
          calls[1]?.ids[0] ?? 0,
          textCall(calls)?.ids[0] ?? 0,
        ]);

        const albumId = insertMessage(db, {
          peerId: 10,
          vkMessageId: 8,
          direction: "in",
          senderName: "Ann",
          body: "",
          createdAt: 40,
          media: JSON.stringify([
            { kind: "video", ownerId: 1, id: 1, shape: "video", playerUrl: "https://vk.ru/video1_1" },
            { kind: "video", ownerId: 1, id: 2, shape: "video_message", playerUrl: "https://vk.ru/video1_2" },
          ]),
        }).message.id;
        const album = mediaApi(new Set(["sendMediaGroup"]));
        await createPush({
          ownerId: OWNER_ID,
          publicBaseUrl: BASE_URL,
          db,
          api: album.api,
          dataDir: STUB_DIR,
          readMedia: mapReader(
            new Map([
              [0, { bytes: MP4, contentType: "video/mp4" }],
              [1, { bytes: MP4, contentType: "video/mp4" }],
            ]),
          ),
        }).send({
          messageRowId: albumId,
          peerId: 10,
          title: "Ann",
          senderName: "Ann",
          text: "",
        });
        expect(callMethods(album.calls)).toEqual(["sendMediaGroup", "sendMessage"]);
        const albumText = textOf(textCall(album.calls));
        expect(albumText).toContain("https://vk.ru/video1_1");
        expect(albumText).toContain("https://vk.ru/video1_2");
      }),
    );
  });

  it("keeps a sent file id when the text send fails", async () => {
    await withNetwork(() =>
      withMemory(async (db) => {
        const rowId = seed(db, [{ kind: "doc", ownerId: 1, id: 1, title: "a.pdf" }]);
        const { api, calls } = mediaApi(new Set(["sendMessage"]));
        await expect(
          createPush({
            ownerId: OWNER_ID,
            publicBaseUrl: BASE_URL,
            db,
            api,
            dataDir: STUB_DIR,
            readMedia: mapReader(new Map([[0, { bytes: PDF, contentType: "application/pdf" }]])),
          }).send({
            messageRowId: rowId,
            peerId: 10,
            title: "Ann",
            senderName: "Ann",
            text: "hi",
          }),
        ).rejects.toThrow("sendMessage refused");
        expect(callMethods(calls)).toEqual(["sendDocument", "sendMessage"]);
        expect(listMessages(db, 10)[0]).toMatchObject({ tgChatId: null, tgMessageId: null });
        expect(linkedIds(db, rowId)).toEqual(calls[0]?.ids ?? []);
        expect(findMessageByTelegram(db, OWNER_ID, calls[0]?.ids[0] ?? 0)?.id).toBe(rowId);
      }),
    );
  });

  it("sends the post with the document link when the reader is missing or throws", async () => {
    await withNetwork(() =>
      withMemory(async (db) => {
        const rowId = seed(db, [{ kind: "doc", ownerId: 7, id: 1, title: "a.pdf" }]);
        const omitted = mediaApi();
        await createPush({
          ownerId: OWNER_ID,
          publicBaseUrl: BASE_URL,
          db,
          api: omitted.api,
        }).send({
          messageRowId: rowId,
          peerId: 10,
          title: "Ann",
          senderName: "Ann",
          text: "",
        });
        expect(callMethods(omitted.calls)).toEqual(["sendMessage"]);
        expect(textOf(textCall(omitted.calls))).toContain("https://vk.ru/doc7_1");

        const thrown = mediaApi();
        const thrownRowId = insertMessage(db, {
          peerId: 10,
          vkMessageId: 4,
          direction: "in",
          senderName: "Ann",
          body: "",
          createdAt: 31,
          media: JSON.stringify([{ kind: "doc", ownerId: 7, id: 1, title: "a.pdf" }]),
        }).message.id;
        const readMedia: PushMediaReader = () => {
          throw new Error("disk");
        };
        await createPush({
          ownerId: OWNER_ID,
          publicBaseUrl: BASE_URL,
          db,
          api: thrown.api,
          dataDir: STUB_DIR,
          readMedia,
        }).send({
          messageRowId: thrownRowId,
          peerId: 10,
          title: "Ann",
          senderName: "Ann",
          text: "",
        });
        expect(callMethods(thrown.calls)).toEqual(["sendMessage"]);
        expect(textOf(textCall(thrown.calls))).toContain("https://vk.ru/doc7_1");
      }),
    );
  });

  it("adds one Опрос button for several polls and none when the row has no poll", async () => {
    await withNetwork(() =>
      withMemory(async (db) => {
        const rowId = seed(db, [
          { kind: "poll", ownerId: 1, pollId: 2 },
          { kind: "poll", ownerId: 1, pollId: 3, question: "Второй", votes: 1, answers: [{ id: 1, text: "Да", votes: 1, rate: 1 }] },
        ]);
        setPeerFlags(db, 10, { muted: true }, 2);
        const { api, calls } = mediaApi();
        await createPush({
          ownerId: OWNER_ID,
          publicBaseUrl: BASE_URL,
          db,
          api,
          dataDir: STUB_DIR,
          readMedia: mapReader(new Map()),
        }).send({
          messageRowId: rowId,
          peerId: 10,
          title: "Ann",
          senderName: "Ann",
          text: "",
        });
        const text = textOf(textCall(calls));
        expect(text).toContain("Опрос: ");
        expect(text).toContain("Голосов: 0");
        expect(text).toContain("Опрос: Второй");
        expect(text).toContain("• Да — 1");
        const pollButtons = keyboardFrom(textCall(calls))
          .flat()
          .filter((button) => (button as { text?: string }).text === "Опрос");
        expect(pollButtons).toEqual([
          { text: "Опрос", web_app: { url: `${BASE_URL}/?peer=10&msg=${rowId}` } },
        ]);
        expect(keyboardFrom(textCall(calls))[0]?.[0]).toEqual({
          text: "Unmute",
          callback_data: "u:10",
        });

        const plain = insertMessage(db, {
          peerId: 10,
          vkMessageId: 9,
          direction: "in",
          senderName: "Ann",
          body: "опрос",
          createdAt: 40,
        }).message.id;
        const word = mediaApi();
        await createPush({
          ownerId: OWNER_ID,
          publicBaseUrl: BASE_URL,
          db,
          api: word.api,
        }).send({
          messageRowId: plain,
          peerId: 10,
          title: "Ann",
          senderName: "Ann",
          text: "опрос",
        });
        expect(keyboardFrom(textCall(word.calls)).flat().some((button) => (button as { text?: string }).text === "Опрос")).toBe(false);
      }),
    );
  });

  it("sends graffiti beside a single photo and skips a broken media column", async () => {
    await withNetwork(() =>
      withMemory(async (db) => {
        const rowId = seed(db, [
          { kind: "photo", ownerId: 1, id: 1 },
          { kind: "graffiti", ownerId: 1, id: 2 },
          { kind: "audio", ownerId: 1, id: 3 },
        ]);
        const { api, calls } = mediaApi();
        await createPush({
          ownerId: OWNER_ID,
          publicBaseUrl: BASE_URL,
          db,
          api,
          dataDir: STUB_DIR,
          readMedia: mapReader(
            new Map([
              [0, { bytes: JPEG, contentType: "image/jpeg" }],
              [1, { bytes: PNG, contentType: "image/png" }],
            ]),
          ),
        }).send({
          messageRowId: rowId,
          peerId: 10,
          title: "Ann",
          senderName: "Ann",
          text: "",
        });
        expect(callMethods(calls)).toEqual(["sendPhoto", "sendPhoto", "sendMessage"]);
        await expectBytes(calls[0]?.args[1], JPEG, "photo.jpg");
        await expectBytes(calls[1]?.args[1], PNG, "graffiti.png");

        const broken = insertMessage(db, {
          peerId: 10,
          vkMessageId: 12,
          direction: "in",
          senderName: "Ann",
          body: "hi",
          createdAt: 50,
          media: "{",
        }).message.id;
        const again = mediaApi();
        const seen: number[] = [];
        await createPush({
          ownerId: OWNER_ID,
          publicBaseUrl: BASE_URL,
          db,
          api: again.api,
          dataDir: STUB_DIR,
          readMedia: mapReader(new Map(), seen),
        }).send({
          messageRowId: broken,
          peerId: 10,
          title: "Ann",
          senderName: "Ann",
          text: "hi",
        });
        expect(callMethods(again.calls)).toEqual(["sendMessage"]);
        expect(seen).toEqual([]);
      }),
    );
  });

  it("uploads the bytes readMediaFile returns for the passed dataDir", async () => {
    await withNetwork(async () => {
      const dataDir = mkdtempSync(join(tmpdir(), "vk2tg-push-"));
      const decoy = mkdtempSync(join(tmpdir(), "vk2tg-push-decoy-"));
      const previous = process.env.DATA_DIR;
      process.env.DATA_DIR = decoy;
      try {
        await withMemory(async (db) => {
          const rowId = seed(db, [{ kind: "photo", ownerId: 1, id: 1 }]);
          saveMediaFile(db, dataDir, {
            messageId: rowId,
            attachIndex: 0,
            bytes: JPEG,
            contentType: "image/jpeg",
            storedAt: 50,
          });
          const { api, calls } = mediaApi();
          await createPush({
            ownerId: OWNER_ID,
            publicBaseUrl: BASE_URL,
            db,
            api,
            dataDir,
            readMedia: readMediaFile,
          }).send({
            messageRowId: rowId,
            peerId: 10,
            title: "Ann",
            senderName: "Ann",
            text: "",
          });
          expect(callMethods(calls)).toEqual(["sendPhoto", "sendMessage"]);
          await expectBytes(calls[0]?.args[1], JPEG, "photo.jpg");
          expectSilent(calls[0]!);
        });
      } finally {
        if (previous === undefined) delete process.env.DATA_DIR;
        else process.env.DATA_DIR = previous;
        rmSync(dataDir, { recursive: true, force: true });
        rmSync(decoy, { recursive: true, force: true });
      }
    });
  });
});
