import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import type { Bot } from "grammy";
import { afterEach, describe, expect, it, vi } from "vitest";

import { loadConfig } from "./config.js";
import { bridgeDbPath, openDatabase } from "./db/open.js";
import type { FastifyInstance } from "fastify";
import {
  installShutdown,
  main,
  MENU_BUTTON_TEXT,
  startBridge,
  type Bridge,
} from "./index.js";
import { createBot, type CreateBotOptions } from "./tg/bot.js";
import { VKME_MINT_URL } from "./vk/auth.js";
import type { Inbound } from "./vk/events.js";
import type { RunVkLongPollOptions } from "./vk/longpoll.js";

const TOKEN = "123456:boot-secret-token";
const COOKIES = "remixdsid=boot-secret-cookie";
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
  it("wires the process with stubs and stops poll, bot, HTTP, then the database", async () => {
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

    const dataDir = path.join(tmpdir(), "vk2tg-boot-absent");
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

      expect(created).toEqual([{ token: TOKEN, ownerId: OWNER_ID }]);
      expect(opened).toEqual([bridgeDbPath(dataDir)]);
      expect(fetches).toEqual([{ url: VKME_MINT_URL, cookie: COOKIES, userAgent: USER_AGENT }]);
      expect(running.selfId).toBe(99);
      expect(running.userAgent).toBe(USER_AGENT);
      expect(running.db).toBe(database);

      const health = await http.inject({ method: "GET", url: "/healthz" });
      expect(health.statusCode).toBe(200);
      expect(health.body).toBe("ok");
      const api = await http.inject({ method: "GET", url: "/api/peers" });
      expect(api.statusCode).toBe(401);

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
      await running.onEvent(deleted);
      const messages = database.prepare("SELECT COUNT(*) AS n FROM messages").get() as { n: number };
      expect(messages.n).toBe(0);

      expect(order).toEqual(["bot-start", "poll-start"]);
      await bridge.stop();
      await bridge.stop();
      expect(order).toEqual(["bot-start", "poll-start", "poll-stop", "bot-stop", "http-stop", "db-stop"]);
      expect(running.signal?.aborted).toBe(true);
      expect(() => database?.prepare("SELECT 1").get()).toThrow();

      const printed = [...logs, ...stderr, ...stdout].join("\n");
      expect(printed).not.toContain(TOKEN);
      expect(printed).not.toContain(COOKIES);
      expect(printed).not.toContain("minted-token");
      expect(logs.some((line) => line.includes("listening on 3210"))).toBe(true);
      expect(network).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
      outSpy.mockRestore();
      network.mockRestore();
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
