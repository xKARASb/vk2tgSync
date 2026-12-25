/**
 * User long poll loop.
 *
 * `a_check` is a long hold, not an API method: it does not go through the
 * method queue and it does not refresh the token. `ts` is replaced with the
 * value from the response, including an empty `updates` list, and is never
 * incremented here. `pts` stays a decimal string. A gap is closed with
 * `messages.getLongPollHistory` (at most 20 pages); the hot path does not
 * call history for every message.
 *
 * Incoming and outgoing messages are both delivered. `Inbound.outgoing` is
 * the mark. The consumer dedupes.
 *
 * A consumer error on one event is logged and the rest of the batch still
 * runs. The outer loop never exits on an unexpected error: it waits with
 * capped exponential backoff, fetches a new long poll server, catches up
 * from `lp_pts`, and continues. Aborting `signal` is the only clean stop.
 */

import type Database from "better-sqlite3";
import { getKv, getLpPts, setKv, setLpPts, setLpTs } from "../db/kv.js";
import { DeadCookiesError, VkApiError } from "./errors.js";
import { parseVkEvent, type Inbound, type ParseVkEventOptions } from "./events.js";
import { VkTransportError } from "./http.js";
import {
  VkMethodShapeError,
  type LongPollHistory,
  type LongPollServer,
  type VkMethods,
} from "./methods.js";

/** Documented live mode for version 21: attachments, extra events, pts, random_id, and bit 9. */
export const LP_VERSION = 21;
export const LP_MODE = 682;
export const LP_WAIT_SECONDS = 25;
/** Above `wait`, so a quiet hold is not aborted early. */
export const LP_HTTP_TIMEOUT_MS = 35_000;
/** Remembered after `failed` 4. Not `lp_ts` / `lp_pts`. */
export const LP_VERSION_KEY = "lp_version";
export const HISTORY_PAGE_LIMIT = 20;

export const LONG_POLL_HISTORY_TRUNCATED =
  "Часть истории ВК обрезана: разрыв длиннее 20 страниц.";
export const LONG_POLL_VERSION_REJECTED = "Сервер ВК отверг версию long poll.";

export const BACKOFF_START_MS = 1_000;
export const BACKOFF_MAX_MS = 30_000;
const FAILED_VERSION_PAUSE_MS = 30_000;
const CURSOR_TEXT = /^\d{1,40}$/;

export type LongPollNotice =
  | { type: "history-truncated"; text: string }
  | { type: "version-rejected"; text: string };

export interface RunVkLongPollOptions {
  db: Database.Database;
  methods: Pick<VkMethods, "getLongPollServer" | "getLongPollHistory">;
  /** Both directions. Deleted and service events are included; the consumer drops them. */
  onEvent: (event: Inbound) => Promise<void> | void;
  onNotice?: (notice: LongPollNotice) => Promise<void> | void;
  /** `a_check` only. Method calls use the client inside `methods`. */
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
  /** Aborting ends the loop without throwing. */
  signal?: AbortSignal;
  /** Account id for an outgoing message that has no `from`. */
  selfId?: number;
  userAgent?: string;
  /**
   * `a_check` deadline. Defaults to 35s. Tests pass a shorter value.
   * Not an environment variable.
   */
  deadlineMs?: number;
  /**
   * Called after catch-up and after each successful `a_check`, including an
   * empty `updates` list. A throw is logged and does not stop the loop.
   */
  onCycle?: () => Promise<void> | void;
}

type SessionOutcome = "stop" | "refresh" | "version";

type ACheck =
  | { kind: "failed"; code: number; ts: string | null; maxVersion?: number }
  | { kind: "events"; ts: string; pts: string | null; updates: unknown[] };

class LongPollStopped extends Error {
  constructor() {
    super("VK long poll stopped");
    this.name = "LongPollStopped";
  }
}

class LongPollTransportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LongPollTransportError";
  }
}

interface Loop {
  db: Database.Database;
  methods: Pick<VkMethods, "getLongPollServer" | "getLongPollHistory">;
  onEvent: (event: Inbound) => Promise<void> | void;
  fetchImpl: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  log: (message: string) => void;
  signal: AbortSignal | undefined;
  parseOptions: ParseVkEventOptions | undefined;
  userAgent: string | undefined;
  deadlineMs: number;
  version: number;
  serverBackoff: number;
  onCycle: (() => Promise<void> | void) | undefined;
}

/**
 * Poll until `signal` aborts. On startup with a saved `pts`, history runs
 * before the first `a_check`, using `ts` from a fresh `getLongPollServer`.
 * With no saved `pts`, that server `pts` is stored and the inbox is not dumped.
 */
export async function runVkLongPoll(options: RunVkLongPollOptions): Promise<void> {
  const loop: Loop = {
    db: options.db,
    methods: options.methods,
    onEvent: options.onEvent,
    fetchImpl: options.fetch ?? ((input, init) => globalThis.fetch(input, init)),
    sleep: options.sleep ?? ((ms) => defaultSleep(ms, options.signal)),
    log: options.log ?? defaultLog,
    signal: options.signal,
    parseOptions: options.selfId === undefined ? undefined : { selfId: options.selfId },
    userAgent: options.userAgent?.trim() || undefined,
    deadlineMs: options.deadlineMs ?? LP_HTTP_TIMEOUT_MS,
    version: readStoredVersion(options.db),
    serverBackoff: BACKOFF_START_MS,
    onCycle: options.onCycle,
  };

  let restartBackoff = BACKOFF_START_MS;
  while (!loop.signal?.aborted) {
    try {
      await run(loop, options.onNotice);
      return;
    } catch (error) {
      if (error instanceof LongPollStopped || options.signal?.aborted) return;
      loop.log(`VK long poll error: ${errorText(error)}`);
      try {
        await pause(loop, restartBackoff);
      } catch (pauseError) {
        if (pauseError instanceof LongPollStopped || options.signal?.aborted) return;
        throw pauseError;
      }
      restartBackoff = nextBackoff(restartBackoff);
    }
  }
}

async function run(
  loop: Loop,
  onNotice: RunVkLongPollOptions["onNotice"],
): Promise<void> {
  let catchUpNext = getLpPts(loop.db) !== null;

  while (!loop.signal?.aborted) {
    let server: LongPollServer;
    try {
      server = await loop.methods.getLongPollServer({ lpVersion: loop.version });
    } catch (error) {
      if (isStop(error, loop.signal)) return;
      if (!isRetryableMethod(error)) throw error;
      loop.log(methodFailure(error));
      await pause(loop, loop.serverBackoff);
      loop.serverBackoff = nextBackoff(loop.serverBackoff);
      continue;
    }
    loop.serverBackoff = BACKOFF_START_MS;

    if (getLpPts(loop.db) === null) {
      setLpPts(loop.db, server.pts);
      catchUpNext = false;
    }
    if (catchUpNext) {
      const pts = getLpPts(loop.db);
      if (pts) {
        const truncated = await catchUp(loop, pts);
        if (truncated) {
          await notify(onNotice, {
            type: "history-truncated",
            text: LONG_POLL_HISTORY_TRUNCATED,
          });
        }
      }
      catchUpNext = false;
      await cycle(loop);
    }

    const outcome = await pollSession(loop, server, onNotice);
    if (outcome === "stop") return;
    if (outcome === "refresh") catchUpNext = true;
  }
}

/**
 * One key and one server. Transport failures keep both and keep `ts`.
 * `failed` 2 and 3 leave so the caller can replace the server and the key,
 * then catch up from `pts`.
 */
async function pollSession(
  loop: Loop,
  server: LongPollServer,
  onNotice: RunVkLongPollOptions["onNotice"],
): Promise<SessionOutcome> {
  let ts = server.ts;
  let backoff = BACKOFF_START_MS;

  while (!loop.signal?.aborted) {
    let parsed: ACheck;
    try {
      parsed = await aCheck(loop, server, ts);
    } catch (error) {
      if (error instanceof LongPollStopped) return "stop";
      if (!(error instanceof LongPollTransportError)) throw error;
      loop.log(`VK long poll ${error.message}`);
      await pause(loop, backoff);
      backoff = nextBackoff(backoff);
      continue;
    }
    backoff = BACKOFF_START_MS;

    if (parsed.kind === "failed") {
      loop.log(`VK long poll failed ${parsed.code}`);
      if (parsed.code === 1) {
        if (parsed.ts === null) {
          await pause(loop, backoff);
          backoff = nextBackoff(backoff);
          continue;
        }
        const pts = getLpPts(loop.db);
        if (pts) {
          const truncated = await catchUp(loop, pts);
          if (truncated) {
            await notify(onNotice, {
              type: "history-truncated",
              text: LONG_POLL_HISTORY_TRUNCATED,
            });
          }
        }
        ts = parsed.ts;
        setLpTs(loop.db, ts);
        continue;
      }
      if (parsed.code === 2 || parsed.code === 3) return "refresh";
      if (parsed.code === 4) {
        const next = parsed.maxVersion;
        if (next !== undefined && next !== loop.version) {
          loop.version = next;
          setKv(loop.db, LP_VERSION_KEY, String(next));
          return "version";
        }
        await notify(onNotice, {
          type: "version-rejected",
          text: LONG_POLL_VERSION_REJECTED,
        });
        await pause(loop, FAILED_VERSION_PAUSE_MS);
        return "version";
      }
      await pause(loop, backoff);
      backoff = nextBackoff(backoff);
      continue;
    }

    for (const update of parsed.updates) {
      const event = parseVkEvent(update, loop.parseOptions);
      if (!event) continue;
      await deliver(loop, event);
    }
    setLpTs(loop.db, parsed.ts);
    if (parsed.pts !== null) setLpPts(loop.db, parsed.pts);
    ts = parsed.ts;
    await cycle(loop);
  }

  return "stop";
}

/** Follow `more` from the saved `pts`. Stops after 20 pages and keeps the last `new_pts`. */
async function catchUp(loop: Loop, startPts: string): Promise<boolean> {
  let pts = startPts;
  let pages = 0;

  while (pages < HISTORY_PAGE_LIMIT) {
    const history = await loadHistory(loop, pts);
    pages += 1;
    for (const item of history.messages) {
      const event = parseVkEvent(item, loop.parseOptions);
      if (!event) continue;
      await deliver(loop, withTitle(event, history.conversations));
    }
    setLpPts(loop.db, history.newPts);
    if (!history.more || history.newPts === pts) return false;
    pts = history.newPts;
  }
  return true;
}

async function loadHistory(loop: Loop, pts: string): Promise<LongPollHistory> {
  let backoff = BACKOFF_START_MS;
  while (!loop.signal?.aborted) {
    try {
      return await loop.methods.getLongPollHistory({ pts });
    } catch (error) {
      if (isStop(error, loop.signal)) throw new LongPollStopped();
      if (!isRetryableMethod(error)) throw error;
      loop.log(methodFailure(error));
      await pause(loop, backoff);
      backoff = nextBackoff(backoff);
    }
  }
  throw new LongPollStopped();
}

async function aCheck(loop: Loop, server: LongPollServer, ts: string): Promise<ACheck> {
  const deadline = startDeadline(loop.deadlineMs, loop.signal);
  try {
    const headers: Record<string, string> = {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
    };
    if (loop.userAgent) headers["user-agent"] = loop.userAgent;

    const body = new URLSearchParams({
      act: "a_check",
      key: server.key,
      ts,
      wait: String(LP_WAIT_SECONDS),
      mode: String(LP_MODE),
      version: String(loop.version),
    }).toString();

    let response: Response;
    try {
      response = await loop.fetchImpl(longPollUrl(server.server), {
        method: "POST",
        redirect: "manual",
        headers,
        body,
        signal: deadline.signal,
      });
    } catch (error) {
      if (loop.signal?.aborted) throw new LongPollStopped();
      if (isTimeoutError(error)) throw new LongPollTransportError("timed out");
      throw new LongPollTransportError("network error");
    }

    if (response.status < 200 || response.status >= 300) {
      throw new LongPollTransportError(`HTTP ${response.status}`);
    }
    const parsed = parseACheck(await response.text());
    if (!parsed) throw new LongPollTransportError("invalid body");
    return parsed;
  } finally {
    deadline.cancel();
  }
}

function longPollUrl(server: string): string {
  const trimmed = server.trim();
  const withScheme = /^https:\/\//i.test(trimmed)
    ? trimmed
    : trimmed.startsWith("//")
      ? `https:${trimmed}`
      : `https://${trimmed}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new LongPollTransportError("invalid server");
  }
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new LongPollTransportError("invalid server");
  }
  return url.href;
}

/**
 * Quote `ts` and `pts` before `JSON.parse` so a cursor past
 * `Number.MAX_SAFE_INTEGER` is not rounded. Message text escapes its quotes,
 * so a `"ts"` inside the text does not match.
 */
function parseACheck(text: string): ACheck | null {
  const quoted = text.replace(/"(ts|pts)"\s*:\s*(\d{1,40})/g, '"$1":"$2"');
  let value: unknown;
  try {
    value = JSON.parse(quoted);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;

  const failed = positiveInt(value.failed);
  const ts = cursor(value.ts);
  const pts = cursor(value.pts);
  if (failed !== undefined) {
    const maxVersion = positiveInt(value.max_version);
    return maxVersion === undefined
      ? { kind: "failed", code: failed, ts }
      : { kind: "failed", code: failed, ts, maxVersion };
  }
  if (ts === null) return null;
  if ("updates" in value && !Array.isArray(value.updates)) return null;
  return {
    kind: "events",
    ts,
    pts,
    updates: Array.isArray(value.updates) ? value.updates : [],
  };
}

function withTitle(event: Inbound, conversations: readonly unknown[]): Inbound {
  if (event.titleHint !== undefined) return event;
  const title = titleForPeer(conversations, event.peerId);
  if (title === undefined) return event;
  return { ...event, titleHint: title };
}

/** Title of the conversation with this peer, not `conversations` last element. */
function titleForPeer(conversations: readonly unknown[], peerId: number): string | undefined {
  for (const item of conversations) {
    if (!isRecord(item) || conversationPeerId(item) !== peerId) continue;
    const settings = isRecord(item.chat_settings) ? item.chat_settings : undefined;
    const title = settings?.title;
    if (typeof title === "string" && title.length > 0) return title;
  }
  return undefined;
}

function conversationPeerId(item: Record<string, unknown>): number | undefined {
  if (isRecord(item.peer)) {
    const nested = integer(item.peer.id);
    if (nested !== undefined) return nested;
  }
  return integer(item.peer_id);
}

function readStoredVersion(db: Database.Database): number {
  const stored = getKv(db, LP_VERSION_KEY);
  return positiveInt(stored) ?? LP_VERSION;
}

function cursor(value: unknown): string | null {
  if (typeof value === "string" && CURSOR_TEXT.test(value)) return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return String(value);
  }
  return null;
}

function positiveInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
  if (typeof value === "string" && /^[1-9]\d{0,8}$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : undefined;
  }
  return undefined;
}

function integer(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value === "string" && /^-?\d+$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : undefined;
  }
  return undefined;
}

export function nextBackoff(current: number): number {
  return Math.min(current * 2, BACKOFF_MAX_MS);
}

async function deliver(loop: Loop, event: Inbound): Promise<void> {
  try {
    await loop.onEvent(event);
  } catch (error) {
    if (isStop(error, loop.signal)) throw new LongPollStopped();
    loop.log(`VK long poll event failed: ${errorText(error)}`);
  }
}

async function cycle(loop: Loop): Promise<void> {
  if (!loop.onCycle) return;
  try {
    await loop.onCycle();
  } catch (error) {
    if (isStop(error, loop.signal)) throw new LongPollStopped();
    loop.log(`VK long poll cycle failed: ${errorText(error)}`);
  }
}

function errorText(error: unknown): string {
  if (!(error instanceof Error)) return "error";
  const detail = error.message.trim();
  return detail.length > 0 ? `${error.name}: ${detail}` : error.name;
}

function isRetryableMethod(error: unknown): boolean {
  return (
    error instanceof VkApiError ||
    error instanceof VkTransportError ||
    error instanceof DeadCookiesError ||
    error instanceof VkMethodShapeError
  );
}

function methodFailure(error: unknown): string {
  if (error instanceof VkApiError) return `VK long poll method ${error.code}`;
  if (error instanceof DeadCookiesError) return "VK long poll auth failed";
  if (error instanceof VkMethodShapeError) return "VK long poll method response is invalid";
  return "VK long poll method transport";
}

function isStop(error: unknown, signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true || error instanceof LongPollStopped;
}

function isTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "TimeoutError") return true;
  const cause = (error as { cause?: unknown }).cause;
  return cause instanceof Error && cause.name === "TimeoutError";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function notify(
  onNotice: RunVkLongPollOptions["onNotice"],
  notice: LongPollNotice,
): Promise<void> {
  try {
    await onNotice?.(notice);
  } catch {
    // A failing alert must not spin the loop.
  }
}

async function pause(loop: Loop, ms: number): Promise<void> {
  await loop.sleep(ms);
  if (loop.signal?.aborted) throw new LongPollStopped();
}

function defaultSleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = globalThis.setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      globalThis.clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function startDeadline(
  ms: number,
  signal: AbortSignal | undefined,
): { signal: AbortSignal; cancel: () => void } {
  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => {
    controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
  }, ms);
  const onAbort = () => {
    globalThis.clearTimeout(timer);
    if (!controller.signal.aborted) controller.abort(signal?.reason);
  };
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  return {
    signal: controller.signal,
    cancel: () => {
      globalThis.clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    },
  };
}

function defaultLog(message: string): void {
  process.stderr.write(`${message}\n`);
}
