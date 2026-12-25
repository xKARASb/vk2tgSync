/**
 * Process entry.
 *
 * Startup: config, database, VK auth with the alert incident handler,
 * Fastify (health, API, media tickets, polls, static), grammY (owner gate,
 * commands, summary, replies, push buttons, menu button), media cleanup,
 * then the long poll loop through ingest.
 * The bot object exists before auth so a dead session can message the owner.
 * Polling starts only after HTTP is listening. `/healthz` is degraded when
 * the poll loop has not completed a cycle for two minutes. After three
 * minutes the process exits 1 so Docker can restart it. Catch-up uses
 * `lp_pts`, and undelivered inbound rows are retried.
 *
 * SIGINT and SIGTERM stop the poll, the bot, HTTP, and media cleanup, and
 * only then close the database. This module and config are the only ones
 * that read the environment. Feature modules receive retention, the data
 * directory, and fetch from here.
 */

import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import type Database from "better-sqlite3";
import type { FastifyInstance } from "fastify";
import type { Bot } from "grammy";

import { createIngest } from "./bridge/ingest.js";
import { createOutboundSend } from "./bridge/send.js";
import { readConfig, type Config, type Env } from "./config.js";
import { bridgeDbPath, openDatabase } from "./db/open.js";
import { registerPollRoutes } from "./http/polls.js";
import { createApiRegistration } from "./http/routes.js";
import { createServer, listen, type CreateServerOptions } from "./http/server.js";
import { createGigachat } from "./llm/gigachat.js";
import type { LlmProvider } from "./llm/provider.js";
import { summarize, type SummaryWindowRequest } from "./llm/summarize.js";
import { start as startMediaFiles, stop as stopMediaFiles } from "./media/cleanup.js";
import { readMediaFile } from "./media/store.js";
import { createAlerts, type AlertIncident } from "./tg/alerts.js";
import { createBot, type CreateBotOptions } from "./tg/bot.js";
import { registerCommands } from "./tg/commands.js";
import { createPush, registerPushCallbacks } from "./tg/push.js";
import { registerReplies } from "./tg/reply.js";
import { registerSummary } from "./tg/summary.js";
import { createAuth } from "./vk/auth.js";
import { createVkHttp } from "./vk/http.js";
import {
  BACKOFF_MAX_MS,
  BACKOFF_START_MS,
  nextBackoff,
  runVkLongPoll,
  type RunVkLongPollOptions,
} from "./vk/longpoll.js";
import { createVkMethods } from "./vk/methods.js";
import { POLL_WATCHDOG_INTERVAL_MS, createPollHealth } from "./vk/poll-health.js";

/** Label on the owner's chat menu button. It opens the Mini App. */
export const MENU_BUTTON_TEXT = "Приложение";

export interface Bridge {
  /** Stop the poll, the bot, HTTP, and media cleanup, then close the database. Idempotent. */
  stop(): Promise<void>;
}

/**
 * Seams for the start/stop test. Production uses the real modules.
 * `startBot` must not be the real `bot.start` when the test also replaces
 * `stopBot`, and the other way around: grammY's start talks to Bot API.
 */
export interface BridgeOverrides {
  fetch?: typeof fetch;
  openDatabase?: (filename: string) => Database.Database;
  createBot?: (options: CreateBotOptions) => Bot;
  listen?: (app: FastifyInstance, port: number) => Promise<string>;
  runLongPoll?: (options: RunVkLongPollOptions) => Promise<void>;
  startBot?: (bot: Bot) => Promise<void>;
  stopBot?: (bot: Bot) => Promise<void>;
  /** Passed to the HTTP server. Omit it to serve `webapp/dist` when that directory exists. */
  staticRoot?: string;
  log?: (message: string) => void;
  /**
   * Summary provider. Used only when `config.gigachat.enabled` is true.
   * Tests pass a fake so boot does not call `createGigachat`.
   * Omit it and boot builds the client. An empty token ignores this.
   */
  llmProvider?: LlmProvider;
  /** Clock for poll health. Tests pass a stub. */
  nowMs?: () => number;
  pollStaleMs?: number;
  pollWatchdogMs?: number;
  watchdogIntervalMs?: number;
  /**
   * Last-resort restart. Production exits 1 so Docker `restart: unless-stopped`
   * starts the container again. Tests pass a stub.
   */
  exitProcess?: (code: number) => void;
}

export async function startBridge(config: Config, overrides: BridgeOverrides = {}): Promise<Bridge> {
  const secrets = [config.tgBotToken, config.vkCookies];
  if (config.gigachat.token.length > 0) secrets.push(config.gigachat.token);
  const log = (message: string): void => {
    (overrides.log ?? defaultLog)(redact(message, secrets));
  };
  const describe = (error: unknown): string => describeError(error, secrets);

  const controller = new AbortController();
  const db = (overrides.openDatabase ?? openDatabase)(bridgeDbPath(config.dataDir));
  let app: FastifyInstance | undefined;
  let closed = false;
  let handedOff = false;
  let stopping: Promise<void> | undefined;
  let pollTask: Promise<void> | undefined;
  let pollingTask: Promise<void> | undefined;
  let watchdog: ReturnType<typeof setInterval> | undefined;
  const health = createPollHealth({
    now: overrides.nowMs ?? Date.now,
    ...(overrides.pollStaleMs === undefined ? {} : { staleMs: overrides.pollStaleMs }),
    ...(overrides.pollWatchdogMs === undefined ? {} : { watchdogMs: overrides.pollWatchdogMs }),
  });

  const closeDatabase = (): void => {
    if (closed) return;
    closed = true;
    db.close();
  };

  const shutdown = async (bot: Bot): Promise<void> => {
    log("vk2tg stopping");
    if (watchdog !== undefined) {
      clearInterval(watchdog);
      watchdog = undefined;
    }
    stopMediaFiles();
    controller.abort();
    await pollTask?.catch((error: unknown) => {
      log(`vk2tg long poll stop failed: ${describe(error)}`);
    });
    try {
      await (overrides.stopBot ?? ((running: Bot) => running.stop()))(bot);
    } catch (error) {
      log(`vk2tg bot stop failed: ${describe(error)}`);
    }
    await pollingTask?.catch(() => undefined);
    try {
      await app?.close();
    } catch (error) {
      log(`vk2tg http stop failed: ${describe(error)}`);
    }
    try {
      closeDatabase();
    } catch (error) {
      log(`vk2tg database close failed: ${describe(error)}`);
      throw error;
    }
    log("vk2tg stopped");
  };

  try {
    const bot = (overrides.createBot ?? createBot)({
      token: config.tgBotToken,
      ownerId: config.tgOwnerId,
    });
    bot.catch((ctx) => {
      log(`vk2tg bot update failed: ${describe(ctx.error)}`);
    });

    const alerts = createAlerts({ ownerId: config.tgOwnerId, api: bot.api });
    const onIncident = (incident: AlertIncident): Promise<boolean> => alerts.notify(incident);
    const fetchImpl = overrides.fetch ?? globalThis.fetch.bind(globalThis);
    const sleep = (ms: number): Promise<void> => abortableSleep(ms, controller.signal);

    const auth = createAuth({
      cookies: config.vkCookies,
      userAgent: config.vkUserAgent,
      fetch: fetchImpl,
      sleep,
      onIncident,
    });
    const http = createVkHttp({
      version: config.vkApiVersion,
      userAgent: config.vkUserAgent,
      fetch: fetchImpl,
      sleep,
      log,
    });
    const methods = createVkMethods({ auth, http, onIncident });
    const outbound = createOutboundSend({ db, vk: methods });
    // No fetch and no dispatcher: the client builds an undici Agent that ignores HTTP_PROXY
    // and exchanges the authorization key for an access token. An empty token skips the client.
    const provider = config.gigachat.enabled
      ? (overrides.llmProvider ??
          createGigachat({
            token: config.gigachat.token,
            model: config.gigachat.model,
            baseUrl: config.gigachat.baseUrl,
            authUrl: config.gigachat.authUrl,
            scope: config.gigachat.scope,
            timeoutMs: config.gigachat.timeoutMs,
            signal: controller.signal,
          }))
      : null;
    const summarizeChat =
      provider === null
        ? null
        : (peerId: number, window: SummaryWindowRequest) =>
            summarize(db, provider, config.gigachat.model, unixSecondsNow(), peerId, window);
    // Handlers are registered before the first await. Polling starts after HTTP is up.
    registerCommands(bot, db);
    registerSummary(bot, db, summarizeChat);
    registerReplies(bot, db, outbound);
    registerPushCallbacks(bot, db);
    const getById = (vkMessageId: number): Promise<unknown> => methods.getMessageById(vkMessageId);
    const push = createPush({
      ownerId: config.tgOwnerId,
      publicBaseUrl: config.publicBaseUrl,
      db,
      api: bot.api,
      dataDir: config.dataDir,
      readMedia: readMediaFile,
      sleep,
      log,
    });
    const ingest = createIngest({
      db,
      names: methods,
      push,
      getById,
      download: fetchImpl,
      store: { dataDir: config.dataDir },
      log,
    });

    const stop = (): Promise<void> => {
      stopping ??= shutdown(bot);
      return stopping;
    };

    try {
      const serverOptions: CreateServerOptions = {
        registerApi: async (app) => {
          await createApiRegistration({
            db,
            botToken: config.tgBotToken,
            ownerId: config.tgOwnerId,
            maxAgeSeconds: config.initDataMaxAge,
            outbound,
            history: methods,
            media: {
              dataDir: config.dataDir,
              retentionDays: config.mediaRetentionDays,
              getById,
              fetch: fetchImpl,
            },
            ...(provider === null
              ? {}
              : {
                  model: config.gigachat.model,
                  summarize: ({ peerId, model, now, window }) =>
                    summarize(db, provider, model, now, peerId, window),
                }),
          })(app);
          await registerPollRoutes(app, {
            db,
            botToken: config.tgBotToken,
            ownerId: config.tgOwnerId,
            maxAgeSeconds: config.initDataMaxAge,
            polls: methods,
          });
        },
      };
      if (overrides.staticRoot !== undefined) serverOptions.staticRoot = overrides.staticRoot;
      serverOptions.healthz = () =>
        health.isStale() ? { ok: false, body: "degraded" } : { ok: true, body: "ok" };
      app = await createServer(serverOptions);
      await (overrides.listen ?? listen)(app, config.port);

      try {
        await setOwnerMenuButton(bot, config.tgOwnerId, config.publicBaseUrl);
      } catch (error) {
        log(`vk2tg menu button failed: ${describe(error)}`);
      }

      const startBot = overrides.startBot ?? ((running: Bot) => running.start());
      pollingTask = startBot(bot).then(
        () => undefined,
        (error: unknown) => {
          if (!controller.signal.aborted) log(`vk2tg bot polling failed: ${describe(error)}`);
        },
      );

      const retryUndelivered = async (): Promise<void> => {
        try {
          await ingest.retryUndelivered();
        } catch (error) {
          log(`vk2tg undelivered retry failed: ${describe(error)}`);
        }
      };
      await retryUndelivered();

      pollTask = runPoll({
        config,
        db,
        auth,
        methods,
        onEvent: async (event) => {
          await ingest.handle(event);
        },
        onNotice: async (notice) => {
          await bot.api.sendMessage(config.tgOwnerId, notice.text);
        },
        onCycle: async () => {
          health.markCycle();
          await retryUndelivered();
        },
        fetchImpl,
        signal: controller.signal,
        sleep,
        runLongPoll: overrides.runLongPoll ?? runVkLongPoll,
        log,
        describe,
      });

      const exitProcess = overrides.exitProcess ?? ((code: number) => {
        process.exit(code);
      });
      watchdog = setInterval(() => {
        if (controller.signal.aborted) return;
        if (!health.isWatchdogExpired()) return;
        log("vk2tg poll stalled, exiting");
        void stop().finally(() => {
          exitProcess(1);
        });
      }, overrides.watchdogIntervalMs ?? POLL_WATCHDOG_INTERVAL_MS);
      watchdog.unref?.();

      startMediaFiles({
        db,
        dataDir: config.dataDir,
        retentionDays: config.mediaRetentionDays,
        maxTotalMb: config.mediaMaxTotalMb,
      });
      log(`vk2tg listening on ${config.port}`);
      handedOff = true;
      return { stop };
    } catch (error) {
      if (watchdog !== undefined) {
        clearInterval(watchdog);
        watchdog = undefined;
      }
      controller.abort();
      stopMediaFiles();
      await pollTask?.catch(() => undefined);
      await app?.close().catch(() => undefined);
      throw error;
    }
  } finally {
    if (!handedOff) {
      stopMediaFiles();
      closeDatabase();
    }
  }
}

interface PollRun {
  config: Config;
  db: Database.Database;
  auth: ReturnType<typeof createAuth>;
  methods: ReturnType<typeof createVkMethods>;
  onEvent: RunVkLongPollOptions["onEvent"];
  onNotice: NonNullable<RunVkLongPollOptions["onNotice"]>;
  onCycle: NonNullable<RunVkLongPollOptions["onCycle"]>;
  fetchImpl: typeof fetch;
  signal: AbortSignal;
  sleep: (ms: number) => Promise<void>;
  runLongPoll: (options: RunVkLongPollOptions) => Promise<void>;
  log: (message: string) => void;
  describe: (error: unknown) => string;
}

async function runPoll(run: PollRun): Promise<void> {
  let selfId: number | undefined;
  if (!run.signal.aborted) {
    try {
      const token = await run.auth.getToken();
      if (token.userId !== null) selfId = token.userId;
    } catch (error) {
      if (run.signal.aborted) return;
      run.log(`vk2tg token pending: ${run.describe(error)}`);
    }
  }
  let backoff = BACKOFF_START_MS;
  while (!run.signal.aborted) {
    try {
      await run.runLongPoll({
        db: run.db,
        methods: run.methods,
        onEvent: run.onEvent,
        onNotice: run.onNotice,
        onCycle: run.onCycle,
        fetch: run.fetchImpl,
        sleep: run.sleep,
        signal: run.signal,
        userAgent: run.config.vkUserAgent,
        ...(selfId === undefined ? {} : { selfId }),
      });
      if (run.signal.aborted) return;
      run.log("vk2tg long poll returned");
    } catch (error) {
      if (run.signal.aborted) return;
      run.log(`vk2tg long poll error: ${run.describe(error)}`);
    }
    try {
      await run.sleep(backoff);
    } catch {
      return;
    }
    backoff = nextBackoff(backoff);
    if (backoff > BACKOFF_MAX_MS) backoff = BACKOFF_MAX_MS;
  }
}

/** Menu of the owner's private chat. The URL is the Mini App origin. */
export async function setOwnerMenuButton(
  bot: Bot,
  ownerId: number,
  publicBaseUrl: string,
): Promise<void> {
  await bot.api.setChatMenuButton({
    chat_id: ownerId,
    menu_button: {
      type: "web_app",
      text: MENU_BUTTON_TEXT,
      web_app: { url: publicBaseUrl },
    },
  });
}

/**
 * On SIGINT or SIGTERM, run `stop` once, then exit 0. A failed stop exits 1.
 * A second signal during shutdown does not start a second stop.
 */
export function installShutdown(stop: () => Promise<void>): void {
  let pending: Promise<void> | undefined;
  const handler = (): void => {
    pending ??= stop().then(
      () => {
        process.exit(0);
      },
      () => {
        process.exit(1);
      },
    );
  };
  process.on("SIGINT", handler);
  process.on("SIGTERM", handler);
}

/** Load config (exit 1 on a bad environment), start the bridge, and wait for a signal. */
export async function main(env: Env = process.env): Promise<void> {
  const config = readConfig(env);
  const bridge = await startBridge(config);
  installShutdown(() => bridge.stop());
}

/** Unix seconds. Summary windows use this clock, not milliseconds. */
function unixSecondsNow(): number {
  return Math.floor(Date.now() / 1000);
}

function defaultLog(message: string): void {
  process.stderr.write(`${message}\n`);
}

function describeError(error: unknown, secrets: readonly string[]): string {
  if (!(error instanceof Error)) return "error";
  const detail = error.message.trim();
  const text = detail.length > 0 ? `${error.name}: ${detail}` : error.name;
  return redact(text, secrets);
}

function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length > 0) out = out.split(secret).join("[redacted]");
  }
  return out
    .replace(/access_token=[^&\s]+/gi, "access_token=[redacted]")
    .replace(/bot\d+:[A-Za-z0-9_-]+/g, "bot[redacted]");
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(abortError(signal));
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function abortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error("aborted");
  error.name = "AbortError";
  return error;
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (entry === undefined || entry.length === 0) return false;
  return import.meta.url === pathToFileURL(path.resolve(entry)).href;
}

if (isDirectRun()) {
  main().catch((error: unknown) => {
    process.stderr.write(`vk2tg failed to start: ${describeError(error, [])}\n`);
    process.exit(1);
  });
}
