import { describe, expect, it } from "vitest";
import { POLL_STALE_MS, POLL_WATCHDOG_MS, createPollHealth } from "./poll-health.js";

describe("poll health", () => {
  it("is fresh at start, stale after two minutes, and expired after three", () => {
    let now = 1_000_000;
    const health = createPollHealth({ now: () => now });

    expect(health.isStale()).toBe(false);
    expect(health.isWatchdogExpired()).toBe(false);

    now += POLL_STALE_MS - 1;
    expect(health.isStale()).toBe(false);

    now += 1;
    expect(health.isStale()).toBe(true);
    expect(health.isWatchdogExpired()).toBe(false);

    now = 1_000_000 + POLL_WATCHDOG_MS;
    expect(health.isWatchdogExpired()).toBe(true);

    health.markCycle();
    expect(health.isStale()).toBe(false);
    expect(health.isWatchdogExpired()).toBe(false);
    expect(health.lastCycleAt()).toBe(now);
  });
});
