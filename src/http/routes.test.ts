import { createHmac } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OUTBOUND_TEXT_MAX, createOutboundSend, type OutboundSend } from "../bridge/send.js";
import { listMessages } from "../db/messages.js";
import { openDatabase } from "../db/open.js";
import { getPeer, listPeers, setPeerFlags, upsertPeer } from "../db/peers.js";
import { InvalidSummaryLimitError } from "../db/summaries.js";
import { LlmProviderError, type LlmErrorKind } from "../llm/provider.js";
import { summaryFailureText, type SummaryResult } from "../llm/summarize.js";
import { VkApiError, classifyApiError } from "../vk/errors.js";
import type { SendMessageInput } from "../vk/methods.js";
import { createServer } from "./server.js";
import {
  HISTORY_BACKFILL_COUNT,
  createApiRegistration,
  type ApiSummarize,
  type MessageHistory,
} from "./routes.js";

type Bridge = ReturnType<typeof openDatabase>;
type App = Awaited<ReturnType<typeof createServer>>;

const TOKEN = "test-bot-token";
const OWNER_ID = 42;
const NOW = 1_700_000_000;

const apps: App[] = [];
const dbs: Bridge[] = [];
const dirs: string[] = [];

beforeEach(() => {
  vi.stubGlobal("fetch", () => {
    throw new Error("network is disabled in api route tests");
  });
});

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  for (const db of dbs.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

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

function ownerInitData(token = TOKEN, ownerId = OWNER_ID): string {
  return signedInitData({ auth_date: String(NOW), user: userJson(ownerId) }, token);
}

function authHeader(initData = ownerInitData()): { authorization: string } {
  return { authorization: `tma ${initData}` };
}

type HistorySource =
  | { items: readonly unknown[] }
  | (() => Promise<{ items: readonly unknown[] }>)
  | Error;

interface Harness {
  db: Bridge;
  app: App;
  sends: SendMessageInput[];
  historyCalls: Array<{ peerId: number; count: number }>;
  history: HistorySource;
}

async function harness(options?: {
  botToken?: string;
  ownerId?: number;
  history?: HistorySource;
  send?: (input: SendMessageInput) => Promise<number>;
  summarize?: ApiSummarize;
  model?: string;
}): Promise<Harness> {
  const db = openDatabase(":memory:");
  dbs.push(db);
  const sends: SendMessageInput[] = [];
  const historyCalls: Array<{ peerId: number; count: number }> = [];
  const historyBox: { current: HistorySource } = { current: options?.history ?? { items: [] } };
  const source: MessageHistory = {
    async getHistory(input) {
      historyCalls.push(input);
      const history = historyBox.current;
      if (history instanceof Error) throw history;
      return typeof history === "function" ? history() : history;
    },
  };
  const outbound: OutboundSend = createOutboundSend({
    db,
    vk: {
      async send(input) {
        sends.push(input);
        if (options?.send) return options.send(input);
        return 5000 + sends.length;
      },
    },
    now: () => NOW,
    randomId: () => 17,
  });
  const app = await createServer({
    staticRoot: path.join(tmpdir(), "vk2tg-api-no-static"),
    registerApi: createApiRegistration({
      db,
      botToken: options?.botToken ?? TOKEN,
      ownerId: options?.ownerId ?? OWNER_ID,
      nowSeconds: () => NOW,
      outbound,
      history: source,
      ...(options?.summarize === undefined ? {} : { summarize: options.summarize }),
      ...(options?.model === undefined ? {} : { model: options.model }),
    }),
  });
  apps.push(app);
  return {
    db,
    app,
    sends,
    historyCalls,
    get history() {
      return historyBox.current;
    },
    set history(value: HistorySource) {
      historyBox.current = value;
    },
  };
}

function historyItem(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 1,
    peer_id: 7,
    from_id: 7,
    date: NOW,
    text: "hello",
    out: 0,
    ...overrides,
  };
}

function vkError(code: number, message: string): VkApiError {
  const classified = classifyApiError({ error: { error_code: code, error_msg: message } });
  if (!classified) throw new Error("fixture is not a VK API error");
  return new VkApiError(classified);
}

describe("authorization", () => {
  it("rejects a missing, foreign, or broken signature and ignores the environment", async () => {
    const previousToken = process.env.TG_BOT_TOKEN;
    const previousOwner = process.env.TG_OWNER_ID;
    process.env.TG_BOT_TOKEN = TOKEN;
    process.env.TG_OWNER_ID = String(OWNER_ID);
    try {
      const { app } = await harness();
      const broken = ownerInitData().replace(/hash=([0-9a-f])/, (_match, digit: string) => {
        return `hash=${digit === "0" ? "1" : "0"}`;
      });
      const cases = [
        undefined,
        "Bearer token",
        "tma",
        `tma ${broken}`,
        `tma ${ownerInitData("other-token")}`,
        `tma ${ownerInitData(TOKEN, 99)}`,
        `tma ${signedInitData({ auth_date: "100", user: userJson(OWNER_ID) })}`,
      ];
      for (const authorization of cases) {
        const response = await app.inject({
          method: "GET",
          url: "/api/peers",
          headers: authorization === undefined ? {} : { authorization },
        });
        expect(response.statusCode).toBe(401);
        expect(response.json()).toEqual({ error: "Нет доступа" });
        expect(response.body).not.toContain(TOKEN);
      }

      const wrongOptions = await harness({ botToken: "other-token", ownerId: 7 });
      const refused = await wrongOptions.app.inject({
        method: "GET",
        url: "/api/peers",
        headers: authHeader(),
      });
      expect(refused.statusCode).toBe(401);

      const accepted = await app.inject({
        method: "GET",
        url: "/api/no-such-route",
        headers: { authorization: `TMA ${ownerInitData()}` },
      });
      expect(accepted.statusCode).toBe(404);
    } finally {
      if (previousToken === undefined) delete process.env.TG_BOT_TOKEN;
      else process.env.TG_BOT_TOKEN = previousToken;
      if (previousOwner === undefined) delete process.env.TG_OWNER_ID;
      else process.env.TG_OWNER_ID = previousOwner;
    }
  });

  it("leaves /healthz open and does not let static files shadow /api", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "vk2tg-api-static-"));
    dirs.push(root);
    mkdirSync(path.join(root, "api"), { recursive: true });
    writeFileSync(path.join(root, "api", "peers"), "from-disk");
    writeFileSync(path.join(root, "healthz"), "from-disk");
    writeFileSync(path.join(root, "index.html"), "<p>mini</p>");

    const db = openDatabase(":memory:");
    dbs.push(db);
    upsertPeer(db, { peerId: 7, title: "Аня", now: 1 });
    const app = await createServer({
      staticRoot: root,
      registerApi: createApiRegistration({
        db,
        botToken: TOKEN,
        ownerId: OWNER_ID,
        nowSeconds: () => NOW,
        outbound: createOutboundSend({
          db,
          vk: { async send() { return 1; } },
          now: () => NOW,
          randomId: () => 1,
        }),
        history: { async getHistory() { return { items: [] }; } },
      }),
    });
    apps.push(app);

    const health = await app.inject({ method: "GET", url: "/healthz" });
    expect(health.statusCode).toBe(200);
    expect(health.body).toBe("ok");

    const peers = await app.inject({ method: "GET", url: "/api/peers", headers: authHeader() });
    expect(peers.statusCode).toBe(200);
    expect(peers.json()).toEqual({
      peers: [
        {
          peerId: 7,
          title: "Аня",
          kind: "user",
          muted: false,
          excluded: false,
          lastText: null,
          lastAt: null,
        },
      ],
    });

    const index = await app.inject({ method: "GET", url: "/" });
    expect(index.body).toBe("<p>mini</p>");
  });
});

describe("GET /api/peers", () => {
  it("lists peers except excluded ones, newest activity first, with boolean flags", async () => {
    const { app, db } = await harness();
    upsertPeer(db, { peerId: 7, title: "Аня", now: 1 });
    upsertPeer(db, { peerId: -4, title: "Клуб", now: 1 });
    upsertPeer(db, { peerId: 2_000_000_001, title: "Чат", now: 1 });
    setPeerFlags(db, 7, { muted: true }, 2);
    setPeerFlags(db, -4, { excluded: true }, 2);
    db.prepare("UPDATE peers SET last_text = ?, last_at = ? WHERE peer_id = ?").run("тихо", 50, 7);
    db.prepare("UPDATE peers SET last_text = ?, last_at = ? WHERE peer_id = ?").run("свежее", 80, 2_000_000_001);

    const response = await app.inject({ method: "GET", url: "/api/peers", headers: authHeader() });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      peers: [
        {
          peerId: 2_000_000_001,
          title: "Чат",
          kind: "chat",
          muted: false,
          excluded: false,
          lastText: "свежее",
          lastAt: 80,
        },
        {
          peerId: 7,
          title: "Аня",
          kind: "user",
          muted: true,
          excluded: false,
          lastText: "тихо",
          lastAt: 50,
        },
      ],
    });
    expect(response.body).not.toContain("updatedAt");
    expect(listPeers(db).map((peer) => peer.peerId)).toEqual([2_000_000_001, 7]);
  });
});

describe("POST /api/peers/:id", () => {
  it("updates mute and exclude and returns the peer", async () => {
    const { app, db } = await harness();
    upsertPeer(db, { peerId: -4, title: "Клуб", now: 1 });

    const muted = await app.inject({
      method: "POST",
      url: "/api/peers/-4",
      headers: { ...authHeader(), "content-type": "application/json" },
      payload: { muted: true },
    });
    expect(muted.statusCode).toBe(200);
    expect(muted.json()).toMatchObject({ peerId: -4, muted: true, excluded: false, kind: "group" });
    expect(getPeer(db, -4)).toMatchObject({ muted: true, excluded: false });

    const excluded = await app.inject({
      method: "POST",
      url: "/api/peers/-4",
      headers: { ...authHeader(), "content-type": "application/json" },
      payload: { excluded: true },
    });
    expect(excluded.statusCode).toBe(200);
    expect(excluded.json()).toMatchObject({ muted: true, excluded: true });

    const listed = await app.inject({ method: "GET", url: "/api/peers", headers: authHeader() });
    expect(listed.json()).toEqual({ peers: [] });

    const included = await app.inject({
      method: "POST",
      url: "/api/peers/-4",
      headers: { ...authHeader(), "content-type": "application/json" },
      payload: { muted: false, excluded: false },
    });
    expect(included.json()).toMatchObject({ muted: false, excluded: false });
  });

  it("rejects a missing peer and a bad body", async () => {
    const { app, db } = await harness();
    upsertPeer(db, { peerId: 7, title: "Аня", now: 1 });

    const missing = await app.inject({
      method: "POST",
      url: "/api/peers/8",
      headers: { ...authHeader(), "content-type": "application/json" },
      payload: { muted: true },
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ error: "Чат не найден" });

    for (const [url, payload] of [
      ["/api/peers/nope", { muted: true }],
      ["/api/peers/7", { muted: "yes" }],
      ["/api/peers/7", []],
      ["/api/peers/07", { excluded: true }],
    ] as const) {
      const response = await app.inject({
        method: "POST",
        url,
        headers: { ...authHeader(), "content-type": "application/json" },
        payload,
      });
      expect(response.statusCode).toBe(400);
      expect(getPeer(db, 7)?.muted).toBe(false);
    }
  });
});

describe("GET /api/peers/:id/messages", () => {
  it("backfills an empty peer once, then pages older rows without calling VK", async () => {
    const items = Array.from({ length: 45 }, (_, index) => {
      return historyItem({
        id: 100 + index,
        date: 1_000 + index,
        text: index === 10 ? "line<br>two" : `m${index}`,
        out: index === 44 ? 1 : 0,
        attachments:
          index === 3
            ? [
                {
                  type: "photo",
                  photo: { sizes: [{ type: "w", url: "https://cdn.example/p.jpg", width: 10, height: 10 }] },
                },
              ]
            : [],
      });
    }).reverse();
    const rig = await harness({ history: { items } });
    upsertPeer(rig.db, { peerId: 7, title: "Аня", now: 1 });

    const first = await rig.app.inject({
      method: "GET",
      url: "/api/peers/7/messages",
      headers: authHeader(),
    });
    expect(first.statusCode).toBe(200);
    const page = first.json() as { messages: Array<Record<string, unknown>> };
    expect(page.messages).toHaveLength(40);
    expect(page.messages[0]).toMatchObject({ body: "m5", direction: "in" });
    expect(page.messages[39]).toMatchObject({ body: "m44", direction: "out", senderName: null });
    expect(page.messages[5]).toMatchObject({ body: "line\ntwo" });
    expect(page.messages.every((message) => !("senderVkId" in message) && !("randomId" in message))).toBe(true);
    expect(rig.historyCalls).toEqual([{ peerId: 7, count: HISTORY_BACKFILL_COUNT }]);
    expect(getPeer(rig.db, 7)).toMatchObject({ lastText: "m44", lastAt: 1_044 });

    const again = await rig.app.inject({
      method: "GET",
      url: "/api/peers/7/messages",
      headers: authHeader(),
    });
    expect(again.statusCode).toBe(200);
    expect(rig.historyCalls).toHaveLength(1);

    const oldest = page.messages[0]?.id;
    const older = await rig.app.inject({
      method: "GET",
      url: `/api/peers/7/messages?before=${oldest}`,
      headers: authHeader(),
    });
    expect(older.statusCode).toBe(200);
    const olderPage = older.json() as { messages: Array<{ body: string; extra: string | null }> };
    expect(olderPage.messages.map((message) => message.body)).toEqual(["m0", "m1", "m2", "m3", "m4"]);
    expect(olderPage.messages[3]?.extra).toContain("https://cdn.example/p.jpg");
    expect(rig.historyCalls).toHaveLength(1);

    const stored = listMessages(rig.db, 7, { limit: 100 });
    expect(stored).toHaveLength(45);
    expect(stored.filter((message) => message.direction === "out")).toHaveLength(1);
  });

  it("skips deleted, service, and foreign items and ignores a repeated vk id", async () => {
    const rig = await harness({
      history: {
        items: [
          historyItem({ id: 5, text: "first", date: 20 }),
          historyItem({ id: 5, text: "second", date: 10 }),
          historyItem({ id: 6, text: "gone", deleted: 1, date: 30 }),
          historyItem({ id: 7, text: "", date: 40, action: { type: "chat_title_update" } }),
          historyItem({ id: 8, peer_id: 9, text: "other", date: 50 }),
          { count: 1, items: [] },
        ],
      },
    });
    upsertPeer(rig.db, { peerId: 7, title: "Аня", now: 1 });

    const response = await rig.app.inject({
      method: "GET",
      url: "/api/peers/7/messages",
      headers: authHeader(),
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      messages: [
        {
          id: expect.any(Number),
          peerId: 7,
          vkMessageId: 5,
          direction: "in",
          senderName: null,
          body: "first",
          extra: null,
          media: null,
          createdAt: 20,
        },
      ],
    });
    expect(listMessages(rig.db, 7)).toHaveLength(1);
    expect(listMessages(rig.db, 9)).toHaveLength(0);
  });

  it("does not call VK when the peer already has a row or the page is before", async () => {
    const rig = await harness({
      history: { items: [historyItem({ id: 1, text: "from-vk" })] },
    });
    upsertPeer(rig.db, { peerId: 7, title: "Аня", now: 1 });
    upsertPeer(rig.db, { peerId: 8, title: "Боря", now: 1 });
    rig.db
      .prepare(
        `INSERT INTO messages (peer_id, vk_message_id, direction, body, created_at)
         VALUES (7, 3, 'in', 'local', 10)`,
      )
      .run();

    const local = await rig.app.inject({
      method: "GET",
      url: "/api/peers/7/messages",
      headers: authHeader(),
    });
    expect(local.json()).toMatchObject({ messages: [{ body: "local", vkMessageId: 3 }] });

    const beforeEmpty = await rig.app.inject({
      method: "GET",
      url: "/api/peers/8/messages?before=1",
      headers: authHeader(),
    });
    expect(beforeEmpty.statusCode).toBe(200);
    expect(beforeEmpty.json()).toEqual({ messages: [] });
    expect(rig.historyCalls).toEqual([]);
    expect(listMessages(rig.db, 8)).toHaveLength(0);
  });

  it("returns 502 when the backfill fails and writes nothing", async () => {
    const rig = await harness({ history: vkError(15, "Access denied") });
    upsertPeer(rig.db, { peerId: 7, title: "Аня", now: 1 });

    const failed = await rig.app.inject({
      method: "GET",
      url: "/api/peers/7/messages",
      headers: authHeader(),
    });
    expect(failed.statusCode).toBe(502);
    expect(failed.json()).toEqual({ error_code: 15, error_text: "Access denied" });
    expect(listMessages(rig.db, 7)).toHaveLength(0);
    expect(failed.body).not.toContain(TOKEN);

    rig.history = { items: [historyItem({ text: "later" })] };
    const loaded = await rig.app.inject({
      method: "GET",
      url: "/api/peers/7/messages",
      headers: authHeader(),
    });
    expect(loaded.statusCode).toBe(200);
    expect(loaded.json()).toMatchObject({ messages: [{ body: "later" }] });
  });

  it("hides a thrown secret when history fails without a VK code", async () => {
    const rig = await harness({ history: new Error("access_token=secret") });
    upsertPeer(rig.db, { peerId: 7, title: "Аня", now: 1 });
    const response = await rig.app.inject({
      method: "GET",
      url: "/api/peers/7/messages",
      headers: authHeader(),
    });
    expect(response.statusCode).toBe(502);
    expect(response.json()).toEqual({ error_text: "Не удалось загрузить сообщения" });
    expect(response.body).not.toContain("secret");
  });

  it("rejects a bad peer id or cursor and a missing peer", async () => {
    const { app, db, historyCalls } = await harness();
    upsertPeer(db, { peerId: 7, title: "Аня", now: 1 });
    for (const url of ["/api/peers/1e2/messages", "/api/peers/7/messages?before=0", "/api/peers/7/messages?before=abc"]) {
      const response = await app.inject({ method: "GET", url, headers: authHeader() });
      expect(response.statusCode).toBe(400);
    }
    const missing = await app.inject({
      method: "GET",
      url: "/api/peers/8/messages",
      headers: authHeader(),
    });
    expect(missing.statusCode).toBe(404);
    expect(historyCalls).toEqual([]);
  });
});

describe("POST /api/peers/:id/messages", () => {
  it("sends trimmed text through outbound-send and returns the stored row", async () => {
    const rig = await harness();
    upsertPeer(rig.db, { peerId: 7, title: "Аня", now: 1 });
    setPeerFlags(rig.db, 7, { muted: true }, 2);

    const sent = await rig.app.inject({
      method: "POST",
      url: "/api/peers/7/messages",
      headers: { ...authHeader(), "content-type": "application/json" },
      payload: { text: "  привет  " },
    });
    expect(sent.statusCode).toBe(200);
    const body = sent.json() as Record<string, unknown>;
    expect(body).toEqual({
      id: expect.any(Number),
      peerId: 7,
      vkMessageId: 5001,
      direction: "out",
      senderName: null,
      body: "привет",
      extra: null,
      media: null,
      createdAt: NOW,
    });
    expect(body).not.toHaveProperty("tgMessageId");
    expect(rig.sends).toEqual([{ peerId: 7, message: "привет", randomId: 17 }]);
    expect(getPeer(rig.db, 7)).toMatchObject({ muted: true, lastText: "привет", lastAt: NOW });
    expect(rig.historyCalls).toEqual([]);

    const exact = await rig.app.inject({
      method: "POST",
      url: "/api/peers/7/messages",
      headers: { ...authHeader(), "content-type": "application/json" },
      payload: { text: "я".repeat(OUTBOUND_TEXT_MAX) },
    });
    expect(exact.statusCode).toBe(200);
    expect(rig.sends).toHaveLength(2);
  });

  it("returns 400 for empty or too-long text and does not call VK", async () => {
    const rig = await harness();
    upsertPeer(rig.db, { peerId: 7, title: "Аня", now: 1 });
    const headers = { ...authHeader(), "content-type": "application/json" };

    const empty = await rig.app.inject({
      method: "POST",
      url: "/api/peers/7/messages",
      headers,
      payload: { text: "   " },
    });
    expect(empty.statusCode).toBe(400);
    expect(empty.json()).toEqual({ error: "Пустое сообщение" });

    const long = await rig.app.inject({
      method: "POST",
      url: "/api/peers/7/messages",
      headers,
      payload: { text: "я".repeat(OUTBOUND_TEXT_MAX + 1) },
    });
    expect(long.statusCode).toBe(400);
    expect(long.json()).toEqual({ error: "Слишком длинное сообщение" });

    const bad = await rig.app.inject({
      method: "POST",
      url: "/api/peers/7/messages",
      headers,
      payload: { text: 1 },
    });
    expect(bad.statusCode).toBe(400);
    expect(rig.sends).toEqual([]);
    expect(listMessages(rig.db, 7)).toHaveLength(0);
  });

  it("refuses an excluded peer and a missing peer", async () => {
    const rig = await harness();
    upsertPeer(rig.db, { peerId: 7, title: "Аня", now: 1 });
    setPeerFlags(rig.db, 7, { excluded: true }, 2);
    const headers = { ...authHeader(), "content-type": "application/json" };

    const excluded = await rig.app.inject({
      method: "POST",
      url: "/api/peers/7/messages",
      headers,
      payload: { text: "нет" },
    });
    expect(excluded.statusCode).toBe(403);
    expect(excluded.json()).toEqual({ error: "Этот чат исключён" });

    const missing = await rig.app.inject({
      method: "POST",
      url: "/api/peers/8/messages",
      headers,
      payload: { text: "нет" },
    });
    expect(missing.statusCode).toBe(404);
    expect(rig.sends).toEqual([]);
    expect(listMessages(rig.db, 7)).toHaveLength(0);
  });

  it("returns 502 with the VK code and writes no row", async () => {
    const rig = await harness({
      send: async () => {
        throw vkError(14, "Captcha needed");
      },
    });
    upsertPeer(rig.db, { peerId: 7, title: "Аня", now: 1 });

    const response = await rig.app.inject({
      method: "POST",
      url: "/api/peers/7/messages",
      headers: { ...authHeader(), "content-type": "application/json" },
      payload: { text: "привет" },
    });
    expect(response.statusCode).toBe(502);
    expect(response.json()).toEqual({ error_code: 14, error_text: "Captcha needed" });
    expect(listMessages(rig.db, 7)).toHaveLength(0);
    expect(getPeer(rig.db, 7)?.lastText).toBeNull();
  });

  it("hides a thrown secret when send fails without a VK code", async () => {
    const rig = await harness({
      send: async () => {
        throw new Error("access_token=secret");
      },
    });
    upsertPeer(rig.db, { peerId: 7, title: "Аня", now: 1 });
    const response = await rig.app.inject({
      method: "POST",
      url: "/api/peers/7/messages",
      headers: { ...authHeader(), "content-type": "application/json" },
      payload: { text: "привет" },
    });
    expect(response.statusCode).toBe(502);
    expect(response.json()).toEqual({ error_text: "Не удалось отправить" });
    expect(response.body).not.toContain("secret");
    expect(listMessages(rig.db, 7)).toHaveLength(0);
  });
});

const SUMMARY_MODEL = "test-model";

function summaryResult(overrides: Partial<SummaryResult> = {}): SummaryResult {
  return {
    text: "Темы\nдом\n\nЧто просят у вас\nнет\n\nСроки\nнет",
    startMessageId: 10,
    endMessageId: 40,
    cached: false,
    truncated: false,
    ...overrides,
  };
}

function summaryHeaders(authorization = authHeader().authorization): { authorization: string; "content-type": string } {
  return { authorization, "content-type": "application/json" };
}

function tableCount(db: Bridge, table: "summaries" | "peer_reads"): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
  return row.n;
}

describe("POST /api/peers/:id/summary", () => {
  it("returns the fake summary for a valid owner signature", async () => {
    const previousModel = process.env.GIGACHAT_MODEL;
    const previousToken = process.env.GIGACHAT_TOKEN;
    process.env.GIGACHAT_MODEL = "from-env";
    process.env.GIGACHAT_TOKEN = "secret-token";
    const seen: SummaryResult[] = [];
    const summarize = vi.fn<ApiSummarize>(async () => {
      const result = summaryResult({ text: `Темы\n${seen.length}` });
      seen.push(result);
      return { ...result, note: "not-in-the-body" } as SummaryResult;
    });
    try {
      const { app, db } = await harness({ summarize, model: SUMMARY_MODEL });
      upsertPeer(db, { peerId: 7, title: "Аня", now: 1 });
      setPeerFlags(db, 7, { muted: true }, 2);

      const unread = await app.inject({
        method: "POST",
        url: "/api/peers/7/summary",
        headers: summaryHeaders(),
        payload: { mode: "unread" },
      });
      expect(unread.statusCode).toBe(200);
      expect(unread.json()).toEqual(summaryResult({ text: "Темы\n0" }));
      expect(unread.body).not.toContain("not-in-the-body");
      expect(unread.body).not.toContain("secret-token");
      expect(unread.body).not.toContain("from-env");

      const last = await app.inject({
        method: "POST",
        url: "/api/peers/7/summary",
        headers: summaryHeaders(),
        payload: { mode: "last", limit: 50 },
      });
      expect(last.statusCode).toBe(200);
      expect(last.json()).toEqual(summaryResult({ text: "Темы\n1" }));

      const edge = await app.inject({
        method: "POST",
        url: "/api/peers/7/summary",
        headers: summaryHeaders(),
        payload: { mode: "last", limit: 1 },
      });
      expect(edge.statusCode).toBe(200);

      const cap = await app.inject({
        method: "POST",
        url: "/api/peers/7/summary",
        headers: summaryHeaders(),
        payload: { mode: "last", limit: 500 },
      });
      expect(cap.statusCode).toBe(200);

      const hours = await app.inject({
        method: "POST",
        url: "/api/peers/7/summary",
        headers: summaryHeaders(),
        payload: { mode: "hours", hours: 24 },
      });
      expect(hours.statusCode).toBe(200);
      expect(hours.json()).toEqual(summaryResult({ text: "Темы\n4" }));

      expect(summarize.mock.calls.map((call) => call[0])).toEqual([
        { peerId: 7, model: SUMMARY_MODEL, now: NOW, window: { mode: "unread" } },
        { peerId: 7, model: SUMMARY_MODEL, now: NOW, window: { mode: "last", limit: 50 } },
        { peerId: 7, model: SUMMARY_MODEL, now: NOW, window: { mode: "last", limit: 1 } },
        { peerId: 7, model: SUMMARY_MODEL, now: NOW, window: { mode: "last", limit: 500 } },
        { peerId: 7, model: SUMMARY_MODEL, now: NOW, window: { mode: "hours", hours: 24 } },
      ]);
      expect(tableCount(db, "summaries")).toBe(0);
      expect(tableCount(db, "peer_reads")).toBe(0);
      expect(getPeer(db, 7)).toMatchObject({ muted: true, excluded: false });
    } finally {
      if (previousModel === undefined) delete process.env.GIGACHAT_MODEL;
      else process.env.GIGACHAT_MODEL = previousModel;
      if (previousToken === undefined) delete process.env.GIGACHAT_TOKEN;
      else process.env.GIGACHAT_TOKEN = previousToken;
    }
  });

  it("returns 401 for a bad signature and does not call summarize", async () => {
    const summarize = vi.fn<ApiSummarize>(async () => summaryResult());
    const { app } = await harness({ summarize, model: SUMMARY_MODEL });
    const broken = ownerInitData().replace(/hash=([0-9a-f])/, (_match, digit: string) => {
      return `hash=${digit === "0" ? "1" : "0"}`;
    });
    const response = await app.inject({
      method: "POST",
      url: "/api/peers/7/summary",
      headers: summaryHeaders(`tma ${broken}`),
      payload: { mode: "unread" },
    });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: "Нет доступа" });
    expect(summarize).not.toHaveBeenCalled();
  });

  it("returns 503 when summarize or the model string is omitted", async () => {
    const { app, db } = await harness();
    upsertPeer(db, { peerId: 7, title: "Аня", now: 1 });

    const anonymous = await app.inject({
      method: "POST",
      url: "/api/peers/7/summary",
      headers: { "content-type": "application/json" },
      payload: { mode: "unread" },
    });
    expect(anonymous.statusCode).toBe(401);

    const off = await app.inject({
      method: "POST",
      url: "/api/peers/7/summary",
      headers: summaryHeaders(),
      payload: { mode: "unread" },
    });
    expect(off.statusCode).toBe(503);
    expect(off.json()).toEqual({ error: "Сводка выключена." });

    const listed = await app.inject({ method: "GET", url: "/api/peers", headers: authHeader() });
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toEqual({
      peers: [
        {
          peerId: 7,
          title: "Аня",
          kind: "user",
          muted: false,
          excluded: false,
          lastText: null,
          lastAt: null,
        },
      ],
    });

    const summarize = vi.fn<ApiSummarize>(async () => summaryResult());
    const noModel = await harness({ summarize });
    upsertPeer(noModel.db, { peerId: 7, title: "Аня", now: 1 });
    const missingModel = await noModel.app.inject({
      method: "POST",
      url: "/api/peers/7/summary",
      headers: summaryHeaders(),
      payload: { mode: "unread" },
    });
    expect(missingModel.statusCode).toBe(503);
    expect(missingModel.json()).toEqual({ error: "Сводка выключена." });
    expect(summarize).not.toHaveBeenCalled();

    const emptyModel = vi.fn<ApiSummarize>(async () => summaryResult());
    const blank = await harness({ summarize: emptyModel, model: "" });
    upsertPeer(blank.db, { peerId: 7, title: "Аня", now: 1 });
    const blankResponse = await blank.app.inject({
      method: "POST",
      url: "/api/peers/7/summary",
      headers: summaryHeaders(),
      payload: { mode: "last", limit: 50 },
    });
    expect(blankResponse.statusCode).toBe(503);
    expect(blankResponse.json()).toEqual({ error: "Сводка выключена." });
    expect(emptyModel).not.toHaveBeenCalled();
  });

  it("returns 404 for an unknown peer and an excluded peer, with the same body", async () => {
    const summarize = vi.fn<ApiSummarize>(async () => summaryResult());
    const { app, db } = await harness({ summarize, model: SUMMARY_MODEL });
    upsertPeer(db, { peerId: 7, title: "Аня", now: 1 });
    setPeerFlags(db, 7, { excluded: true }, 2);

    const missing = await app.inject({
      method: "POST",
      url: "/api/peers/8/summary",
      headers: summaryHeaders(),
      payload: { mode: "unread" },
    });
    const excluded = await app.inject({
      method: "POST",
      url: "/api/peers/7/summary",
      headers: summaryHeaders(),
      payload: { mode: "last", limit: 50 },
    });
    expect(missing.statusCode).toBe(404);
    expect(excluded.statusCode).toBe(404);
    expect(missing.json()).toEqual({ error: "Чат не найден" });
    expect(excluded.json()).toEqual(missing.json());
    expect(summarize).not.toHaveBeenCalled();
    expect(getPeer(db, 7)).toMatchObject({ excluded: true });
  });

  it("returns 400 for a bad window and does not call summarize", async () => {
    const summarize = vi.fn<ApiSummarize>(async () => summaryResult());
    const { app, db } = await harness({ summarize, model: SUMMARY_MODEL });
    upsertPeer(db, { peerId: 7, title: "Аня", now: 1 });
    const headers = summaryHeaders();
    const cases: Array<{ url: string; payload: unknown }> = [
      { url: "/api/peers/7/summary", payload: { mode: "since", messageId: 1 } },
      { url: "/api/peers/7/summary", payload: { mode: "tomorrow" } },
      { url: "/api/peers/7/summary", payload: {} },
      { url: "/api/peers/7/summary", payload: [] },
      { url: "/api/peers/7/summary", payload: { mode: "last" } },
      { url: "/api/peers/7/summary", payload: { mode: "last", limit: 0 } },
      { url: "/api/peers/7/summary", payload: { mode: "last", limit: 501 } },
      { url: "/api/peers/7/summary", payload: { mode: "last", limit: -1 } },
      { url: "/api/peers/7/summary", payload: { mode: "last", limit: 1.5 } },
      { url: "/api/peers/7/summary", payload: { mode: "last", limit: "50" } },
      { url: "/api/peers/7/summary", payload: { mode: "hours", hours: 12 } },
      { url: "/api/peers/7/summary", payload: { mode: "hours", hours: 0 } },
      { url: "/api/peers/7/summary", payload: { mode: "hours", hours: 48 } },
      { url: "/api/peers/7/summary", payload: { mode: "hours", hours: "24" } },
      { url: "/api/peers/7/summary", payload: { mode: "hours" } },
      { url: "/api/peers/nope/summary", payload: { mode: "unread" } },
      { url: "/api/peers/1e2/summary", payload: { mode: "unread" } },
    ];
    for (const item of cases) {
      const response = await app.inject({
        method: "POST",
        url: item.url,
        headers,
        payload: item.payload as never,
      });
      expect(response.statusCode, JSON.stringify(item)).toBe(400);
      expect(response.json()).toEqual({ error: "Некорректный запрос" });
    }
    expect(summarize).not.toHaveBeenCalled();
  });

  it("maps InvalidSummaryLimitError to 400 without the internal sentence", async () => {
    const summarize = vi.fn<ApiSummarize>(() => {
      throw new InvalidSummaryLimitError();
    });
    const { app, db } = await harness({ summarize, model: SUMMARY_MODEL });
    upsertPeer(db, { peerId: 7, title: "Аня", now: 1 });
    const response = await app.inject({
      method: "POST",
      url: "/api/peers/7/summary",
      headers: summaryHeaders(),
      payload: { mode: "last", limit: 50 },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: "Некорректный запрос" });
    expect(response.body).not.toContain("summary limit");
    expect(summarize).toHaveBeenCalledOnce();
  });

  it("maps LlmProviderError to 502 and the owner phrase only", async () => {
    const leak = 'Bearer secret-token {"choices":[{"message":{"content":"model-body"}}]}';
    let kind: LlmErrorKind = "auth";
    const summarize = vi.fn<ApiSummarize>(async () => {
      throw new LlmProviderError(kind, leak);
    });
    const { app, db } = await harness({ summarize, model: SUMMARY_MODEL });
    upsertPeer(db, { peerId: 7, title: "Аня", now: 1 });
    const kinds: LlmErrorKind[] = ["auth", "quota", "rate", "context", "refused", "unavailable"];
    for (const current of kinds) {
      kind = current;
      const response = await app.inject({
        method: "POST",
        url: "/api/peers/7/summary",
        headers: summaryHeaders(),
        payload: { mode: "unread" },
      });
      expect(response.statusCode).toBe(502);
      expect(response.json()).toEqual({ error: summaryFailureText(current) });
      expect(response.body).not.toContain("secret-token");
      expect(response.body).not.toContain("model-body");
      expect(response.body).not.toContain(SUMMARY_MODEL);
    }
    expect(tableCount(db, "summaries")).toBe(0);
  });

  it("returns 200 for an empty window and writes nothing", async () => {
    const empty = summaryResult({
      text: "В этом окне нет сообщений",
      startMessageId: null,
      endMessageId: null,
      cached: false,
      truncated: false,
    });
    const summarize = vi.fn<ApiSummarize>(async () => empty);
    const { app, db } = await harness({ summarize, model: SUMMARY_MODEL });
    upsertPeer(db, { peerId: 7, title: "Аня", now: 1 });
    const response = await app.inject({
      method: "POST",
      url: "/api/peers/7/summary",
      headers: summaryHeaders(),
      payload: { mode: "hours", hours: 24 },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      text: "В этом окне нет сообщений",
      startMessageId: null,
      endMessageId: null,
      cached: false,
      truncated: false,
    });
    expect(tableCount(db, "summaries")).toBe(0);
    expect(tableCount(db, "peer_reads")).toBe(0);
    expect(listMessages(db, 7)).toHaveLength(0);
    expect(summarize).toHaveBeenCalledOnce();
  });
});

describe("options", () => {
  it("rejects an empty bot token before serving", async () => {
    const db = openDatabase(":memory:");
    dbs.push(db);
    await expect(
      createServer({
        staticRoot: path.join(tmpdir(), "vk2tg-api-bad-options"),
        registerApi: createApiRegistration({
          db,
          botToken: "",
          ownerId: OWNER_ID,
          outbound: createOutboundSend({
            db,
            vk: { async send() { return 1; } },
            now: () => NOW,
          }),
          history: { async getHistory() { return { items: [] }; } },
        }),
      }),
    ).rejects.toThrow(/botToken/);
  });
});
