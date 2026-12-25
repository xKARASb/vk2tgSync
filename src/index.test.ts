import { createHmac } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import type { Bot } from "grammy";
import { afterEach, describe, expect, it, vi } from "vitest";

import { loadConfig, DEFAULT_GIGACHAT_AUTH_URL, DEFAULT_GIGACHAT_SCOPE } from "./config.js";
import { insertMessage } from "./db/messages.js";
import { bridgeDbPath, openDatabase } from "./db/open.js";
import { upsertPeer } from "./db/peers.js";
import type { FastifyInstance } from "fastify";
import {
  installShutdown,
  main,
  MENU_BUTTON_TEXT,
  startBridge,
  type Bridge,
  type BridgeOverrides,
} from "./index.js";
import { createGigachat, type CreateGigachatOptions } from "./llm/gigachat.js";
import type { LlmProvider } from "./llm/provider.js";
import * as mediaCleanup from "./media/cleanup.js";
import { saveMediaFile } from "./media/store.js";
import { createBot, type CreateBotOptions } from "./tg/bot.js";
import { VKME_MINT_URL } from "./vk/auth.js";

vi.mock("./llm/gigachat.js", () => ({
  createGigachat: vi.fn(() => {
    throw new Error("createGigachat was called");
  }),
}));
import type { Inbound } from "./vk/events.js";
import type { RunVkLongPollOptions } from "./vk/longpoll.js";

const TOKEN = "123456:boot-secret-token";
const COOKIES = "remixdsid=boot-secret-cookie";
const GIGA_TOKEN = "gigachat-boot-secret-token";
const CHAT_BODY = "boot-chat-body-secret";
const FAKE_SUMMARY = "boot-fake-summary-text";
const SUMMARY_OFF = "Сводка выключена.";
const OWNER_ID = 424242;
const USER_AGENT = "BootTestAgent/1.0";
const PUBLIC_URL = "https://bridge.example";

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

type TgUpdate = Parameters<Bot["handleUpdate"]>[0];

interface ApiCall {
  method: string;
  payload: Record<string, unknown>;
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bridges: Bridge[] = [];

afterEach(async () => {
  await Promise.all(bridges.splice(0).map((bridge) => bridge.stop()));
  vi.mocked(createGigachat).mockReset();
  vi.mocked(createGigachat).mockImplementation(() => {
    throw new Error("createGigachat was called");
  });
});

describe("main", () => {
  it("prints only the missing variable names and exits 1", async () => {
    const chunks: string[] = [];
    const write = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      chunks.push(String(chunk));
      return true;
    });
    const exit = vi.spyOn(process, "exit").mockImplementation((code?: string | number | null): never => {
      throw new Error(`exit:${String(code)}`);
    });
    const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network"));
    try {
      await expect(main({})).rejects.toThrow("exit:1");
      const printed = chunks.join("");
      expect(printed).toBe("TG_BOT_TOKEN\nTG_OWNER_ID\nVK_COOKIES\nPUBLIC_BASE_URL\nDOMAIN\n");
      expect(printed).not.toContain(TOKEN);
      expect(printed).not.toContain(COOKIES);
      expect(network).not.toHaveBeenCalled();
    } finally {
      write.mockRestore();
      exit.mockRestore();
      network.mockRestore();
    }
  });
});

describe("signals", () => {
  function captureSignals(): {
    handlers: Map<string, () => void>;
    exits: number[];
    restore: () => void;
  } {
    const handlers = new Map<string, () => void>();
    const exits: number[] = [];
    const onSpy = vi.spyOn(process, "on").mockImplementation(((event: string, listener: () => void) => {
      if (event === "SIGINT" || event === "SIGTERM") handlers.set(event, listener);
      return process;
    }) as typeof process.on);
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: string | number | null) => {
      exits.push(Number(code));
      return undefined as never;
    }) as typeof process.exit);
    return {
      handlers,
      exits,
      restore: () => {
        onSpy.mockRestore();
        exitSpy.mockRestore();
      },
    };
  }

  it("stops once on SIGTERM and SIGINT, then exits 0", async () => {
    const captured = captureSignals();
    try {
      let stops = 0;
      installShutdown(async () => {
        stops += 1;
      });
      expect([...captured.handlers.keys()].sort()).toEqual(["SIGINT", "SIGTERM"]);
      captured.handlers.get("SIGTERM")?.();
      captured.handlers.get("SIGINT")?.();
      await vi.waitFor(() => expect(captured.exits).toEqual([0]));
      expect(stops).toBe(1);
    } finally {
      captured.restore();
    }
  });

  it("exits 1 when shutdown fails", async () => {
    const captured = captureSignals();
    try {
      installShutdown(async () => {
        throw new Error("stop failed");
      });
      captured.handlers.get("SIGINT")?.();
      await vi.waitFor(() => expect(captured.exits).toEqual([1]));
    } finally {
      captured.restore();
    }
  });
});

describe("startBridge", () => {
  it("wires the process with stubs and stops media cleanup, poll, bot, HTTP, then the database", async () => {
    const logs: string[] = [];
    const order: string[] = [];
    const opened: string[] = [];
    const calls: ApiCall[] = [];
    const fetches: { url: string; cookie: string | null; userAgent: string | null }[] = [];
    let poll: RunVkLongPollOptions | undefined;
    let http: FastifyInstance | undefined;
    let database: ReturnType<typeof openDatabase> | undefined;
    let bot: Bot | undefined;
    const created: CreateBotOptions[] = [];
    const stderr: string[] = [];
    const stdout: string[] = [];
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderr.push(String(chunk));
      return true;
    });
    const outSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      stdout.push(String(chunk));
      return true;
    });
    const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network"));
    const mediaStart = vi.spyOn(mediaCleanup, "start");
    const mediaStop = vi.spyOn(mediaCleanup, "stop");

    const dataDir = mkdtempSync(path.join(tmpdir(), "vk2tg-boot-"));
    let expiredFile = "";
    let freshFile = "";
    const config = loadConfig({
      TG_BOT_TOKEN: TOKEN,
      TG_OWNER_ID: String(OWNER_ID),
      VK_COOKIES: COOKIES,
      PUBLIC_BASE_URL: PUBLIC_URL,
      DOMAIN: "bridge.example",
      DATA_DIR: dataDir,
      PORT: "3210",
      VK_USER_AGENT: USER_AGENT,
    });

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const headers = new Headers(init?.headers);
      fetches.push({
        url,
        cookie: headers.get("cookie"),
        userAgent: headers.get("user-agent"),
      });
      if (url !== VKME_MINT_URL) {
        return new Response("no", { status: 500 });
      }
      return new Response(
        JSON.stringify([{ access_token: "minted-token", expires: 3600, user_id: 99, profile_type: 0 }]),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    try {
      const bridge = await startBridge(config, {
        fetch: fetchImpl,
        staticRoot: path.join(tmpdir(), "vk2tg-boot-no-static"),
        log: (message) => logs.push(message),
        openDatabase: (filename) => {
          opened.push(filename);
          const db = openDatabase(":memory:");
          database = db;
          expiredFile = seedStoredFile(db, dataDir, 7, 1);
          freshFile = seedStoredFile(db, dataDir, 8, Math.floor(Date.now() / 1000));
          const close = db.close.bind(db);
          db.close = () => {
            order.push("db-stop");
            return close();
          };
          return db;
        },
        createBot: (options) => {
          created.push(options);
          bot = stubBot(options, calls);
          return bot;
        },
        listen: async (app, port) => {
          http = app;
          expect(port).toBe(3210);
          const close = app.close.bind(app);
          app.close = (async () => {
            order.push("http-stop");
            return close();
          }) as typeof app.close;
          return "stub";
        },
        startBot: async () => {
          order.push("bot-start");
        },
        stopBot: async () => {
          order.push("bot-stop");
        },
        runLongPoll: async (options) => {
          poll = options;
          order.push("poll-start");
          await new Promise<void>((resolve) => {
            if (options.signal?.aborted) {
              resolve();
              return;
            }
            options.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          order.push("poll-stop");
        },
      });
      bridges.push(bridge);

      await vi.waitFor(() => expect(poll).toBeDefined());
      const running = poll;
      if (!running || !http || !database || !bot) throw new Error("bridge did not wire");

      expect(config.gigachat.enabled).toBe(false);
      expect(config.gigachat.token).toBe("");
      expect(config.mediaRetentionDays).toBe(14);
      expect(config.mediaMaxTotalMb).toBeNull();
      expect(created).toEqual([{ token: TOKEN, ownerId: OWNER_ID }]);
      expect(opened).toEqual([bridgeDbPath(dataDir)]);
      expect(existsSync(expiredFile)).toBe(false);
      expect(existsSync(freshFile)).toBe(true);
      const keptFiles = database.prepare("SELECT COUNT(*) AS n FROM media_files").get() as { n: number };
      expect(keptFiles.n).toBe(1);
      expect(mediaStart).toHaveBeenCalledTimes(1);
      expect(mediaStart).toHaveBeenCalledWith({
        db: database,
        dataDir,
        retentionDays: config.mediaRetentionDays,
        maxTotalMb: config.mediaMaxTotalMb,
      });
      expect(running.selfId).toBe(99);
      expect(running.userAgent).toBe(USER_AGENT);
      expect(running.db).toBe(database);

      const health = await http.inject({ method: "GET", url: "/healthz" });
      expect(health.statusCode).toBe(200);
      expect(health.body).toBe("ok");
      const api = await http.inject({ method: "GET", url: "/api/peers" });
      expect(api.statusCode).toBe(401);
      const polls = await http.inject({ method: "GET", url: "/api/polls/1/0" });
      expect(polls.statusCode).toBe(401);
      const ticket = await http.inject({
        method: "POST",
        url: "/api/media/ticket",
        payload: { messageId: 1, index: 0 },
      });
      expect(ticket.statusCode).toBe(401);
      const media = await http.inject({ method: "GET", url: "/media/1/0" });
      expect(media.statusCode).toBe(401);
      expect(fetches).toEqual([{ url: VKME_MINT_URL, cookie: COOKIES, userAgent: USER_AGENT }]);

      const menu = calls.find((call) => call.method === "setChatMenuButton");
      expect(menu?.payload.chat_id).toBe(OWNER_ID);
      expect(menu?.payload.menu_button).toEqual({
        type: "web_app",
        text: MENU_BUTTON_TEXT,
        web_app: { url: PUBLIC_URL },
      });

      await bot.handleUpdate(commandUpdate("/start"));
      await bot.handleUpdate(textUpdate("привет"));
      await bot.handleUpdate(callbackUpdate("m:5"));
      const texts = calls
        .filter((call) => call.method === "sendMessage")
        .map((call) => call.payload.text);
      expect(texts).toEqual([
        expect.stringContaining("тот же диалог ВК"),
        "Нет связи с чатом ВК.",
      ]);
      const answered = calls.find((call) => call.method === "answerCallbackQuery");
      expect(answered?.payload.text).toBe("Чат не найден");

      const deleted: Inbound = {
        peerId: 10,
        vkMessageId: 1,
        outgoing: false,
        deleted: true,
        service: false,
        sentAt: 1_700_000_000,
        text: "hidden",
      };
      const before = database.prepare("SELECT COUNT(*) AS n FROM messages").get() as { n: number };
      await running.onEvent(deleted);
      const messages = database.prepare("SELECT COUNT(*) AS n FROM messages").get() as { n: number };
      expect(before.n).toBe(2);
      expect(messages.n).toBe(before.n);

      expect(order).toEqual(["bot-start", "poll-start"]);
      await bridge.stop();
      await bridge.stop();
      expect(order).toEqual(["bot-start", "poll-start", "poll-stop", "bot-stop", "http-stop", "db-stop"]);
      expect(mediaStop).toHaveBeenCalledTimes(1);
      expect(running.signal?.aborted).toBe(true);
      expect(() => database?.prepare("SELECT 1").get()).toThrow();

      const printed = [...logs, ...stderr, ...stdout].join("\n");
      expect(printed).not.toContain(TOKEN);
      expect(printed).not.toContain(COOKIES);
      expect(printed).not.toContain("minted-token");
      expect(logs.some((line) => line.includes("listening on 3210"))).toBe(true);
      expect(network).not.toHaveBeenCalled();
      expect(vi.mocked(createGigachat)).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
      outSpy.mockRestore();
      network.mockRestore();
      mediaStart.mockRestore();
      mediaStop.mockRestore();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("leaves summary off when the token is empty and does not create a provider", async () => {
    let providerCalls = 0;
    const llmProvider: LlmProvider = {
      complete: () => {
        providerCalls += 1;
        return Promise.resolve({ text: "should-not-run" });
      },
    };
    const boot = await bootStubs({}, { llmProvider });
    try {
      const summary = await postSummary(boot.http, 1, { mode: "last", limit: 50 });
      expect(summary.statusCode).toBe(503);
      expect(summary.json()).toEqual({ error: SUMMARY_OFF });

      await boot.bot.handleUpdate(commandUpdate("/summary"));
      const texts = boot.calls
        .filter((call) => call.method === "sendMessage")
        .map((call) => call.payload.text);
      expect(texts).toEqual([SUMMARY_OFF]);
      expect(providerCalls).toBe(0);
      expect(vi.mocked(createGigachat)).not.toHaveBeenCalled();

      await boot.bridge.stop();
      const text = printed(boot);
      expect(text).not.toContain(TOKEN);
      expect(text).not.toContain(COOKIES);
      expect(text).not.toContain("should-not-run");
      expectNoGigachatFetch(boot.network);
    } finally {
      boot.restore();
    }
  });

  it("uses the injected provider for a signed summary and does not call GigaChat", async () => {
    let providerCalls = 0;
    const llmProvider: LlmProvider = {
      complete: () => {
        providerCalls += 1;
        return Promise.resolve({ text: FAKE_SUMMARY });
      },
    };
    const boot = await bootStubs(
      { GIGACHAT_TOKEN: GIGA_TOKEN, GIGACHAT_MODEL: "GigaChat-2-Pro" },
      { llmProvider },
    );
    try {
      insertChat(boot.db, CHAT_BODY);
      const summary = await postSummary(boot.http, 7, { mode: "last", limit: 50 });
      expect(summary.statusCode).toBe(200);
      expect(summary.json()).toMatchObject({ text: FAKE_SUMMARY, cached: false });
      expect(summary.body).not.toContain(GIGA_TOKEN);
      expect(summary.body).not.toContain(CHAT_BODY);
      expect(providerCalls).toBe(1);
      expect(vi.mocked(createGigachat)).not.toHaveBeenCalled();

      const row = boot.db.prepare("SELECT model, body FROM summaries").get() as {
        model: string;
        body: string;
      };
      expect(row).toEqual({ model: "GigaChat-2-Pro", body: FAKE_SUMMARY });

      await boot.bridge.stop();
      const text = printed(boot);
      expect(text).not.toContain(GIGA_TOKEN);
      expect(text).not.toContain(TOKEN);
      expect(text).not.toContain(COOKIES);
      expect(text).not.toContain(CHAT_BODY);
      expect(text).not.toContain(FAKE_SUMMARY);
      expectNoGigachatFetch(boot.network);
      expect(boot.network).not.toHaveBeenCalled();
    } finally {
      boot.restore();
    }
  });

  it("calls createGigachat with config and the bridge signal when no provider is injected", async () => {
    const built: CreateGigachatOptions[] = [];
    const llmProvider: LlmProvider = {
      complete: () => Promise.resolve({ text: FAKE_SUMMARY }),
    };
    vi.mocked(createGigachat).mockImplementation((options) => {
      built.push(options);
      return llmProvider;
    });
    const boot = await bootStubs({
      GIGACHAT_TOKEN: GIGA_TOKEN,
      GIGACHAT_MODEL: "GigaChat-2-Pro",
      GIGACHAT_BASE_URL: "https://gigachat.example",
      GIGACHAT_TIMEOUT_MS: "15000",
    });
    try {
      const options = built[0];
      if (!options) throw new Error("createGigachat was not called");
      expect(options).toEqual({
        token: GIGA_TOKEN,
        model: "GigaChat-2-Pro",
        baseUrl: "https://gigachat.example",
        authUrl: DEFAULT_GIGACHAT_AUTH_URL,
        scope: DEFAULT_GIGACHAT_SCOPE,
        timeoutMs: 15_000,
        signal: expect.any(AbortSignal),
      });
      expect(options.signal?.aborted).toBe(false);

      insertChat(boot.db, CHAT_BODY);
      const summary = await postSummary(boot.http, 7, { mode: "last", limit: 50 });
      expect(summary.statusCode).toBe(200);
      expect(summary.json()).toMatchObject({ text: FAKE_SUMMARY });
      expectNoGigachatFetch(boot.network);
      expect(boot.network).not.toHaveBeenCalled();

      await boot.bridge.stop();
      expect(options.signal?.aborted).toBe(true);
      const text = printed(boot);
      expect(text).not.toContain(GIGA_TOKEN);
      expect(text).not.toContain(CHAT_BODY);
      expect(text).not.toContain(FAKE_SUMMARY);
    } finally {
      boot.restore();
    }
  });

  it("marks /healthz degraded when the poll loop is stale and exits so Docker can restart", async () => {
    let now = 1_000_000;
    const exits: number[] = [];
    const logs: string[] = [];
    const dataDir = mkdtempSync(path.join(tmpdir(), "vk2tg-watchdog-"));
    const config = loadConfig({
      TG_BOT_TOKEN: TOKEN,
      TG_OWNER_ID: String(OWNER_ID),
      VK_COOKIES: COOKIES,
      PUBLIC_BASE_URL: PUBLIC_URL,
      DOMAIN: "bridge.example",
      DATA_DIR: dataDir,
      PORT: "3212",
    });
    let http: FastifyInstance | undefined;
    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url !== VKME_MINT_URL) return new Response("no", { status: 500 });
      return new Response(
        JSON.stringify([{ access_token: "minted-token", expires: 3600, user_id: 99, profile_type: 0 }]),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    try {
      const bridge = await startBridge(config, {
        fetch: fetchImpl,
        staticRoot: path.join(tmpdir(), "vk2tg-boot-no-static"),
        log: (message) => logs.push(message),
        openDatabase: () => openDatabase(":memory:"),
        createBot: (options) => stubBot(options, []),
        listen: async (app) => {
          http = app;
          return "stub";
        },
        startBot: async () => undefined,
        stopBot: async () => undefined,
        runLongPoll: async (options) => {
          if (options.signal?.aborted || !options.signal) return;
          await new Promise<void>((resolve) => {
            options.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
        },
        nowMs: () => now,
        pollStaleMs: 100,
        pollWatchdogMs: 200,
        watchdogIntervalMs: 20,
        exitProcess: (code) => {
          exits.push(code);
        },
      });
      bridges.push(bridge);
      if (!http) throw new Error("http missing");

      const fresh = await http.inject({ method: "GET", url: "/healthz" });
      expect(fresh.statusCode).toBe(200);
      expect(fresh.body).toBe("ok");

      now += 100;
      const stale = await http.inject({ method: "GET", url: "/healthz" });
      expect(stale.statusCode).toBe(503);
      expect(stale.body).toBe("degraded");

      now += 100;
      await vi.waitFor(() => expect(exits).toEqual([1]));
      expect(logs.some((line) => line.includes("poll stalled"))).toBe(true);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("start command", () => {
  it("matches the Docker image command and is not overridden by compose", () => {
    const pkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8")) as {
      scripts?: { start?: string };
    };
    const dockerfile = readFileSync(path.join(repoRoot, "Dockerfile"), "utf8");
    const compose = readFileSync(path.join(repoRoot, "docker-compose.yml"), "utf8");
    expect(pkg.scripts?.start).toBe("node dist/index.js");
    expect(dockerfile).toContain('CMD ["node", "dist/index.js"]');
    expect(compose).not.toMatch(/^\s*command:/m);
  });
});

interface BootHandle {
  bridge: Bridge;
  http: FastifyInstance;
  db: ReturnType<typeof openDatabase>;
  bot: Bot;
  calls: ApiCall[];
  logs: string[];
  stderr: string[];
  stdout: string[];
  network: ReturnType<typeof vi.spyOn>;
  restore: () => void;
}

/** Same initData signature as the API route tests. auth_date is the current Unix second. */
function signedInitData(fields: Record<string, string>, token: string): string {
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
  return signedInitData(
    {
      auth_date: String(Math.floor(Date.now() / 1000)),
      user: JSON.stringify({ id: ownerId, first_name: "Owner" }),
    },
    token,
  );
}

function insertChat(db: ReturnType<typeof openDatabase>, body: string): void {
  upsertPeer(db, { peerId: 7, title: "Аня", now: 1_700_000_000 });
  insertMessage(db, {
    peerId: 7,
    vkMessageId: 1,
    direction: "in",
    senderName: "Аня",
    body,
    createdAt: 1_700_000_000,
  });
}

function postSummary(
  http: FastifyInstance,
  peerId: number,
  payload: { mode: "last"; limit: number },
) {
  return http.inject({
    method: "POST",
    url: `/api/peers/${peerId}/summary`,
    headers: {
      authorization: `tma ${ownerInitData()}`,
      "content-type": "application/json",
    },
    payload,
  });
}

function printed(boot: BootHandle): string {
  return [...boot.logs, ...boot.stderr, ...boot.stdout].join("\n");
}

function expectNoGigachatFetch(network: ReturnType<typeof vi.spyOn>): void {
  for (const call of network.mock.calls) {
    const input: unknown = call[0];
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input instanceof Request
            ? input.url
            : "";
    expect(url).not.toContain("api.giga.chat");
    expect(url).not.toContain("ngw.devices.sberbank.ru");
    expect(url).not.toContain("gigachat.devices.sberbank.ru");
  }
}

async function bootStubs(
  extraEnv: Record<string, string>,
  bridgeOverrides: Pick<BridgeOverrides, "llmProvider"> = {},
): Promise<BootHandle> {
  const logs: string[] = [];
  const stderr: string[] = [];
  const stdout: string[] = [];
  const calls: ApiCall[] = [];
  const errSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr.push(String(chunk));
    return true;
  });
  const outSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdout.push(String(chunk));
    return true;
  });
  const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network"));
  const restore = (): void => {
    errSpy.mockRestore();
    outSpy.mockRestore();
    network.mockRestore();
  };

  let http: FastifyInstance | undefined;
  let database: ReturnType<typeof openDatabase> | undefined;
  let bot: Bot | undefined;
  const config = loadConfig({
    TG_BOT_TOKEN: TOKEN,
    TG_OWNER_ID: String(OWNER_ID),
    VK_COOKIES: COOKIES,
    PUBLIC_BASE_URL: PUBLIC_URL,
    DOMAIN: "bridge.example",
    DATA_DIR: path.join(tmpdir(), "vk2tg-boot-summary"),
    PORT: "3211",
    VK_USER_AGENT: USER_AGENT,
    ...extraEnv,
  });

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (
      url.includes("api.giga.chat") ||
      url.includes("ngw.devices.sberbank.ru") ||
      url.includes("gigachat.devices.sberbank.ru")
    ) {
      throw new Error("vk fetch was asked for GigaChat");
    }
    const headers = new Headers(init?.headers);
    if (url !== VKME_MINT_URL || headers.get("cookie") !== COOKIES) {
      return new Response("no", { status: 500 });
    }
    return new Response(
      JSON.stringify([{ access_token: "minted-token", expires: 3600, user_id: 99, profile_type: 0 }]),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  try {
    const overrides: BridgeOverrides = {
      fetch: fetchImpl,
      staticRoot: path.join(tmpdir(), "vk2tg-boot-no-static"),
      log: (message) => logs.push(message),
      openDatabase: () => {
        const db = openDatabase(":memory:");
        database = db;
        return db;
      },
      createBot: (options) => {
        bot = stubBot(options, calls);
        return bot;
      },
      listen: async (app) => {
        http = app;
        return "stub";
      },
      startBot: async () => undefined,
      stopBot: async () => undefined,
      runLongPoll: async (options) => {
        if (options.signal?.aborted || !options.signal) return;
        await new Promise<void>((resolve) => {
          options.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      },
    };
    if (bridgeOverrides.llmProvider) overrides.llmProvider = bridgeOverrides.llmProvider;

    const bridge = await startBridge(config, overrides);
    bridges.push(bridge);
    if (!http || !database || !bot) throw new Error("bridge did not wire");
    return { bridge, http, db: database, bot, calls, logs, stderr, stdout, network, restore };
  } catch (error) {
    restore();
    throw error;
  }
}

function seedStoredFile(
  db: ReturnType<typeof openDatabase>,
  dataDir: string,
  peerId: number,
  storedAt: number,
): string {
  db.prepare("INSERT INTO peers (peer_id, updated_at) VALUES (?, ?)").run(peerId, 1);
  const inserted = db
    .prepare(
      `INSERT INTO messages (peer_id, vk_message_id, direction, body, created_at, media)
       VALUES (?, 1, 'in', 'seed', 1, ?)`,
    )
    .run(peerId, '[{"kind":"photo","ownerId":1,"id":2}]');
  const messageId = Number(inserted.lastInsertRowid);
  saveMediaFile(db, dataDir, {
    messageId,
    attachIndex: 0,
    bytes: Buffer.from("photo"),
    contentType: "image/jpeg",
    storedAt,
  });
  return path.join(dataDir, "media", String(messageId), "0");
}

function stubBot(options: CreateBotOptions, calls: ApiCall[]): Bot {
  const bot = createBot(options);
  bot.botInfo = BOT_INFO;
  bot.api.config.use((_prev, method, payload) => {
    const body = payload as Record<string, unknown>;
    calls.push({ method, payload: body });
    if (method === "sendMessage") {
      const chatId = typeof body.chat_id === "number" ? body.chat_id : OWNER_ID;
      return Promise.resolve({
        ok: true,
        result: {
          message_id: calls.length,
          date: 1_700_000_000,
          chat: { id: chatId, type: "private", first_name: "Owner" },
          text: body.text,
        },
      } as never);
    }
    if (method === "answerCallbackQuery" || method === "setChatMenuButton") {
      return Promise.resolve({ ok: true, result: true } as never);
    }
    return Promise.reject(new Error(`unexpected Bot API method ${method}`));
  });
  return bot;
}

function commandUpdate(text: string): TgUpdate {
  return {
    update_id: 1,
    message: {
      message_id: 1,
      date: 1_700_000_000,
      chat: { id: OWNER_ID, type: "private", first_name: "Owner" },
      from: { id: OWNER_ID, is_bot: false, first_name: "Owner" },
      text,
      entities: [{ type: "bot_command", offset: 0, length: text.split(/\s/)[0]?.length ?? text.length }],
    },
  };
}

function textUpdate(text: string): TgUpdate {
  return {
    update_id: 2,
    message: {
      message_id: 2,
      date: 1_700_000_000,
      chat: { id: OWNER_ID, type: "private", first_name: "Owner" },
      from: { id: OWNER_ID, is_bot: false, first_name: "Owner" },
      text,
    },
  };
}

function callbackUpdate(data: string): TgUpdate {
  return {
    update_id: 3,
    callback_query: {
      id: "cb-3",
      from: { id: OWNER_ID, is_bot: false, first_name: "Owner" },
      chat_instance: "instance",
      data,
      message: {
        message_id: 1,
        date: 1_700_000_000,
        chat: { id: OWNER_ID, type: "private", first_name: "Owner" },
        text: "post",
      },
    },
  };
}
