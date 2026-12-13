/**
 * VK API method client.
 *
 * POSTs `application/x-www-form-urlencoded` to `{host}/method/{name}` with
 * `v` and `client_id` in the query and `access_token` in the form. Every call
 * goes through the serial queue (at least 340ms between starts, under 3 rps).
 * Long poll `a_check` is not a method and must not be sent here.
 *
 * The access token is an argument. This module does not mint or refresh one,
 * and error 5 is returned to the caller untouched. Error 6 waits and is tried
 * once more. Other errors are not looped. A thrown API error is written to
 * stderr as its code and text, never the token or a captcha redirect.
 */

import {
  VK_RATE_RETRY_MS,
  VkApiError,
  DeadCookiesError,
  classifyVkFailure,
  type ClassifiedApiError,
  type DeadCookieReason,
} from "./errors.js";
import { createMethodQueue, type MethodQueue } from "./rate-limit.js";

export type VkFormValue = string | number | boolean;

export type VkMethodParams = Record<string, VkFormValue | null | undefined>;

export type CreateVkHttpOptions = {
  /** API version sent as `v` in both the query and the form, for example `5.291`. */
  version: string;
  userAgent: string;
  fetch?: typeof fetch;
  /** Shared serial queue. Pass one queue when several clients must pace together. */
  queue?: MethodQueue;
  now?: () => number;
  /** Queue gap, when `queue` is omitted, and the one-second pause before an error-6 retry. */
  sleep?: (ms: number) => Promise<void>;
  /** Receives `VK API <code>: <text>` for a thrown API error. Defaults to stderr. */
  log?: (message: string) => void;
};

export type VkMethodCall = {
  method: string;
  accessToken: string;
  /** API origin, for example `https://api.vk.me` or `https://web.api.vk.ru`. */
  host: string;
  /** App id that issued the token: `8202606` or `6287487`. */
  clientId: number | string;
  params?: VkMethodParams;
};

export type VkHttp = {
  /** Returns the `response` field. Throws `VkApiError`, `DeadCookiesError`, or `VkTransportError`. */
  call<T = unknown>(input: VkMethodCall): Promise<T>;
};

export class VkTransportError extends Error {
  readonly status: number | null;

  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = "VkTransportError";
    this.status = status;
  }
}

type PreparedCall = {
  method: string;
  accessToken: string;
  url: string;
  body: string;
  userAgent: string;
};

type Attempt =
  | { outcome: "response"; value: unknown }
  | { outcome: "api"; error: ClassifiedApiError }
  | { outcome: "dead-cookies"; reason: DeadCookieReason }
  | { outcome: "transport"; status: number | null; message: string };

const METHOD_NAME = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)*$/;
const VERSION_VALUE = /^\d+\.\d+$/;
const PARAM_NAME = /^[A-Za-z][A-Za-z0-9_]*$/;
const RESERVED_PARAMS = new Set(["access_token", "v", "client_id"]);

export function createVkHttp(options: CreateVkHttpOptions): VkHttp {
  const version = requireVersion(options.version);
  const userAgent = requireUserAgent(options.userAgent);
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const sleep = options.sleep ?? defaultSleep;
  const log = options.log ?? defaultLog;
  const queue =
    options.queue ??
    createMethodQueue({
      now: options.now,
      sleep,
    });

  return {
    async call<T>(input: VkMethodCall): Promise<T> {
      const prepared = prepareCall(input, version, userAgent);
      const first = await queue.run(() => perform(fetchImpl, prepared));
      if (isRateRetry(first)) {
        const wait = first.error.retryAfterMs ?? VK_RATE_RETRY_MS;
        if (wait > 0) await sleep(wait);
        const second = await queue.run(() => perform(fetchImpl, prepared));
        return finish(second, prepared.accessToken, log) as T;
      }
      return finish(first, prepared.accessToken, log) as T;
    },
  };
}

function prepareCall(input: VkMethodCall, version: string, userAgent: string): PreparedCall {
  const method = requireMethod(input.method);
  const accessToken = requireToken(input.accessToken);
  const origin = normalizeHost(input.host);
  const clientId = normalizeClientId(input.clientId);
  return {
    method,
    accessToken,
    userAgent,
    url: buildUrl(origin, method, version, clientId),
    body: buildForm(input.params ?? {}, version, accessToken),
  };
}

async function perform(fetchImpl: typeof fetch, prepared: PreparedCall): Promise<Attempt> {
  let response: Response;
  let text: string;
  try {
    response = await fetchImpl(prepared.url, {
      method: "POST",
      redirect: "manual",
      headers: {
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": prepared.userAgent,
      },
      body: prepared.body,
    });
    text = await response.text();
  } catch (error) {
    const message = error instanceof Error ? error.message : "VK method request failed";
    return {
      outcome: "transport",
      status: null,
      message: scrub(message, prepared.accessToken),
    };
  }

  const body = parseBody(text);
  const failure = classifyVkFailure(body);
  if (failure?.failure === "api") {
    return { outcome: "api", error: scrubApiError(failure.api, prepared.accessToken) };
  }
  if (failure?.failure === "dead-cookies") {
    return { outcome: "dead-cookies", reason: failure.session.reason };
  }
  if (isRecord(body) && "response" in body) {
    return { outcome: "response", value: body.response };
  }
  if (response.status >= 200 && response.status < 300) {
    return {
      outcome: "transport",
      status: response.status,
      message: `VK method ${prepared.method} returned no response`,
    };
  }
  return {
    outcome: "transport",
    status: response.status,
    message: `VK method ${prepared.method} HTTP ${response.status}`,
  };
}

function finish(attempt: Attempt, accessToken: string, log: (message: string) => void): unknown {
  switch (attempt.outcome) {
    case "response":
      return attempt.value;
    case "api": {
      const error = new VkApiError(attempt.error);
      log(error.message);
      throw error;
    }
    case "dead-cookies":
      throw new DeadCookiesError(attempt.reason);
    case "transport":
      throw new VkTransportError(scrub(attempt.message, accessToken), attempt.status);
  }
}

function isRateRetry(attempt: Attempt): attempt is Extract<Attempt, { outcome: "api" }> {
  return attempt.outcome === "api" && attempt.error.kind === "rate" && attempt.error.retryOnce;
}

function buildUrl(origin: string, method: string, version: string, clientId: string): string {
  const url = new URL(`/method/${method}`, origin);
  url.searchParams.set("v", version);
  url.searchParams.set("client_id", clientId);
  return url.href;
}

function buildForm(params: VkMethodParams, version: string, accessToken: string): string {
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || RESERVED_PARAMS.has(key)) continue;
    appendParam(body, key, value);
  }
  body.append("v", version);
  body.append("access_token", accessToken);
  return body.toString();
}

function appendParam(body: URLSearchParams, key: string, value: VkFormValue): void {
  if (!PARAM_NAME.test(key)) {
    throw new VkTransportError("VK method parameter name is invalid");
  }
  if (typeof value === "boolean") {
    body.append(key, value ? "1" : "0");
    return;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new VkTransportError("VK method parameter is invalid");
    }
    body.append(key, String(value));
    return;
  }
  body.append(key, value);
}

function parseBody(text: string): unknown {
  const trimmed = text.replace(/^\uFEFF/, "").trim();
  if (!trimmed) return null;
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return text;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return text;
  }
}

function scrubApiError(error: ClassifiedApiError, accessToken: string): ClassifiedApiError {
  return {
    ...error,
    message: scrub(error.message, accessToken),
  };
}

function scrub(text: string, secret: string): string {
  if (secret.length < 8 || !text.includes(secret)) return text;
  return text.split(secret).join("[redacted]");
}

function requireVersion(version: string): string {
  const value = version.trim();
  if (!VERSION_VALUE.test(value)) {
    throw new VkTransportError("VK API version is invalid");
  }
  return value;
}

function requireUserAgent(userAgent: string): string {
  const value = userAgent.trim();
  if (!value) {
    throw new VkTransportError("VK user agent is missing");
  }
  return value;
}

function requireMethod(method: string): string {
  const value = method.trim();
  if (!METHOD_NAME.test(value)) {
    throw new VkTransportError("VK method name is invalid");
  }
  return value;
}

function requireToken(accessToken: string): string {
  const value = accessToken.trim();
  if (!value) {
    throw new VkTransportError("VK access token is missing");
  }
  return value;
}

function normalizeClientId(clientId: number | string): string {
  if (typeof clientId === "number") {
    if (!Number.isSafeInteger(clientId) || clientId <= 0) {
      throw new VkTransportError("VK client id is invalid");
    }
    return String(clientId);
  }
  const value = clientId.trim();
  if (!/^[1-9]\d*$/.test(value)) {
    throw new VkTransportError("VK client id is invalid");
  }
  return value;
}

function normalizeHost(host: string): string {
  const trimmed = host.trim();
  if (!trimmed) {
    throw new VkTransportError("VK API host is missing");
  }
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new VkTransportError("VK API host is invalid");
  }
  if (url.protocol !== "https:") {
    throw new VkTransportError("VK API host is invalid");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new VkTransportError("VK API host is invalid");
  }
  if (!url.hostname || (url.pathname !== "/" && url.pathname !== "")) {
    throw new VkTransportError("VK API host is invalid");
  }
  return url.origin;
}

function defaultLog(message: string): void {
  process.stderr.write(`${message}\n`);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    globalThis.setTimeout(resolve, ms);
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
