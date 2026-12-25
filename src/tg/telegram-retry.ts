import { GrammyError, HttpError } from "grammy";

/**
 * Retry a Telegram Bot API call when the failure is a network drop, HTTP 5xx,
 * or 429. `retry_after` from Telegram is honoured. Other API errors are not
 * retried. This module does not read the environment.
 */

export const TELEGRAM_SEND_ATTEMPTS = 4;
export const TELEGRAM_RETRY_START_MS = 1_000;
export const TELEGRAM_RETRY_MAX_MS = 30_000;

export interface TelegramRetryOptions {
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
  attempts?: number;
}

export function isRetryableTelegramError(error: unknown): boolean {
  if (error instanceof HttpError) return true;
  if (isNamed(error, "HttpError")) return true;
  const code = telegramErrorCode(error);
  if (code === 429) return true;
  return code !== undefined && code >= 500;
}

/** Milliseconds Telegram asked to wait, or null when the error has no retry_after. */
export function telegramRetryAfterMs(error: unknown): number | null {
  const seconds = retryAfterSeconds(error);
  if (seconds === null) return null;
  return seconds * 1_000;
}

export async function withTelegramRetry<T>(
  send: () => Promise<T>,
  options: TelegramRetryOptions = {},
): Promise<T> {
  const attempts = options.attempts ?? TELEGRAM_SEND_ATTEMPTS;
  const sleep = options.sleep ?? defaultSleep;
  let backoff = TELEGRAM_RETRY_START_MS;
  let lastError: unknown;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await send();
    } catch (error) {
      lastError = error;
      if (!isRetryableTelegramError(error) || attempt === attempts) throw error;
      const retryAfter = telegramRetryAfterMs(error);
      const wait = retryAfter ?? backoff;
      options.log?.(`telegram send retry in ${wait}ms`);
      await sleep(wait);
      backoff = Math.min(backoff * 2, TELEGRAM_RETRY_MAX_MS);
    }
  }

  throw lastError;
}

function telegramErrorCode(error: unknown): number | undefined {
  if (error instanceof GrammyError) return error.error_code;
  if (!isRecord(error)) return undefined;
  if (typeof error.error_code === "number" && Number.isSafeInteger(error.error_code)) {
    return error.error_code;
  }
  return undefined;
}

function retryAfterSeconds(error: unknown): number | null {
  const parameters = error instanceof GrammyError ? error.parameters : recordParameters(error);
  if (!parameters) return null;
  const value = parameters.retry_after;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.ceil(value);
}

function recordParameters(error: unknown): { retry_after?: unknown } | null {
  if (!isRecord(error) || !isRecord(error.parameters)) return null;
  return error.parameters;
}

function isNamed(error: unknown, name: string): boolean {
  return error instanceof Error && error.name === name;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    globalThis.setTimeout(resolve, ms);
  });
}
