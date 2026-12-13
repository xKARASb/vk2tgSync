/**
 * Serial queue for VK API methods.
 * Method starts are at least 340ms apart, under the 3 requests/second cap.
 * Long poll (`a_check`) is a long hold, not a method, and must not be enqueued.
 */

export const MIN_METHOD_INTERVAL_MS = 340;

export interface MethodQueueOptions {
  /** Spacing between method starts. Values below 340ms are raised to 340. */
  intervalMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface MethodQueue {
  readonly intervalMs: number;
  run<T>(task: () => T | Promise<T>): Promise<T>;
}

export function createMethodQueue(options: MethodQueueOptions = {}): MethodQueue {
  const intervalMs = resolveInterval(options.intervalMs);
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;

  let tail: Promise<void> = Promise.resolve();
  let lastStartedAt = Number.NEGATIVE_INFINITY;

  return {
    intervalMs,
    run<T>(task: () => T | Promise<T>): Promise<T> {
      const execution = tail.then(async () => {
        const current = readClock(now);
        const startAt = Math.max(current, lastStartedAt + intervalMs);
        const delay = startAt - current;
        if (delay > 0) await sleep(delay);
        lastStartedAt = startAt;
        return await task();
      });

      tail = execution.then(
        () => undefined,
        () => undefined,
      );

      return execution;
    },
  };
}

function resolveInterval(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return MIN_METHOD_INTERVAL_MS;
  return Math.max(MIN_METHOD_INTERVAL_MS, value);
}

function readClock(now: () => number): number {
  const value = now();
  if (!Number.isFinite(value)) {
    throw new Error("Method queue clock returned a non-finite time");
  }
  return value;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    globalThis.setTimeout(resolve, ms);
  });
}
