import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { insertMessage, listMessages } from "../db/messages.js";
import { openDatabase } from "../db/open.js";
import { upsertPeer } from "../db/peers.js";
import { readMediaFile } from "../media/store.js";
import { createOutboundSend, type OutboundSend } from "../bridge/send.js";
import { parseMedia } from "../vk/media.js";
import { createServer } from "./server.js";
import {
  FILE_STORAGE_MAX_BYTES,
  MEDIA_STREAM_MAX_BYTES,
  MEDIA_TICKET_TTL_SECONDS,
  MEDIA_URL_CACHE_SECONDS,
  PHOTO_STORAGE_MAX_BYTES,
  signMediaTicket,
  storageByteLimit,
} from "./media-ticket.js";
import { createApiRegistration, type MessageHistory } from "./routes.js";

type Bridge = ReturnType<typeof openDatabase>;
type App = Awaited<ReturnType<typeof createServer>>;

const TOKEN = "test-bot-token";
const OWNER_ID = 42;
const NOW = 1_700_000_000;
const PEER_ID = 7;
const PHOTO_URL = "https://sun9-1.userapi.com/photo.jpg?as=1&quality=96";
const VOICE_URL = "https://psv4.vkuserphoto.ru/voice.ogg";
const DOC_URL = "https://vk.ru/doc1_2?dl=1&hash=abc";
const VIDEO_URL = "https://vkvd1.okcdn.ru/circle.mp4?expires=1";
const GRAFFITI_URL = "https://sun9-2.userapi.com/graffiti.png";
const STICKER_URL = "https://vk.ru/sticker/1-50-512b";
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]);
const OGG = Uint8Array.from([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02]);
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47]);
const FILE_BYTES = new TextEncoder().encode("%PDF-1.7\n");

const apps: App[] = [];
const dbs: Bridge[] = [];
const dirs: string[] = [];

beforeEach(() => {
  vi.stubGlobal("fetch", () => {
    throw new Error("network is disabled in media ticket tests");
  });
});

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  for (const db of dbs.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

interface Captured {
  url: string;
  method: string;
  headers: Headers;
  redirect: RequestInit["redirect"];
  credentials: RequestInit["credentials"];
}

interface FetchRig {
  fetchImpl: typeof fetch;
  calls: Captured[];
}

function installFetch(...handlers: Array<(call: Captured) => Response>): FetchRig {
  const calls: Captured[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const call: Captured = {
      url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      redirect: init?.redirect,
      credentials: init?.credentials,
    };
    calls.push(call);
    const handler = handlers[calls.length - 1] ?? handlers[handlers.length - 1];
    if (!handler) throw new Error("missing fetch handler");
    return handler(call);
  };
  return { fetchImpl, calls };
}

function fileResponse(bytes: Uint8Array, status: number, headers: Record<string, string>): Response {
  return new Response(bytes, { status, headers });
}

function guardedStream(): { stream: ReadableStream<Uint8Array>; pulls: () => number } {
  let count = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      count += 1;
      if (count > 1) {
        controller.error(new Error("body was read after the size header"));
        return;
      }
      controller.enqueue(new Uint8Array([1, 2, 3, 4]));
    },
  });
  return { stream, pulls: () => count };
}

function assertBare(call: Captured | undefined, url: string): void {
  if (!call) throw new Error("expected a CDN request");
  expect(call.url).toBe(url);
  expect(call.method).toBe("GET");
  expect(call.redirect).toBe("manual");
  expect(call.credentials).toBe("omit");
  expect(call.headers.get("cookie")).toBeNull();
  expect(call.headers.get("authorization")).toBeNull();
  expect(call.headers.get("range")).toBeNull();
  for (const name of call.headers.keys()) {
    expect(name.toLowerCase()).not.toBe("cookie");
  }
}

function userJson(id: number): string {
  return JSON.stringify({ id, first_name: "Ann" });
}

function signedInitData(fields: Record<string, string>, token = TOKEN): string {
  const dataCheckString = Object.keys(fields)
    .sort()
    .map((key) => `${key}=${fields[key]}`)
    .join("\n");
  const secret = createHmac("sha256", "WebAppData").update(token, "utf8").digest();
  const hash = createHmac("sha256", secret).update(dataCheckString, "utf8").digest("hex");
  const query = Object.keys(fields)
    .sort()
    .reverse()
    .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(fields[key] ?? "")}`)
    .join("&");
  return `${query}&hash=${hash}`;
}

function ownerInitData(): string {
  return signedInitData({ auth_date: String(NOW), user: userJson(OWNER_ID) });
}

function authHeader(): { authorization: string } {
  return { authorization: `tma ${ownerInitData()}` };
}

interface Harness {
  db: Bridge;
  app: App;
  dataDir: string;
  fetchRig: FetchRig;
  getByIdCalls: number[];
  now: number;
}

async function harness(options?: {
  history?: { items: readonly unknown[] };
  fetchHandlers?: Array<(call: Captured) => Response>;
  getById?: (vkMessageId: number) => Promise<unknown>;
  retentionDays?: number;
  botToken?: string;
}): Promise<Harness> {
  const db = openDatabase(":memory:");
  dbs.push(db);
  const dataDir = mkdtempSync(path.join(tmpdir(), "vk2tg-media-ticket-"));
  dirs.push(dataDir);
  const fetchRig = installFetch(...(options?.fetchHandlers ?? [() => fileResponse(JPEG, 200, jpegHeaders())]));
  const getByIdCalls: number[] = [];
  const clock = { now: NOW };
  const history: MessageHistory = {
    async getHistory() {
      return options?.history ?? { items: [] };
    },
  };
  const outbound: OutboundSend = createOutboundSend({
    db,
    vk: { async send() { return 1; } },
    now: () => clock.now,
    randomId: () => 17,
  });
  const app = await createServer({
    staticRoot: path.join(tmpdir(), "vk2tg-media-no-static"),
    registerApi: createApiRegistration({
      db,
      botToken: options?.botToken ?? TOKEN,
      ownerId: OWNER_ID,
      nowSeconds: () => clock.now,
      outbound,
      history,
      media: {
        dataDir,
        retentionDays: options?.retentionDays ?? 14,
        fetch: fetchRig.fetchImpl,
        getById: async (vkMessageId) => {
          getByIdCalls.push(vkMessageId);
          if (options?.getById) return options.getById(vkMessageId);
          throw new Error("getById was not expected");
        },
      },
    }),
  });
  apps.push(app);
  return {
    db,
    app,
    dataDir,
    fetchRig,
    getByIdCalls,
    get now() {
      return clock.now;
    },
    set now(value: number) {
      clock.now = value;
    },
  };
}

function jpegHeaders(bytes: Uint8Array = JPEG): Record<string, string> {
  return { "content-type": "image/jpeg", "content-length": String(bytes.byteLength) };
}

function photoAttachment(url = PHOTO_URL): Record<string, unknown> {
  return {
    type: "photo",
    photo: {
      owner_id: 1,
      id: 2,
      sizes: [{ type: "w", url, width: 10, height: 8 }],
    },
  };
}

function historyItem(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 5,
    peer_id: PEER_ID,
    from_id: PEER_ID,
    date: NOW,
    text: "hello",
    out: 0,
    ...overrides,
  };
}

function photoModel(): Record<string, unknown> {
  return { kind: "photo", ownerId: 1, id: 2, width: 10, height: 8 };
}

function issueTicket(app: App, body: unknown = { messageId: 1, index: 0 }) {
  return app.inject({
    method: "POST",
    url: "/api/media/ticket",
    headers: { ...authHeader(), "content-type": "application/json" },
    payload: JSON.stringify(body),
  });
}

function fileCount(db: Bridge): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM media_files").get() as { n: number };
  return row.n;
}

describe("storage caps", () => {
  it("keeps voice, video, circles, documents, and stickers at 50 MB and pictures at 10 MB", () => {
    expect(PHOTO_STORAGE_MAX_BYTES).toBe(10 * 1024 * 1024);
    expect(FILE_STORAGE_MAX_BYTES).toBe(50 * 1024 * 1024);
    expect(MEDIA_STREAM_MAX_BYTES).toBe(50 * 1024 * 1024);
    expect(storageByteLimit({ kind: "photo", ownerId: 1, id: 2 })).toBe(PHOTO_STORAGE_MAX_BYTES);
    expect(storageByteLimit({ kind: "graffiti", ownerId: 1, id: 2 })).toBe(PHOTO_STORAGE_MAX_BYTES);
    expect(storageByteLimit({ kind: "voice", ownerId: 1, id: 2 })).toBe(FILE_STORAGE_MAX_BYTES);
    expect(storageByteLimit({ kind: "video", ownerId: 1, id: 2, shape: "video" })).toBe(FILE_STORAGE_MAX_BYTES);
    expect(storageByteLimit({ kind: "video", ownerId: 1, id: 2, shape: "video_message" })).toBe(
      FILE_STORAGE_MAX_BYTES,
    );
    expect(storageByteLimit({ kind: "doc", ownerId: 1, id: 2 })).toBe(FILE_STORAGE_MAX_BYTES);
    expect(storageByteLimit({ kind: "sticker", stickerId: 9 })).toBe(FILE_STORAGE_MAX_BYTES);
    expect(storageByteLimit({ kind: "poll", ownerId: 1, pollId: 2 })).toBeNull();
  });
});

describe("POST /api/media/ticket", () => {
  it("returns a 10 minute URL bound to the row and the index", async () => {
    const rig = await harness();
    insertPhoto(rig.db);

    const response = await issueTicket(rig.app);
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.expiresAt).toBe(NOW + MEDIA_TICKET_TTL_SECONDS);
    expect(body.url).toMatch(/^\/media\/1\/0\?ticket=\d+\.[A-Za-z0-9_-]+$/);
    const ticket = new URL(body.url ?? "", "https://bridge.local").searchParams.get("ticket");
    expect(ticket).toBe(signMediaTicket(TOKEN, 1, 0, NOW + MEDIA_TICKET_TTL_SECONDS));
    expect(JSON.stringify(body)).not.toContain(TOKEN);
    expect(JSON.stringify(body)).not.toContain(PHOTO_URL);
  });

  it("rejects a missing initData header and a malformed body", async () => {
    const rig = await harness();
    insertPhoto(rig.db);
    const open = await rig.app.inject({
      method: "POST",
      url: "/api/media/ticket",
      headers: { "content-type": "application/json" },
      payload: { messageId: 1, index: 0 },
    });
    expect(open.statusCode).toBe(401);
    expect(open.json()).toEqual({ error: "Нет доступа" });

    for (const payload of [
      {},
      { messageId: "1", index: 0 },
      { messageId: 1, index: -1 },
      { messageId: 0, index: 0 },
      { messageId: 1.5, index: 0 },
      { messageId: 1 },
    ]) {
      const response = await issueTicket(rig.app, payload);
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ error: "Некорректный запрос" });
    }
  });

  it("returns 404 for a missing row, a poll, and an index the message does not have", async () => {
    const rig = await harness();
    upsertPeer(rig.db, { peerId: PEER_ID, title: "Аня", now: 1 });
    insertMessage(rig.db, {
      peerId: PEER_ID,
      vkMessageId: 5,
      direction: "in",
      body: "",
      createdAt: NOW,
      media: JSON.stringify([
        photoModel(),
        { kind: "poll", ownerId: 1, pollId: 9, question: "Да?" },
      ]),
    });

    const missing = await issueTicket(rig.app, { messageId: 99, index: 0 });
    expect(missing.statusCode).toBe(404);
    const poll = await issueTicket(rig.app, { messageId: 1, index: 1 });
    expect(poll.statusCode).toBe(404);
    const gap = await issueTicket(rig.app, { messageId: 1, index: 2 });
    expect(gap.statusCode).toBe(404);
    expect(gap.json()).toEqual({ error: "Файл не найден" });
  });
});

describe("GET /media/:messageId/:index", () => {
  it("serves a fresh file from disk, including Range, and does not call VK", async () => {
    const rig = await harness();
    const bytes = Buffer.from("0123456789");
    insertPhoto(rig.db);
    const { saveMediaFile } = await import("../media/store.js");
    saveMediaFile(rig.db, rig.dataDir, {
      messageId: 1,
      attachIndex: 0,
      bytes,
      contentType: "audio/ogg",
      storedAt: NOW - 86_400,
    });

    const ticket = await issueTicket(rig.app);
    const url = ticket.json().url ?? "";
    const full = await rig.app.inject({ method: "GET", url });
    expect(full.statusCode).toBe(200);
    expect(full.headers["content-type"]).toBe("audio/ogg");
    expect(full.headers["accept-ranges"]).toBe("bytes");
    expect(full.rawPayload.equals(bytes)).toBe(true);
    expect(rig.getByIdCalls).toEqual([]);
    expect(rig.fetchRig.calls).toEqual([]);

    const partial = await rig.app.inject({ method: "GET", url, headers: { range: "bytes=2-5" } });
    expect(partial.statusCode).toBe(206);
    expect(partial.headers["content-range"]).toBe("bytes 2-5/10");
    expect(partial.rawPayload.toString()).toBe("2345");

    const tail = await rig.app.inject({ method: "GET", url, headers: { range: "bytes=-2" } });
    expect(tail.statusCode).toBe(206);
    expect(tail.rawPayload.toString()).toBe("89");

    const open = await rig.app.inject({ method: "GET", url, headers: { range: "bytes=4-" } });
    expect(open.statusCode).toBe(206);
    expect(open.rawPayload.toString()).toBe("456789");

    const bad = await rig.app.inject({ method: "GET", url, headers: { range: "bytes=20-30" } });
    expect(bad.statusCode).toBe(416);
    expect(bad.headers["content-range"]).toBe("bytes */10");

    const withTma = await rig.app.inject({ method: "GET", url, headers: authHeader() });
    expect(withTma.statusCode).toBe(200);
    expect(rig.getByIdCalls).toEqual([]);
  });

  it("answers 401 for a missing, foreign, or expired ticket and ignores initData", async () => {
    const rig = await harness();
    insertPhoto(rig.db);
    const issued = await issueTicket(rig.app);
    const url = issued.json().url ?? "";
    const ticket = new URL(url, "https://bridge.local").searchParams.get("ticket") ?? "";

    const bare = await rig.app.inject({ method: "GET", url: "/media/1/0", headers: authHeader() });
    expect(bare.statusCode).toBe(401);
    expect(bare.json()).toEqual({ error: "Нет доступа" });

    const flipped = `${ticket.slice(0, -1)}${ticket.endsWith("a") ? "b" : "a"}`;
    const wrongMac = await rig.app.inject({ method: "GET", url: `/media/1/0?ticket=${flipped}` });
    expect(wrongMac.statusCode).toBe(401);

    const otherToken = signMediaTicket("other-token", 1, 0, NOW + MEDIA_TICKET_TTL_SECONDS);
    const foreign = await rig.app.inject({ method: "GET", url: `/media/1/0?ticket=${otherToken}` });
    expect(foreign.statusCode).toBe(401);

    const otherIndex = await rig.app.inject({ method: "GET", url: `/media/1/1?ticket=${ticket}` });
    expect(otherIndex.statusCode).toBe(401);

    const otherRow = signMediaTicket(TOKEN, 2, 0, NOW + MEDIA_TICKET_TTL_SECONDS);
    const moved = await rig.app.inject({ method: "GET", url: `/media/1/0?ticket=${otherRow}` });
    expect(moved.statusCode).toBe(401);

    rig.now = NOW + MEDIA_TICKET_TTL_SECONDS;
    const expired = await rig.app.inject({ method: "GET", url });
    expect(expired.statusCode).toBe(401);
    expect(expired.body).not.toContain(ticket);
    expect(rig.fetchRig.calls).toEqual([]);
  });

  it("answers 404 for a bad path and for an index that is no longer a file", async () => {
    const rig = await harness();
    insertPhoto(rig.db);
    const issued = await issueTicket(rig.app);
    const url = issued.json().url ?? "";

    const pathIndex = await rig.app.inject({ method: "GET", url: "/media/1/nope" });
    expect(pathIndex.statusCode).toBe(404);
    const zero = await rig.app.inject({ method: "GET", url: "/media/0/0" });
    expect(zero.statusCode).toBe(404);

    rig.db.prepare("UPDATE messages SET media = ? WHERE id = 1").run(JSON.stringify([{ kind: "poll", ownerId: 1, pollId: 2 }]));
    const gone = await rig.app.inject({ method: "GET", url });
    expect(gone.statusCode).toBe(404);
    expect(gone.json()).toEqual({ error: "Файл не найден" });
  });

  it("reloads a missing file once, stores the bytes, and applies Range without sending cookies", async () => {
    const lines: string[] = [];
    const consoleMethods = ["log", "info", "warn", "error", "debug"] as const;
    const original = new Map<(typeof consoleMethods)[number], (...args: unknown[]) => void>();
    for (const method of consoleMethods) {
      original.set(method, console[method]);
      console[method] = (...args: unknown[]) => {
        lines.push(args.map((part) => String(part)).join(" "));
      };
    }
    const previousCookies = process.env.VK_COOKIES;
    const previousRetention = process.env.MEDIA_RETENTION_DAYS;
    process.env.VK_COOKIES = "remixsid=do-not-send";
    process.env.MEDIA_RETENTION_DAYS = "1";
    try {
      const rig = await harness({
        fetchHandlers: [() => fileResponse(JPEG, 200, jpegHeaders())],
        getById: async () => ({
          attachments: [photoAttachment()],
        }),
      });
      insertPhoto(rig.db);
      const issued = await issueTicket(rig.app);
      const url = issued.json().url ?? "";
      const ticket = new URL(url, "https://bridge.local").searchParams.get("ticket") ?? "";

      const ranged = await rig.app.inject({
        method: "GET",
        url,
        headers: { range: "bytes=0-1" },
      });
      expect(ranged.statusCode).toBe(206);
      expect(ranged.rawPayload).toEqual(Buffer.from(JPEG.subarray(0, 2)));
      expect(rig.getByIdCalls).toEqual([5]);
      expect(rig.fetchRig.calls).toHaveLength(1);
      assertBare(rig.fetchRig.calls[0], PHOTO_URL);
      const stored = readMediaFile(rig.db, rig.dataDir, 1, 0);
      expect(stored?.bytes.equals(Buffer.from(JPEG))).toBe(true);
      expect(stored?.contentType).toBe("image/jpeg");
      expect(stored?.storedAt).toBe(NOW);

      const again = await rig.app.inject({ method: "GET", url });
      expect(again.statusCode).toBe(200);
      expect(again.rawPayload.equals(Buffer.from(JPEG))).toBe(true);
      expect(rig.getByIdCalls).toEqual([5]);
      expect(rig.fetchRig.calls).toHaveLength(1);

      const joined = lines.join("\n");
      expect(joined).not.toContain(ticket);
      expect(joined).not.toContain(PHOTO_URL);
      expect(joined).not.toContain("remixsid");
      expect(ranged.body).not.toContain(PHOTO_URL);
      expect(ranged.body).not.toContain(ticket);
    } finally {
      for (const [method, writer] of original) console[method] = writer;
      if (previousCookies === undefined) delete process.env.VK_COOKIES;
      else process.env.VK_COOKIES = previousCookies;
      if (previousRetention === undefined) delete process.env.MEDIA_RETENTION_DAYS;
      else process.env.MEDIA_RETENTION_DAYS = previousRetention;
    }
  });

  it("uses one getById for every index of a message, then another after two minutes", async () => {
    const rig = await harness({
      fetchHandlers: [
        () => fileResponse(JPEG, 200, jpegHeaders()),
        () => fileResponse(PNG, 200, { "content-type": "image/png", "content-length": String(PNG.byteLength) }),
        () => fileResponse(JPEG, 200, jpegHeaders()),
      ],
      getById: async () => ({
        attachments: [photoAttachment(PHOTO_URL), photoAttachment(STICKER_URL)],
      }),
    });
    upsertPeer(rig.db, { peerId: PEER_ID, title: "Аня", now: 1 });
    insertMessage(rig.db, {
      peerId: PEER_ID,
      vkMessageId: 5,
      direction: "in",
      body: "",
      createdAt: NOW,
      media: JSON.stringify([photoModel(), { kind: "photo", ownerId: 1, id: 2, width: 10, height: 8 }]),
    });
    const first = await issueTicket(rig.app, { messageId: 1, index: 0 });
    const second = await issueTicket(rig.app, { messageId: 1, index: 1 });
    const left = first.json().url ?? "";
    const right = second.json().url ?? "";

    const one = await rig.app.inject({ method: "GET", url: left });
    const two = await rig.app.inject({ method: "GET", url: right });
    expect(one.statusCode).toBe(200);
    expect(two.statusCode).toBe(200);
    expect(rig.getByIdCalls).toEqual([5]);
    expect(rig.fetchRig.calls.map((call) => call.url)).toEqual([PHOTO_URL, STICKER_URL]);

    const { removeMediaFile } = await import("../media/store.js");
    removeMediaFile(rig.db, rig.dataDir, 1, 0);
    rig.now = NOW + MEDIA_URL_CACHE_SECONDS - 1;
    const cached = await rig.app.inject({ method: "GET", url: left });
    expect(cached.statusCode).toBe(200);
    expect(rig.getByIdCalls).toEqual([5]);

    removeMediaFile(rig.db, rig.dataDir, 1, 0);
    rig.now = NOW + MEDIA_URL_CACHE_SECONDS;
    const cold = await rig.app.inject({ method: "GET", url: left });
    expect(cold.statusCode).toBe(200);
    expect(rig.getByIdCalls).toEqual([5, 5]);
  });

  it("returns 413 and does not keep a body larger than 50 MB", async () => {
    const body = guardedStream();
    const rig = await harness({
      fetchHandlers: [
        () =>
          new Response(body.stream, {
            status: 200,
            headers: {
              "content-type": "video/mp4",
              "content-length": String(MEDIA_STREAM_MAX_BYTES + 1),
            },
          }),
      ],
      getById: async () => ({ attachments: [photoAttachment()] }),
    });
    insertPhoto(rig.db);
    const issued = await issueTicket(rig.app);
    const url = issued.json().url ?? "";
    const response = await rig.app.inject({ method: "GET", url });
    expect(response.statusCode).toBe(413);
    expect(response.json()).toEqual({ error: "Файл слишком большой" });
    expect(body.pulls()).toBe(1);
    expect(fileCount(rig.db)).toBe(0);
    expect(response.body).not.toContain(PHOTO_URL);
    expect(response.body).not.toContain("ticket");
    assertBare(rig.fetchRig.calls[0], PHOTO_URL);
  });

  it("does not send an HTML login page or the CDN address to the client", async () => {
    const secret = "remixsid-super-secret";
    const html = `<!DOCTYPE html><html><body><a href="https://login.vk.ru/">Войти</a> ${secret}</body></html>`;
    const rig = await harness({
      fetchHandlers: [
        () =>
          new Response(html, {
            status: 200,
            headers: { "content-type": "text/html; charset=windows-1251", "content-length": String(html.length) },
          }),
      ],
      getById: async () => ({ attachments: [photoAttachment()] }),
    });
    insertPhoto(rig.db);
    const issued = await issueTicket(rig.app);
    const response = await rig.app.inject({ method: "GET", url: issued.json().url ?? "" });
    expect(response.statusCode).toBe(502);
    expect(response.json()).toEqual({ error: "Не удалось загрузить файл" });
    expect(response.body).not.toContain(secret);
    expect(response.body).not.toContain(PHOTO_URL);
    expect(response.body).not.toContain("login.vk.ru");
    expect(fileCount(rig.db)).toBe(0);
  });

  it("does not read process.env", () => {
    const source = readFileSync(new URL("./media-ticket.ts", import.meta.url), "utf8");
    expect(source).not.toContain("process.env");
  });
});

describe("empty history backfill", () => {
  it("stores models without URLs and files, and a UNIQUE repeat downloads nothing", async () => {
    const photoBody = guardedStream();
    const rig = await harness({
      history: {
        items: [
          historyItem({
            id: 5,
            out: 1,
            text: "out",
            attachments: [
              photoAttachment(PHOTO_URL),
              {
                type: "poll",
                poll: {
                  owner_id: 1,
                  id: 9,
                  question: "Да?",
                  answers: [{ id: 1, text: "да", votes: 2, rate: 100 }],
                  votes: 2,
                  answer_ids: [],
                  anonymous: 1,
                  multiple: 0,
                  closed: 0,
                  can_vote: 1,
                  disable_unvote: 0,
                  is_board: 0,
                },
              },
              {
                type: "doc",
                doc: {
                  owner_id: 4,
                  id: 8,
                  title: "a.pdf",
                  size: 12,
                  ext: "pdf",
                  url: DOC_URL,
                },
              },
              {
                type: "doc",
                doc: {
                  owner_id: 4,
                  id: 9,
                  title: "big.pdf",
                  size: FILE_STORAGE_MAX_BYTES + 1,
                  ext: "pdf",
                  url: "https://vk.ru/doc4_9?dl=1",
                },
              },
              {
                type: "video_message",
                video_message: {
                  owner_id: 6,
                  id: 7,
                  duration: 2,
                  width: 240,
                  height: 240,
                  files: { mp4_240: VIDEO_URL },
                },
              },
              {
                type: "graffiti",
                graffiti: { owner_id: 3, id: 4, url: GRAFFITI_URL, width: 32, height: 32 },
              },
              {
                type: "sticker",
                sticker: { sticker_id: 50, product_id: 1, images: [{ url: STICKER_URL, width: 512, height: 512 }] },
              },
              {
                type: "audio_message",
                audio_message: { owner_id: 8, id: 9, duration: 4, link_ogg: VOICE_URL },
              },
            ],
          }),
          historyItem({
            id: 5,
            text: "repeat",
            attachments: [photoAttachment("https://sun9-9.userapi.com/second.jpg")],
          }),
          historyItem({
            id: 11,
            text: "huge-photo",
            attachments: [photoAttachment("https://sun9-3.userapi.com/huge.jpg")],
          }),
        ],
      },
      fetchHandlers: [
        () => fileResponse(JPEG, 200, jpegHeaders()),
        () => fileResponse(FILE_BYTES, 200, { "content-type": "application/pdf", "content-length": String(FILE_BYTES.byteLength) }),
        () => fileResponse(OGG, 200, { "content-type": "video/mp4", "content-length": String(OGG.byteLength) }),
        () => fileResponse(PNG, 200, { "content-type": "image/png", "content-length": String(PNG.byteLength) }),
        () => fileResponse(PNG, 200, { "content-type": "image/png", "content-length": String(PNG.byteLength) }),
        () => fileResponse(OGG, 200, { "content-type": "audio/ogg", "content-length": String(OGG.byteLength) }),
        () =>
          new Response(photoBody.stream, {
            status: 200,
            headers: {
              "content-type": "image/jpeg",
              "content-length": String(PHOTO_STORAGE_MAX_BYTES + 1),
            },
          }),
      ],
    });
    upsertPeer(rig.db, { peerId: PEER_ID, title: "Аня", now: 1 });

    const response = await rig.app.inject({
      method: "GET",
      url: `/api/peers/${PEER_ID}/messages`,
      headers: authHeader(),
    });
    expect(response.statusCode).toBe(200);
    const page = response.json() as { messages: Array<{ vkMessageId: number; media: unknown; extra: string | null; direction: string }> };
    expect(page.messages).toHaveLength(2);
    const first = page.messages[0];
    expect(first?.direction).toBe("out");
    expect(first?.extra).toContain("sun9-1.userapi.com/photo.jpg");
    expect(first?.extra).toContain("&amp;");
    const stored = listMessages(rig.db, PEER_ID, { limit: 10 });
    const rich = stored.find((message) => message.vkMessageId === 5);
    expect(rich?.media).toBeTruthy();
    const models = JSON.parse(rich?.media ?? "null") as unknown[];
    expect(models).toEqual(parseMedia(historyAttachments(rig)).map((item) => item.model));
    expect(rich?.media).not.toContain(PHOTO_URL);
    expect(rich?.media).not.toContain(VIDEO_URL);
    expect(rich?.media).not.toContain("okcdn");
    expect(rich?.media).not.toContain(DOC_URL);
    expect(models.some((item) => isRecord(item) && item.kind === "poll")).toBe(true);

    const urls = rig.fetchRig.calls.map((call) => call.url);
    expect(urls).toEqual([PHOTO_URL, DOC_URL, VIDEO_URL, GRAFFITI_URL, STICKER_URL, VOICE_URL, "https://sun9-3.userapi.com/huge.jpg"]);
    expect(urls).not.toContain("https://sun9-9.userapi.com/second.jpg");
    expect(urls).not.toContain("https://vk.ru/doc4_9?dl=1");
    for (const call of rig.fetchRig.calls) assertBare(call, call.url);
    expect(photoBody.pulls()).toBe(1);
    expect(rig.getByIdCalls).toEqual([]);

    const rowId = rich?.id ?? 0;
    expect(readMediaFile(rig.db, rig.dataDir, rowId, 0)?.bytes.equals(Buffer.from(JPEG))).toBe(true);
    expect(readMediaFile(rig.db, rig.dataDir, rowId, 1)).toBeNull();
    expect(readMediaFile(rig.db, rig.dataDir, rowId, 2)?.contentType).toBe("application/pdf");
    expect(readMediaFile(rig.db, rig.dataDir, rowId, 3)).toBeNull();
    expect(readMediaFile(rig.db, rig.dataDir, rowId, 4)?.contentType).toBe("video/mp4");
    expect(readMediaFile(rig.db, rig.dataDir, rowId, 5)?.contentType).toBe("image/png");
    expect(readMediaFile(rig.db, rig.dataDir, rowId, 6)?.contentType).toBe("image/png");
    expect(readMediaFile(rig.db, rig.dataDir, rowId, 7)?.contentType).toBe("audio/ogg");
    const huge = stored.find((message) => message.vkMessageId === 11);
    expect(huge?.media).toContain("photo");
    expect(readMediaFile(rig.db, rig.dataDir, huge?.id ?? 0, 0)).toBeNull();
  });

  it("loads one getById when the history item has no file URL, then does not download a repeat", async () => {
    let lookups = 0;
    const rig = await harness({
      history: {
        items: [
          historyItem({
            id: 5,
            attachments: [
              { type: "audio_message", audio_message: { owner_id: 1, id: 2 } },
              { type: "photo", photo: { owner_id: 3, id: 4 } },
            ],
          }),
          historyItem({
            id: 5,
            attachments: [{ type: "audio_message", audio_message: { owner_id: 1, id: 2 } }],
          }),
        ],
      },
      fetchHandlers: [
        () => fileResponse(OGG, 200, { "content-type": "audio/ogg", "content-length": String(OGG.byteLength) }),
        () => fileResponse(JPEG, 200, jpegHeaders()),
      ],
      getById: async (vkMessageId) => {
        lookups += 1;
        expect(vkMessageId).toBe(5);
        return {
          id: vkMessageId,
          attachments: [
            { type: "audio_message", audio_message: { owner_id: 1, id: 2, duration: 3, link_ogg: VOICE_URL } },
            {
              type: "photo",
              photo: {
                owner_id: 3,
                id: 4,
                sizes: [{ type: "w", url: PHOTO_URL, width: 4, height: 4 }],
              },
            },
          ],
        };
      },
    });
    upsertPeer(rig.db, { peerId: PEER_ID, title: "Аня", now: 1 });
    const response = await rig.app.inject({
      method: "GET",
      url: `/api/peers/${PEER_ID}/messages`,
      headers: authHeader(),
    });
    expect(response.statusCode).toBe(200);
    expect(lookups).toBe(1);
    expect(rig.fetchRig.calls.map((call) => call.url)).toEqual([VOICE_URL, PHOTO_URL]);
    const stored = listMessages(rig.db, PEER_ID, { limit: 5 });
    expect(stored).toHaveLength(1);
    expect(JSON.parse(stored[0]?.media ?? "null")).toEqual([
      { kind: "voice", ownerId: 1, id: 2, duration: 3 },
      { kind: "photo", ownerId: 3, id: 4, width: 4, height: 4 },
    ]);
    expect(stored[0]?.media).not.toContain(VOICE_URL);
    expect(readMediaFile(rig.db, rig.dataDir, stored[0]?.id ?? 0, 0)?.contentType).toBe("audio/ogg");
    expect(readMediaFile(rig.db, rig.dataDir, stored[0]?.id ?? 0, 1)?.contentType).toBe("image/jpeg");
  });

  it("keeps the row when a download fails", async () => {
    const rig = await harness({
      history: { items: [historyItem({ attachments: [photoAttachment()] })] },
      fetchHandlers: [() => new Response("nope", { status: 500, headers: { "content-type": "text/plain" } })],
    });
    upsertPeer(rig.db, { peerId: PEER_ID, title: "Аня", now: 1 });
    const response = await rig.app.inject({
      method: "GET",
      url: `/api/peers/${PEER_ID}/messages`,
      headers: authHeader(),
    });
    expect(response.statusCode).toBe(200);
    const stored = listMessages(rig.db, PEER_ID, { limit: 5 });
    expect(stored).toHaveLength(1);
    expect(stored[0]?.media).toContain("photo");
    expect(fileCount(rig.db)).toBe(0);
    expect(response.body).not.toContain(PHOTO_URL);
  });
});

function insertPhoto(db: Bridge): void {
  upsertPeer(db, { peerId: PEER_ID, title: "Аня", now: 1 });
  const inserted = insertMessage(db, {
    peerId: PEER_ID,
    vkMessageId: 5,
    direction: "in",
    body: "photo",
    createdAt: NOW,
    media: JSON.stringify([photoModel()]),
  });
  expect(inserted.message.id).toBe(1);
}

function historyAttachments(rig: Harness): unknown {
  const row = rig.db.prepare("SELECT extra FROM messages WHERE vk_message_id = 5").get() as { extra: string };
  void row;
  return [
    photoAttachment(PHOTO_URL),
    {
      type: "poll",
      poll: {
        owner_id: 1,
        id: 9,
        question: "Да?",
        answers: [{ id: 1, text: "да", votes: 2, rate: 100 }],
        votes: 2,
        answer_ids: [],
        anonymous: 1,
        multiple: 0,
        closed: 0,
        can_vote: 1,
        disable_unvote: 0,
        is_board: 0,
      },
    },
    {
      type: "doc",
      doc: { owner_id: 4, id: 8, title: "a.pdf", size: 12, ext: "pdf", url: DOC_URL },
    },
    {
      type: "doc",
      doc: {
        owner_id: 4,
        id: 9,
        title: "big.pdf",
        size: FILE_STORAGE_MAX_BYTES + 1,
        ext: "pdf",
        url: "https://vk.ru/doc4_9?dl=1",
      },
    },
    {
      type: "video_message",
      video_message: {
        owner_id: 6,
        id: 7,
        duration: 2,
        width: 240,
        height: 240,
        files: { mp4_240: VIDEO_URL },
      },
    },
    {
      type: "graffiti",
      graffiti: { owner_id: 3, id: 4, url: GRAFFITI_URL, width: 32, height: 32 },
    },
    {
      type: "sticker",
      sticker: { sticker_id: 50, product_id: 1, images: [{ url: STICKER_URL, width: 512, height: 512 }] },
    },
    {
      type: "audio_message",
      audio_message: { owner_id: 8, id: 9, duration: 4, link_ogg: VOICE_URL },
    },
  ];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
