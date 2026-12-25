import { GrammyError, HttpError } from "grammy";
import { describe, expect, it } from "vitest";
import {
  TELEGRAM_RETRY_MAX_MS,
  TELEGRAM_SEND_ATTEMPTS,
  isRetryableTelegramError,
  telegramRetryAfterMs,
  withTelegramRetry,
} from "./telegram-retry.js";

describe("telegram retry", () => {
  it("retries HttpError and 5xx/429, and honours retry_after", async () => {
    const sleeps: number[] = [];
    let calls = 0;
    const result = await withTelegramRetry(
      async () => {
        calls += 1;
        if (calls === 1) throw new HttpError("Network request for 'sendMessage' failed!", new Error("offline"));
        if (calls === 2) {
          throw new GrammyError(
            "Call to 'sendMessage' failed!",
            {
              ok: false,
              error_code: 429,
              description: "Too Many Requests: retry after 7",
              parameters: { retry_after: 7 },
            },
            "sendMessage",
            {},
          );
        }
        if (calls === 3) {
          throw new GrammyError(
            "Call to 'sendMessage' failed!",
            { ok: false, error_code: 502, description: "Bad Gateway" },
            "sendMessage",
            {},
          );
        }
        return "sent";
      },
      { sleep: async (ms) => { sleeps.push(ms); } },
    );

    expect(result).toBe("sent");
    expect(calls).toBe(4);
    expect(sleeps).toEqual([1_000, 7_000, 4_000]);
  });

  it("does not retry a 400 and stops after the attempt cap", async () => {
    expect(isRetryableTelegramError(new Error("telegram down"))).toBe(false);
    expect(telegramRetryAfterMs(new Error("x"))).toBeNull();

    await expect(
      withTelegramRetry(async () => {
        throw new GrammyError(
          "Call to 'sendMessage' failed!",
          { ok: false, error_code: 400, description: "Bad Request" },
          "sendMessage",
          {},
        );
      }),
    ).rejects.toMatchObject({ error_code: 400 });

    let calls = 0;
    const sleeps: number[] = [];
    await expect(
      withTelegramRetry(
        async () => {
          calls += 1;
          throw new HttpError("Network request for 'sendMessage' failed!", new Error("offline"));
        },
        { sleep: async (ms) => { sleeps.push(ms); } },
      ),
    ).rejects.toBeInstanceOf(HttpError);
    expect(calls).toBe(TELEGRAM_SEND_ATTEMPTS);
    expect(sleeps).toEqual([1_000, 2_000, 4_000]);
    expect(Math.max(...sleeps)).toBeLessThanOrEqual(TELEGRAM_RETRY_MAX_MS);
  });
});
