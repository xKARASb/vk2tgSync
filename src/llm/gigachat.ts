/**
 * GigaChat chat-completions client.
 *
 * `token` is a GigaChat authorization key. It is exchanged at `authUrl`
 * (`Authorization: Basic`, `RqUID`, form body `scope`) for an access token.
 * The access token is cached in memory and refreshed 60 seconds before
 * `expires_at`. Concurrent refreshes share one exchange. An HTTP 401 from
 * the API refreshes once and retries the completion. HTTP 403 stays auth
 * and is not refreshed: the API also returns 403 when `User-Agent` is missing.
 *
 * The exchange and the completion use the same undici Agent with no proxy,
 * so neither follows HTTP_PROXY. TLS uses the process trust store. The image
 * points NODE_EXTRA_CA_CERTS at the vendored Russian CA. This module does not
 * read the environment and does not log the key, the access token, or bodies.
 */

import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";

import {
  LlmProviderError,
  type LlmCompletion,
  type LlmErrorKind,
  type LlmProvider,
} from "./provider.js";

/** Summary default when `complete()` omits `temperature`. Not an environment variable. */
export const GIGACHAT_DEFAULT_TEMPERATURE = 0.2;

/** Summary default when `complete()` omits `maxTokens`. Not an environment variable. */
export const GIGACHAT_DEFAULT_MAX_TOKENS = 900;

/** One pause before the single retry of HTTP 429. */
export const GIGACHAT_RATE_RETRY_MS = 2_000;

/** Refresh the access token this many milliseconds before `expires_at`. */
export const GIGACHAT_ACCESS_SKEW_MS = 60_000;

/** Fixed client id. The API answers 403 when this header is missing. Must not include the key. */
export const GIGACHAT_USER_AGENT = "vk2tgSync";

const COMPLETIONS_PATH = "/chat/completions";
const GLOBAL_DISPATCHER = Symbol.for("undici.globalDispatcher.1");
const NO_PROXY_AGENT = "no proxy agent";

const nodeRequire = createRequire(import.meta.url);

export type GigachatFetchInit = {
  method: "POST";
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
  /** undici dispatcher for this call. A plain Agent does not use HTTP_PROXY. */
  dispatcher: object;
  redirect: "manual";
};

export type GigachatFetch = (url: string, init: GigachatFetchInit) => Promise<Response>;

export type CreateGigachatOptions = {
  /** GigaChat authorization key. Sent only as `Authorization: Basic` to `authUrl`. */
  token: string;
  model: string;
  /** API prefix with no trailing slash, for example `https://gigachat.devices.sberbank.ru/api/v1`. */
  baseUrl: string;
  /** Token exchange URL, for example `https://ngw.devices.sberbank.ru:9443/api/v2/oauth`. */
  authUrl: string;
  /** OAuth scope, for example `GIGACHAT_API_PERS`. */
  scope: string;
  /** Aborts one HTTP call after this many milliseconds. */
  timeoutMs: number;
  fetch?: GigachatFetch;
  /**
   * Dispatcher passed to every fetch, including the token exchange. When omitted,
   * a new undici Agent with no proxy is created.
   */
  dispatcher?: object;
  /** Aborts an in-flight call when the process stops. */
  signal?: AbortSignal;
  /** Clock for the access-token cache. Defaults to `Date.now`. */
  now?: () => number;
};

type Attempt =
  | { ok: true; completion: LlmCompletion }
  | { ok: false; error: LlmProviderError; retry: boolean; pause: boolean; refresh: boolean };

type AgentConstructor = new () => object;

type Queue = <T>(task: () => Promise<T>) => Promise<T>;

type IssuedToken = {
  accessToken: string;
  expiresAt: number;
};

type Flight = {
  id: number;
  force: boolean;
  promise: Promise<IssuedToken>;
};

type AccessTokens = {
  get: (force: boolean) => Promise<string>;
};

export function createGigachat(options: CreateGigachatOptions): LlmProvider {
  const authKey = requireToken(options.token);
  const model = requireText(options.model, "model");
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const authUrl = normalizeBaseUrl(options.authUrl);
  const scope = requireText(options.scope, "scope");
  const timeoutMs = requireTimeout(options.timeoutMs);
  const fetchImpl = options.fetch ?? defaultFetch;
  const dispatcher = options.dispatcher ?? createDirectAgent();
  const stop = options.signal;
  const now = options.now ?? Date.now;
  const url = `${baseUrl}${COMPLETIONS_PATH}`;
  const run = createSerialQueue();
  const tokens = createAccessTokens(
    () => exchange(fetchImpl, authUrl, scope, authKey, dispatcher, timeoutMs, stop),
    now,
  );
  const load = (force: boolean): Promise<string> => loadAccess(tokens, force);

  return {
    complete(messages, callOptions) {
      const body = JSON.stringify({
        model,
        messages: messages.map((message) => ({
          role: message.role,
          content: message.content,
        })),
        stream: false,
        temperature: finiteOr(callOptions?.temperature, GIGACHAT_DEFAULT_TEMPERATURE),
        max_tokens: finiteOr(callOptions?.maxTokens, GIGACHAT_DEFAULT_MAX_TOKENS),
      });
      const pending = (async () => {
        if (stop?.aborted) {
          throw new LlmProviderError("unavailable", "GigaChat request was aborted");
        }
        // Outside the completion queue so overlapping callers share one exchange.
        await load(false);
        return run(async () => {
          if (stop?.aborted) {
            throw new LlmProviderError("unavailable", "GigaChat request was aborted");
          }
          const access = await load(false);
          return perform(fetchImpl, url, body, access, load, dispatcher, timeoutMs, stop);
        });
      })();
      // The caller may attach its catch later (after a timer). Mark the rejection handled now.
      pending.catch(() => undefined);
      return pending;
    },
  };
}

async function loadAccess(tokens: AccessTokens, force: boolean): Promise<string> {
  try {
    return await tokens.get(force);
  } catch (error) {
    if (error instanceof LlmProviderError) throw error;
    try {
      return await tokens.get(force);
    } catch (second) {
      if (second instanceof LlmProviderError) throw second;
      throw new LlmProviderError("unavailable", "GigaChat request failed");
    }
  }
}

function createAccessTokens(exchangeToken: () => Promise<IssuedToken>, now: () => number): AccessTokens {
  let cached: IssuedToken | undefined;
  let flight: Flight | undefined;
  let ticket = 0;

  const begin = (force: boolean): Flight => {
    const id = ++ticket;
    const promise = exchangeToken()
      .then((issued) => {
        if (id === ticket) cached = issued;
        return issued;
      })
      .finally(() => {
        if (flight?.id === id) flight = undefined;
      });
    const next: Flight = { id, force, promise };
    flight = next;
    return next;
  };

  return {
    get(force) {
      const current = now();
      if (
        !force &&
        cached !== undefined &&
        current < cached.expiresAt - GIGACHAT_ACCESS_SKEW_MS
      ) {
        return Promise.resolve(cached.accessToken);
      }
      if (force) cached = undefined;
      const pending = flight !== undefined && !(force && !flight.force) ? flight : begin(force);
      return pending.promise.then((issued) => issued.accessToken);
    },
  };
}

async function exchange(
  fetchImpl: GigachatFetch,
  authUrl: string,
  scope: string,
  authKey: string,
  dispatcher: object,
  timeoutMs: number,
  stop: AbortSignal | undefined,
): Promise<IssuedToken> {
  const deadline = startDeadline(timeoutMs, stop);
  try {
    const response = await fetchImpl(authUrl, {
      method: "POST",
      headers: {
        Authorization: `Basic ${authKey}`,
        RqUID: randomUUID(),
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
        "User-Agent": GIGACHAT_USER_AGENT,
      },
      body: new URLSearchParams({ scope }).toString(),
      signal: deadline.signal,
      dispatcher,
      redirect: "manual",
    });
    if (response.status === 401) {
      await discard(response);
      throw new LlmProviderError("auth", "GigaChat returned HTTP 401");
    }
    if (response.status !== 200) {
      await discard(response);
      throw new LlmProviderError("unavailable", `GigaChat returned HTTP ${response.status}`);
    }
    const parsed = await readJson(response);
    const issued = parsed.ok ? readIssued(parsed.value) : undefined;
    if (!issued) {
      throw new LlmProviderError("unavailable", "GigaChat returned a response that could not be read");
    }
    return issued;
  } catch (error) {
    if (error instanceof LlmProviderError) throw error;
    if (deadline.signal.aborted || isAbortError(error)) {
      const timedOut = isTimeout(deadline.signal.reason);
      throw new LlmProviderError(
        "unavailable",
        timedOut ? "GigaChat request timed out" : "GigaChat request was aborted",
      );
    }
    throw error;
  } finally {
    deadline.cancel();
  }
}

function readIssued(body: unknown): IssuedToken | undefined {
  if (!isRecord(body)) return undefined;
  const accessToken = body.access_token;
  const expiresAt = body.expires_at;
  if (typeof accessToken !== "string" || accessToken.length === 0) return undefined;
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return undefined;
  return { accessToken, expiresAt };
}

async function perform(
  fetchImpl: GigachatFetch,
  url: string,
  body: string,
  access: string,
  reload: (force: boolean) => Promise<string>,
  dispatcher: object,
  timeoutMs: number,
  stop: AbortSignal | undefined,
): Promise<LlmCompletion> {
  let token = access;
  let result = await attempt(fetchImpl, url, body, token, dispatcher, timeoutMs, stop);
  if (result.ok) return result.completion;
  if (result.refresh && !stop?.aborted) {
    token = await reload(true);
    result = await attempt(fetchImpl, url, body, token, dispatcher, timeoutMs, stop);
    if (result.ok) return result.completion;
  }
  if (!result.retry || stop?.aborted) throw result.error;
  if (result.pause) await pause(GIGACHAT_RATE_RETRY_MS, stop);
  if (stop?.aborted) {
    throw new LlmProviderError("unavailable", "GigaChat request was aborted");
  }
  const second = await attempt(fetchImpl, url, body, token, dispatcher, timeoutMs, stop);
  if (second.ok) return second.completion;
  throw second.error;
}

async function attempt(
  fetchImpl: GigachatFetch,
  url: string,
  body: string,
  token: string,
  dispatcher: object,
  timeoutMs: number,
  stop: AbortSignal | undefined,
): Promise<Attempt> {
  const deadline = startDeadline(timeoutMs, stop);
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": GIGACHAT_USER_AGENT,
        "X-Request-ID": randomUUID(),
      },
      body,
      signal: deadline.signal,
      dispatcher,
      // A redirect must not carry the bearer token to another host.
      redirect: "manual",
    });
    return await readResponse(response);
  } catch (error) {
    if (deadline.signal.aborted || isAbortError(error)) {
      const timedOut = isTimeout(deadline.signal.reason);
      return fail(
        "unavailable",
        timedOut ? "GigaChat request timed out" : "GigaChat request was aborted",
        false,
        false,
      );
    }
    return fail("unavailable", "GigaChat request failed", true, false);
  } finally {
    deadline.cancel();
  }
}

async function readResponse(response: Response): Promise<Attempt> {
  if (response.status !== 200) {
    await discard(response);
    return fromStatus(response.status);
  }
  const parsed = await readJson(response);
  if (!parsed.ok) return fail("unavailable", "GigaChat returned a response that could not be read", false, false);
  return fromCompletion(parsed.value);
}

function fromStatus(status: number): Attempt {
  // 400 bad request and 404 unknown model will not succeed on a retry.
  if (status === 400 || status === 404) {
    return fail("unavailable", `GigaChat returned HTTP ${status}`, false, false);
  }
  // Rejected access token. Refresh once and retry the completion.
  if (status === 401) return fail("auth", `GigaChat returned HTTP ${status}`, false, false, true);
  // Authorization, including a missing User-Agent. A new access token does not fix it.
  if (status === 403) return fail("auth", `GigaChat returned HTTP ${status}`, false, false);
  // Documented when the model's prepaid tokens are spent. Not listed on the chat operation.
  if (status === 402) return fail("quota", `GigaChat returned HTTP ${status}`, false, false);
  // 413 payload exceeds the context window. 422 is parameter validation, including context.
  if (status === 413 || status === 422) {
    return fail("context", `GigaChat returned HTTP ${status}`, false, false);
  }
  if (status === 429) return fail("rate", `GigaChat returned HTTP ${status}`, true, true);
  if (status === 500) return fail("unavailable", `GigaChat returned HTTP ${status}`, true, false);
  return fail("unavailable", `GigaChat returned HTTP ${status}`, false, false);
}

function fromCompletion(body: unknown): Attempt {
  const choice = firstChoice(body);
  if (!choice) return emptyContent();
  const finishReason = typeof choice.finish_reason === "string" ? choice.finish_reason : undefined;
  if (finishReason === "blacklist") {
    return fail("refused", "GigaChat refused the completion", false, false);
  }
  const message = isRecord(choice.message) ? choice.message : undefined;
  const text = typeof message?.content === "string" ? message.content : "";
  if (text.trim().length === 0) return emptyContent();

  const completion: LlmCompletion = { text };
  if (finishReason !== undefined) completion.finishReason = finishReason;
  const usage = isRecord(body) && isRecord(body.usage) ? body.usage : undefined;
  const promptTokens = readCount(usage?.prompt_tokens);
  const completionTokens = readCount(usage?.completion_tokens);
  if (promptTokens !== undefined) completion.promptTokens = promptTokens;
  if (completionTokens !== undefined) completion.completionTokens = completionTokens;
  return { ok: true, completion };
}

function firstChoice(body: unknown): Record<string, unknown> | undefined {
  if (!isRecord(body) || !Array.isArray(body.choices)) return undefined;
  const choice = body.choices[0];
  return isRecord(choice) ? choice : undefined;
}

function emptyContent(): Attempt {
  return fail("unavailable", "GigaChat returned empty content", false, false);
}

function fail(
  kind: LlmErrorKind,
  message: string,
  retry: boolean,
  pauseForRate: boolean,
  refresh = false,
): Attempt {
  return { ok: false, error: new LlmProviderError(kind, message), retry, pause: pauseForRate, refresh };
}

/**
 * One HTTP completion at a time. The next queued `complete()` waits until the
 * previous one, including its 401 refresh and its 429 pause, has settled.
 * Token exchange can overlap across callers and is deduped separately.
 */
function createSerialQueue(): Queue {
  let tail: Promise<void> = Promise.resolve();
  return (task) => {
    const execution = tail.then(task, task);
    tail = execution.then(
      () => undefined,
      () => undefined,
    );
    return execution;
  };
}

function pause(ms: number, stop: AbortSignal | undefined): Promise<void> {
  if (stop?.aborted) {
    return Promise.reject(new LlmProviderError("unavailable", "GigaChat request was aborted"));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      stop?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new LlmProviderError("unavailable", "GigaChat request was aborted"));
    };
    stop?.addEventListener("abort", onAbort, { once: true });
  });
}

function startDeadline(
  timeoutMs: number,
  stop: AbortSignal | undefined,
): { signal: AbortSignal; cancel: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    if (!controller.signal.aborted) {
      controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
    }
  }, timeoutMs);
  const onStop = () => {
    clearTimeout(timer);
    if (!controller.signal.aborted) controller.abort(stop?.reason);
  };
  if (stop?.aborted) onStop();
  else stop?.addEventListener("abort", onStop, { once: true });
  return {
    signal: controller.signal,
    cancel() {
      clearTimeout(timer);
      stop?.removeEventListener("abort", onStop);
    },
  };
}

function defaultFetch(url: string, init: GigachatFetchInit): Promise<Response> {
  return globalThis.fetch(url, init as RequestInit);
}

/**
 * `new Agent()` from undici, with no proxy.
 *
 * Node 22 bundles this class for global fetch. The package name `undici` is
 * not installed here, and `node:undici` is not a builtin, so the constructor
 * is the global dispatcher — or the no-proxy agent held by EnvHttpProxyAgent
 * when NODE_USE_ENV_PROXY is on. A fresh Agent does not read HTTP_PROXY.
 * Its TLS context is the process trust store, which includes the vendored
 * Russian CA when NODE_EXTRA_CA_CERTS points at that file.
 */
function createDirectAgent(): object {
  const Agent = packagedAgent() ?? builtinAgent();
  if (!Agent) throw new Error("GigaChat could not create a direct undici Agent");
  return new Agent();
}

function packagedAgent(): AgentConstructor | undefined {
  try {
    const undici = nodeRequire("undici") as { Agent?: unknown };
    return isAgentConstructor(undici.Agent) ? undici.Agent : undefined;
  } catch (error) {
    if (isMissingModule(error)) return undefined;
    throw error;
  }
}

function builtinAgent(): AgentConstructor | undefined {
  ensureDispatcher();
  const dispatcher = readGlobalDispatcher();
  if (!dispatcher) return undefined;
  if (isAgentConstructor(dispatcher.constructor)) return dispatcher.constructor;
  const nested = noProxyAgent(dispatcher);
  if (nested && isAgentConstructor(nested.constructor)) return nested.constructor;
  return undefined;
}

function ensureDispatcher(): void {
  if (readGlobalDispatcher()) return;
  // A data URL does not open a socket. It installs Node's fetch dispatcher.
  void globalThis.fetch("data:,").catch(() => undefined);
}

function readGlobalDispatcher(): object | undefined {
  const value = (globalThis as unknown as Record<symbol, unknown>)[GLOBAL_DISPATCHER];
  return isRecord(value) ? value : undefined;
}

function noProxyAgent(dispatcher: object): object | undefined {
  for (const key of Object.getOwnPropertySymbols(dispatcher)) {
    if (key.description !== NO_PROXY_AGENT) continue;
    const value: unknown = Reflect.get(dispatcher, key);
    if (isRecord(value)) return value;
  }
  return undefined;
}

function isAgentConstructor(value: unknown): value is AgentConstructor {
  return typeof value === "function" && value.name === "Agent";
}

function isMissingModule(error: unknown): boolean {
  if (!isRecord(error)) return false;
  // createRequire reports MODULE_NOT_FOUND. ESM import reports ERR_MODULE_NOT_FOUND.
  return error.code === "MODULE_NOT_FOUND" || error.code === "ERR_MODULE_NOT_FOUND";
}

async function readJson(response: Response): Promise<{ ok: true; value: unknown } | { ok: false }> {
  let text: string;
  try {
    text = await response.text();
  } catch {
    return { ok: false };
  }
  if (text.trim().length === 0) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

async function discard(response: Response): Promise<void> {
  try {
    await response.text();
  } catch {
    // The HTTP status is enough when the body cannot be read.
  }
}

function readCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function finiteOr(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function requireToken(value: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error("GigaChat token must be a non-empty string");
  }
  return value;
}

function requireText(value: string, name: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`GigaChat ${name} must be a non-empty string`);
  }
  return value.trim();
}

function normalizeBaseUrl(value: string): string {
  if (typeof value !== "string") throw new Error("GigaChat URL must be a non-empty string");
  const base = value.trim().replace(/\/+$/, "");
  if (base.length === 0) throw new Error("GigaChat URL must be a non-empty string");
  return base;
}

function requireTimeout(value: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error("GigaChat timeoutMs must be a positive number");
  }
  return value;
}

function isTimeout(reason: unknown): boolean {
  return isRecord(reason) && reason.name === "TimeoutError";
}

function isAbortError(error: unknown): boolean {
  if (!isRecord(error)) return false;
  return error.name === "AbortError" || error.name === "TimeoutError";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
