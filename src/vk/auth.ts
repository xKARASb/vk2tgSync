/**
 * Cookie session to a VK web access token.
 * Tries web.vk.me first, then login.vk.ru once. Caches the token, refreshes
 * it 60 seconds before expiry, and keeps a single mint in flight.
 * Does not read the environment and does not log cookies or tokens.
 */

import { DeadCookiesError, classifyDeadCookies, type DeadCookieReason } from "./errors.js";

/** web.vk.me messenger app. Methods go to api.vk.me with this client id. */
export const VKME_APP_ID = 8202606;

/** vk.ru web app. Methods go to web.api.vk.ru with this client id. */
export const VK_WEB_APP_ID = 6287487;

export const VKME_API_HOST = "https://api.vk.me";
export const VK_WEB_API_HOST = "https://web.api.vk.ru";

/** SferumBot shape: GET, no `v`. A 3xx is a login redirect, not a token. */
export const VKME_MINT_URL = `https://web.vk.me/?act=web_token&app_id=${VKME_APP_ID}`;

/** Fallback for vk.ru cookies. Origin stays in the vk.ru family. */
export const VK_LOGIN_MINT_URL = "https://login.vk.ru/?act=web_token";
export const VK_LOGIN_ORIGIN = "https://vk.ru";
export const VK_LOGIN_REFERER = "https://vk.ru/";
export const VK_LOGIN_BODY = `version=1&app_id=${VK_WEB_APP_ID}`;

/** Re-mint this long before `expires`. */
export const TOKEN_REFRESH_SKEW_MS = 60_000;

/**
 * Pause before the next mint after both paths report a dead session.
 * Doubles from 30 seconds and stops growing at 5 minutes.
 */
export const MINT_BACKOFF_START_MS = 30_000;
export const MINT_BACKOFF_CAP_MS = 5 * 60 * 1000;

/** `expires` at or above this is absolute Unix seconds. Below it, a duration. */
export const ABSOLUTE_EXPIRES_SECONDS = 1_000_000_000;

export type VkTokenSource = "web.vk.me" | "login.vk.ru";

export interface VkAccessToken {
  readonly accessToken: string;
  /** Absolute expiry in Unix milliseconds. */
  readonly expiresAt: number;
  readonly userId: number | null;
  readonly source: VkTokenSource;
  readonly appId: number;
  readonly clientId: number;
  readonly apiHost: string;
}

/** Same incident the alerts module accepts for a dead cookie session. */
export interface AuthIncident {
  type: "dead-cookies";
}

export interface CreateAuthOptions {
  /** Raw Cookie header value. A leading `Cookie:` prefix is stripped. */
  cookies: string;
  userAgent: string;
  fetch?: typeof globalThis.fetch;
  /** Unix milliseconds, same clock as `Date.now`. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /**
   * Called when both mint paths report a dead session. May be `alerts.notify`.
   * Must not call `getToken` — that mint is still in flight.
   */
  onIncident?: (incident: AuthIncident) => unknown;
}

export interface GetTokenOptions {
  /** Mint again even when the cached token is outside the refresh window. */
  force?: boolean;
}

export interface VkAuth {
  getToken(options?: GetTokenOptions): Promise<VkAccessToken>;
}

/** Network or HTTP 5xx from a mint host. The cookie session was not declared dead. */
export class VkMintTransportError extends Error {
  readonly status: number | null;

  constructor(status: number | null) {
    super(status === null ? "VK token mint failed" : `VK token mint failed: HTTP ${status}`);
    this.name = "VkMintTransportError";
    this.status = status;
  }
}

type Attempt =
  | { kind: "token"; token: VkAccessToken }
  | { kind: "dead"; reason: DeadCookieReason }
  | { kind: "transport"; status: number | null };

export function createAuth(options: CreateAuthOptions): VkAuth {
  const cookies = normalizeCookies(options.cookies);
  const userAgent = options.userAgent;
  const fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const onIncident = options.onIncident;

  let cached: VkAccessToken | null = null;
  let source: VkTokenSource | null = null;
  let inflight: Promise<VkAccessToken> | null = null;
  let nextAttemptAt = Number.NEGATIVE_INFINITY;
  let backoffMs = MINT_BACKOFF_START_MS;

  return {
    getToken(request) {
      const force = request?.force === true;
      if (!force && cached && clock() < cached.expiresAt - TOKEN_REFRESH_SKEW_MS) {
        return Promise.resolve(cached);
      }
      if (!inflight) {
        inflight = issue().finally(() => {
          inflight = null;
        });
      }
      return inflight;
    },
  };

  async function issue(): Promise<VkAccessToken> {
    const current = clock();
    if (current < nextAttemptAt) {
      await sleep(nextAttemptAt - current);
    }
    if (source === null) return exchangeInitial();
    return exchangePreferred(source);
  }

  async function exchangeInitial(): Promise<VkAccessToken> {
    const primary = await requestToken("web.vk.me");
    if (primary.kind === "token") return accept(primary.token);

    const fallback = await requestToken("login.vk.ru");
    if (fallback.kind === "token") return accept(fallback.token);

    if (primary.kind === "dead" && fallback.kind === "dead") {
      return failDead(primary.reason);
    }
    const status = primary.kind === "transport" ? primary.status : transportStatus(fallback);
    throw new VkMintTransportError(status);
  }

  async function exchangePreferred(preferred: VkTokenSource): Promise<VkAccessToken> {
    const first = await requestToken(preferred);
    if (first.kind === "token") return accept(first.token);
    if (first.kind === "transport") throw new VkMintTransportError(first.status);

    const second = await requestToken(otherSource(preferred));
    if (second.kind === "token") return accept(second.token);
    if (second.kind === "transport") throw new VkMintTransportError(second.status);
    return failDead(first.reason);
  }

  function accept(token: VkAccessToken): VkAccessToken {
    cached = token;
    source = token.source;
    backoffMs = MINT_BACKOFF_START_MS;
    nextAttemptAt = Number.NEGATIVE_INFINITY;
    return token;
  }

  async function failDead(reason: DeadCookieReason): Promise<never> {
    cached = null;
    nextAttemptAt = clock() + backoffMs;
    backoffMs = Math.min(backoffMs * 2, MINT_BACKOFF_CAP_MS);
    try {
      await onIncident?.({ type: "dead-cookies" });
    } catch {
      // A failing alert must not hide the dead-cookie error.
    }
    throw new DeadCookiesError(reason);
  }

  async function requestToken(which: VkTokenSource): Promise<Attempt> {
    let response: Response;
    try {
      response = await fetchImpl(mintUrl(which), mintInit(which));
    } catch {
      return { kind: "transport", status: null };
    }

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel()?.catch(() => undefined);
      return { kind: "dead", reason: "login-html" };
    }

    let text: string;
    try {
      text = await response.text();
    } catch {
      return { kind: "transport", status: response.status };
    }

    const parsed = parseBody(text);
    const token = which === "web.vk.me" ? tokenFromVkMe(parsed, clock()) : tokenFromLogin(parsed, clock());
    if (response.ok && token) return { kind: "token", token };

    const dead = classifyDeadCookies(parsed);
    if (dead) return { kind: "dead", reason: dead.reason };
    if (response.status >= 500) return { kind: "transport", status: response.status };
    if (!response.ok) return { kind: "dead", reason: "not-okay" };
    if (isOkay(parsed)) return { kind: "transport", status: response.status };
    return { kind: "dead", reason: "not-okay" };
  }

  function mintInit(which: VkTokenSource): RequestInit {
    const headers: Record<string, string> = {
      Cookie: cookieHeader(which, cookies),
      "User-Agent": userAgent,
    };
    if (which === "web.vk.me") {
      return { method: "GET", headers, redirect: "manual" };
    }
    return {
      method: "POST",
      headers: {
        ...headers,
        Origin: VK_LOGIN_ORIGIN,
        Referer: VK_LOGIN_REFERER,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: VK_LOGIN_BODY,
      redirect: "manual",
    };
  }

  function clock(): number {
    const value = now();
    if (!Number.isFinite(value)) {
      throw new Error("Auth clock returned a non-finite time");
    }
    return value;
  }
}

function mintUrl(source: VkTokenSource): string {
  return source === "web.vk.me" ? VKME_MINT_URL : VK_LOGIN_MINT_URL;
}

function otherSource(source: VkTokenSource): VkTokenSource {
  return source === "web.vk.me" ? "login.vk.ru" : "web.vk.me";
}

function transportStatus(attempt: Attempt): number | null {
  return attempt.kind === "transport" ? attempt.status : null;
}

function tokenFromVkMe(body: unknown, nowMs: number): VkAccessToken | null {
  if (!Array.isArray(body)) return null;
  // A live web.vk.me mint is often one element, so the token is at [0], not [1].
  const records = body.filter(isTokenRecord);
  const chosen = records.find((record) => record.profile_type === 0) ?? records[0];
  if (!chosen) return null;
  return buildToken(chosen, "web.vk.me", nowMs);
}

function tokenFromLogin(body: unknown, nowMs: number): VkAccessToken | null {
  if (!isOkay(body) || !isRecord(body.data)) return null;
  return buildToken(body.data, "login.vk.ru", nowMs);
}

function buildToken(
  record: Record<string, unknown>,
  source: VkTokenSource,
  nowMs: number,
): VkAccessToken | null {
  const accessToken = readAccessToken(record.access_token);
  if (!accessToken) return null;
  const app = source === "web.vk.me"
    ? { appId: VKME_APP_ID, clientId: VKME_APP_ID, apiHost: VKME_API_HOST }
    : { appId: VK_WEB_APP_ID, clientId: VK_WEB_APP_ID, apiHost: VK_WEB_API_HOST };
  return Object.freeze({
    accessToken,
    expiresAt: readExpiresAt(record.expires, nowMs),
    userId: readUserId(record),
    source,
    appId: app.appId,
    clientId: app.clientId,
    apiHost: app.apiHost,
  });
}

function readExpiresAt(expires: unknown, nowMs: number): number {
  if (typeof expires !== "number" || !Number.isFinite(expires) || expires < 0) return nowMs;
  if (expires >= ABSOLUTE_EXPIRES_SECONDS) return expires * 1000;
  return nowMs + expires * 1000;
}

function readUserId(record: Record<string, unknown>): number | null {
  return readInteger(record.user_id) ?? readInteger(record.id);
}

function readInteger(value: unknown): number | null {
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value === "string" && /^-?\d+$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

function readAccessToken(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const token = value.trim();
  return token.length > 0 ? token : null;
}

function isTokenRecord(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && readAccessToken(value.access_token) !== null;
}

function isOkay(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value) || typeof value.type !== "string") return false;
  return value.type.trim().toLowerCase() === "okay";
}

function parseBody(text: string): unknown {
  const trimmed = text.replace(/^\uFEFF/, "").trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return text;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return text;
  }
}

function normalizeCookies(raw: string): string {
  return raw.trim().replace(/^cookie\s*:\s*/i, "").trim();
}

/**
 * web.vk.me accepts `remixdsid` alone. When that pair is in the jar, send only
 * it. login.vk.ru still gets the whole header: its session is `remixsid` and `p`.
 */
function cookieHeader(source: VkTokenSource, cookies: string): string {
  if (source !== "web.vk.me") return cookies;
  const remixdsid = readCookieValue(cookies, "remixdsid");
  if (remixdsid === null) return cookies;
  return `remixdsid=${remixdsid}`;
}

function readCookieValue(header: string, name: string): string | null {
  const wanted = name.toLowerCase();
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim().toLowerCase();
    if (key !== wanted) continue;
    const value = trimmed.slice(eq + 1).trim();
    return value.length > 0 ? value : null;
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
