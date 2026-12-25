/**
 * Heartbeat for the VK long poll loop. `/healthz` is degraded when no cycle
 * has completed inside `staleMs`. The process watchdog uses the longer
 * `watchdogMs` so Docker can observe the degraded check before the process
 * exits and `restart: unless-stopped` starts it again.
 *
 * `restart: unless-stopped` does not restart an unhealthy container whose
 * process is still running. The watchdog exit is what actually restarts.
 */

export const POLL_STALE_MS = 120_000;
export const POLL_WATCHDOG_MS = 180_000;
export const POLL_WATCHDOG_INTERVAL_MS = 15_000;

export interface PollHealth {
  markCycle(): void;
  lastCycleAt(): number;
  isStale(now?: number): boolean;
  isWatchdogExpired(now?: number): boolean;
}

export interface CreatePollHealthOptions {
  now?: () => number;
  staleMs?: number;
  watchdogMs?: number;
}

export function createPollHealth(options: CreatePollHealthOptions = {}): PollHealth {
  const now = options.now ?? Date.now;
  const staleMs = options.staleMs ?? POLL_STALE_MS;
  const watchdogMs = options.watchdogMs ?? POLL_WATCHDOG_MS;
  let lastCycleAt = now();

  return {
    markCycle() {
      lastCycleAt = now();
    },
    lastCycleAt() {
      return lastCycleAt;
    },
    isStale(at = now()) {
      return at - lastCycleAt >= staleMs;
    },
    isWatchdogExpired(at = now()) {
      return at - lastCycleAt >= watchdogMs;
    },
  };
}
