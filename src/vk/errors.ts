/**
 * Classification of VK method errors and dead cookie sessions.
 * Pure: no I/O and no logging. Callers decide retries and incidents.
 *
 * Pass a method body (`{ response }` or `{ error }`) or a token-mint body
 * (web.vk.me array/object, login.vk.ru `{ type, data }`, or raw text).
 */

export const VK_ERROR_AUTH = 5;
export const VK_ERROR_RATE = 6;
export const VK_ERROR_FLOOD = 9;
export const VK_ERROR_CAPTCHA = 14;
export const VK_ERROR_ACCESS = 15;
export const VK_ERROR_VALIDATION = 17;
export const VK_ERROR_LIMIT = 29;

/** Code 6: wait one second, then a single retry. */
export const VK_RATE_RETRY_MS = 1000;

export type VkApiErrorKind =
  | "auth"
  | "rate"
  | "flood"
  | "captcha"
  | "access"
  | "validation"
  | "limit"
  | "other";

/** Owner-facing incidents. Code 17 is a dead session, same incident as dead cookies. */
export type VkIncident = "captcha" | "dead-cookies";

export type DeadCookieReason =
  | "wrong-session"
  | "unauthorized"
  | "login-html"
  | "not-okay";

export interface ClassifiedApiError {
  kind: VkApiErrorKind;
  code: number;
  message: string;
  /** Captcha widget URL (code 14). Absent when VK did not send one. */
  redirectUri: string | undefined;
  /** Code 5: refresh the token, then retry once. */
  refreshAndRetry: boolean;
  /** Codes 5 and 6 may be retried once. Other codes must not be looped. */
  retryOnce: boolean;
  /** Code 6 waits this long before its single retry. */
  retryAfterMs: number | null;
  /** Codes 9 and 29: log the code and back off. Do not raise an incident. */
  pauseWithoutIncident: boolean;
  incident: VkIncident | null;
}

export interface ClassifiedDeadCookies {
  reason: DeadCookieReason;
  incident: "dead-cookies";
}

export type VkFailure =
  | { failure: "api"; api: ClassifiedApiError }
  | { failure: "dead-cookies"; session: ClassifiedDeadCookies };

interface ErrorPolicy {
  kind: VkApiErrorKind;
  refreshAndRetry: boolean;
  retryOnce: boolean;
  retryAfterMs: number | null;
  pauseWithoutIncident: boolean;
  incident: VkIncident | null;
}

const POLICIES: Record<number, ErrorPolicy> = {
  [VK_ERROR_AUTH]: {
    kind: "auth",
    refreshAndRetry: true,
    retryOnce: true,
    retryAfterMs: null,
    pauseWithoutIncident: false,
    incident: null,
  },
  [VK_ERROR_RATE]: {
    kind: "rate",
    refreshAndRetry: false,
    retryOnce: true,
    retryAfterMs: VK_RATE_RETRY_MS,
    pauseWithoutIncident: false,
    incident: null,
  },
  [VK_ERROR_FLOOD]: {
    kind: "flood",
    refreshAndRetry: false,
    retryOnce: false,
    retryAfterMs: null,
    pauseWithoutIncident: true,
    incident: null,
  },
  [VK_ERROR_CAPTCHA]: {
    kind: "captcha",
    refreshAndRetry: false,
    retryOnce: false,
    retryAfterMs: null,
    pauseWithoutIncident: false,
    incident: "captcha",
  },
  [VK_ERROR_ACCESS]: {
    kind: "access",
    refreshAndRetry: false,
    retryOnce: false,
    retryAfterMs: null,
    pauseWithoutIncident: false,
    incident: null,
  },
  [VK_ERROR_VALIDATION]: {
    kind: "validation",
    refreshAndRetry: false,
    retryOnce: false,
    retryAfterMs: null,
    pauseWithoutIncident: false,
    incident: "dead-cookies",
  },
  [VK_ERROR_LIMIT]: {
    kind: "limit",
    refreshAndRetry: false,
    retryOnce: false,
    retryAfterMs: null,
    pauseWithoutIncident: true,
    incident: null,
  },
};

const OTHER_POLICY: ErrorPolicy = {
  kind: "other",
  refreshAndRetry: false,
  retryOnce: false,
  retryAfterMs: null,
  pauseWithoutIncident: false,
  incident: null,
};

const HTML_TAG = /<\s*\/?\s*[a-z!]/iu;
const LOGIN_MARKER =
  /login\.vk\.(?:ru|com)|id\.vk\.ru|oauth\.vk\.(?:ru|com)|act=login|\bvkid\b|авторизац|войти|\blogin\b|\blog\s*in\b|\bsign\s*in\b/iu;

export class VkApiError extends Error {
  readonly kind: VkApiErrorKind;
  readonly code: number;
  readonly redirectUri: string | undefined;
  readonly refreshAndRetry: boolean;
  readonly retryOnce: boolean;
  readonly retryAfterMs: number | null;
  readonly pauseWithoutIncident: boolean;
  readonly incident: VkIncident | null;

  constructor(classified: ClassifiedApiError) {
    super(formatApiMessage(classified.code, classified.message));
    this.name = "VkApiError";
    this.kind = classified.kind;
    this.code = classified.code;
    this.redirectUri = classified.redirectUri;
    this.refreshAndRetry = classified.refreshAndRetry;
    this.retryOnce = classified.retryOnce;
    this.retryAfterMs = classified.retryAfterMs;
    this.pauseWithoutIncident = classified.pauseWithoutIncident;
    this.incident = classified.incident;
  }
}

export class DeadCookiesError extends Error {
  readonly reason: DeadCookieReason;
  readonly incident = "dead-cookies" as const;

  constructor(reason: DeadCookieReason) {
    super(`VK cookies are dead: ${deadCookieLabel(reason)}`);
    this.name = "DeadCookiesError";
    this.reason = reason;
  }
}

/**
 * Classify a VK method body. `null` when it is not an API error
 * (`{ response }`, a token array, or `{ error: true }` from a dead session).
 * A bare `{ error_code, error_msg }` object is accepted as the inner error.
 */
export function classifyApiError(body: unknown): ClassifiedApiError | null {
  const error = readApiErrorRecord(parseJsonValue(body));
  if (!error) return null;

  const code = error.error_code;
  if (!isInteger(code)) return null;

  const message = typeof error.error_msg === "string" ? error.error_msg : "";
  const redirectUri = readRedirectUri(error.redirect_uri);
  const policy = POLICIES[code] ?? OTHER_POLICY;

  return {
    kind: policy.kind,
    code,
    message,
    redirectUri,
    refreshAndRetry: policy.refreshAndRetry,
    retryOnce: policy.retryOnce,
    retryAfterMs: policy.retryAfterMs,
    pauseWithoutIncident: policy.pauseWithoutIncident,
    incident: policy.incident,
  };
}

/**
 * Classify a token-mint body. `null` when the session is not dead
 * (`type: "okay"`, a token array, or a method `{ response }`).
 */
export function classifyDeadCookies(body: unknown): ClassifiedDeadCookies | null {
  const value = parseJsonValue(body);
  if (typeof value === "string") {
    return isLoginHtml(value) ? deadCookies("login-html") : null;
  }
  if (!isRecord(value)) return null;

  const type = readType(value);
  if (type === "okay") return null;
  if (hasWrongSession(value)) return deadCookies("wrong-session");
  const info = readInfo(value);
  if (info === "unauthorized") return deadCookies("unauthorized");
  if (type !== null && type !== "okay") return deadCookies("not-okay");
  if (info === "wrong origin") return deadCookies("not-okay");
  return null;
}

/** API error wins when a body could be read either way. `null` means no failure. */
export function classifyVkFailure(body: unknown): VkFailure | null {
  const api = classifyApiError(body);
  if (api) return { failure: "api", api };
  const session = classifyDeadCookies(body);
  if (session) return { failure: "dead-cookies", session };
  return null;
}

function deadCookies(reason: DeadCookieReason): ClassifiedDeadCookies {
  return { reason, incident: "dead-cookies" };
}

function formatApiMessage(code: number, message: string): string {
  const text = message.trim();
  return text.length > 0 ? `VK API ${code}: ${text}` : `VK API error ${code}`;
}

function deadCookieLabel(reason: DeadCookieReason): string {
  switch (reason) {
    case "wrong-session":
      return "wrong session";
    case "unauthorized":
      return "unauthorized";
    case "login-html":
      return "HTML login page";
    case "not-okay":
      return "type is not okay";
  }
}

function readApiErrorRecord(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  if (isRecord(value.error) && isInteger(value.error.error_code)) {
    return value.error;
  }
  if (!isRecord(value.error) && isInteger(value.error_code)) {
    return value;
  }
  return null;
}

function readRedirectUri(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const uri = value.trim();
  return uri.length > 0 ? uri : undefined;
}

function readType(record: Record<string, unknown>): string | null {
  if (typeof record.type !== "string") return null;
  const type = record.type.trim().toLowerCase();
  return type.length > 0 ? type : null;
}

function readInfo(record: Record<string, unknown>): string | null {
  if (typeof record.error_info !== "string") return null;
  const info = record.error_info.trim().toLowerCase();
  return info.length > 0 ? info : null;
}

function hasWrongSession(record: Record<string, unknown>): boolean {
  return (
    isWrongSession(record.error_text) ||
    isWrongSession(record.error_msg) ||
    isWrongSession(record.error_info) ||
    isWrongSession(record.error)
  );
}

function isWrongSession(value: unknown): boolean {
  return typeof value === "string" && value.trim().toLowerCase() === "wrong session";
}

function isLoginHtml(text: string): boolean {
  const sample = stripBom(text).slice(0, 20_000);
  return HTML_TAG.test(sample) && LOGIN_MARKER.test(sample);
}

function parseJsonValue(body: unknown): unknown {
  if (typeof body !== "string") return body;
  const text = stripBom(body);
  if (!text.startsWith("{") && !text.startsWith("[")) return body;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return body;
  }
}

function stripBom(text: string): string {
  return text.replace(/^\uFEFF/, "").trim();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}
