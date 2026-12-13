import { describe, expect, it, vi } from "vitest";

import { MIN_METHOD_INTERVAL_MS, createMethodQueue } from "./rate-limit.js";

describe("createMethodQueue", () => {
  it("keeps at least 340ms between method starts", async () => {
    const clock = createClock();
    const queue = createMethodQueue({ now: clock.now, sleep: clock.sleep });
    const starts: number[] = [];

    for (let i = 0; i < 3; i += 1) {
      await queue.run(() => {
        starts.push(clock.now());
      });
    }

    expect(MIN_METHOD_INTERVAL_MS).toBe(340);
    expect(queue.intervalMs).toBe(340);
    expect(starts).toEqual([0, 340, 680]);
    expect(clock.delays).toEqual([340, 340]);
  });

  it("counts time already spent in the previous method toward the gap", async () => {
    const clock = createClock();
    const queue = createMethodQueue({ now: clock.now, sleep: clock.sleep });
    const starts: number[] = [];

    await queue.run(() => {
      starts.push(clock.now());
      clock.elapse(100);
    });
    await queue.run(() => {
      starts.push(clock.now());
    });

    expect(clock.delays).toEqual([240]);
    expect(starts).toEqual([0, 340]);
  });

  it("does not add another pause when the previous method already ran longer than the interval", async () => {
    const clock = createClock();
    const queue = createMethodQueue({ now: clock.now, sleep: clock.sleep });

    await queue.run(() => {
      clock.elapse(1000);
    });
    await queue.run(() => "second");

    expect(clock.delays).toEqual([]);
  });

  it("never schedules faster than 340ms and honors a slower interval", async () => {
    expect(createMethodQueue({ intervalMs: 10 }).intervalMs).toBe(340);
    expect(createMethodQueue({ intervalMs: 0 }).intervalMs).toBe(340);
    expect(createMethodQueue({ intervalMs: -5 }).intervalMs).toBe(340);
    expect(createMethodQueue({ intervalMs: Number.NaN }).intervalMs).toBe(340);
    expect(createMethodQueue({ intervalMs: 800 }).intervalMs).toBe(800);

    const clock = createClock();
    const queue = createMethodQueue({ intervalMs: 800, now: clock.now, sleep: clock.sleep });
    await queue.run(() => undefined);
    await queue.run(() => undefined);
    expect(clock.delays).toEqual([800]);
  });

  it("runs methods one at a time and in order", async () => {
    const clock = createClock();
    const queue = createMethodQueue({ now: clock.now, sleep: clock.sleep });
    const order: number[] = [];
    let active = 0;
    let maxActive = 0;
    const gates = [deferred<void>(), deferred<void>(), deferred<void>()];

    const runs = [0, 1, 2].map((index) =>
      queue.run(async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        order.push(index);
        const gate = gates[index];
        if (!gate) throw new Error("missing gate");
        await gate.promise;
        active -= 1;
      }),
    );

    await vi.waitUntil(() => order.length === 1);
    expect(order).toEqual([0]);
    expect(maxActive).toBe(1);

    gates[0]?.resolve();
    await vi.waitUntil(() => order.length === 2);
    expect(order).toEqual([0, 1]);
    expect(maxActive).toBe(1);

    gates[1]?.resolve();
    await vi.waitUntil(() => order.length === 3);
    gates[2]?.resolve();
    await Promise.all(runs);

    expect(order).toEqual([0, 1, 2]);
    expect(maxActive).toBe(1);
  });

  it("continues after a method fails and still keeps the gap", async () => {
    const clock = createClock();
    const queue = createMethodQueue({ now: clock.now, sleep: clock.sleep });

    await expect(queue.run(() => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    await expect(queue.run(() => "next")).resolves.toBe("next");

    expect(clock.delays).toEqual([340]);
  });

  it("rejects a non-finite clock without dropping the following method", async () => {
    let finite = false;
    const queue = createMethodQueue({
      now: () => (finite ? 0 : Number.POSITIVE_INFINITY),
      sleep: async () => undefined,
    });

    await expect(queue.run(() => "bad")).rejects.toThrow(/non-finite/);
    finite = true;
    await expect(queue.run(() => "good")).resolves.toBe("good");
  });

  it("uses the global timer for at least 340ms when no sleep is injected", async () => {
    let time = 1_000;
    const now = vi.spyOn(Date, "now").mockImplementation(() => time);
    const delays: number[] = [];
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((handler: () => void, timeout?: number) => {
      const ms = timeout ?? 0;
      delays.push(ms);
      time += ms;
      handler();
      return 0;
    }) as unknown as typeof setTimeout);

    try {
      const queue = createMethodQueue();
      await queue.run(() => "first");
      await queue.run(() => "second");
      expect(delays).toEqual([MIN_METHOD_INTERVAL_MS]);
    } finally {
      spy.mockRestore();
      now.mockRestore();
    }
  });

  it("does not share a lock, so a held method cannot pace other work", async () => {
    let heldStarted = false;
    const gate = deferred<void>();
    const methods = createMethodQueue({
      now: () => 0,
      sleep: () => new Promise(() => undefined),
    });
    const other = createMethodQueue({
      now: () => 0,
      sleep: async () => undefined,
    });

    let methodSettled = false;
    const pending = methods.run(async () => {
      heldStarted = true;
      await gate.promise;
    });
    void pending.then(
      () => {
        methodSettled = true;
      },
      () => {
        methodSettled = true;
      },
    );
    await vi.waitUntil(() => heldStarted);

    await expect(other.run(() => "free")).resolves.toBe("free");
    expect(methodSettled).toBe(false);

    gate.resolve();
    await pending;
  });
});

function createClock(start = 0): {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  elapse: (ms: number) => void;
  delays: number[];
} {
  let time = start;
  const delays: number[] = [];
  return {
    now() {
      return time;
    },
    async sleep(ms: number) {
      delays.push(ms);
      time += ms;
    },
    elapse(ms: number) {
      time += ms;
    },
    delays,
  };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolvePromise: (value: T) => void = () => {
    throw new Error("deferred resolved before init");
  };
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve;
  });
  return {
    promise,
    resolve: (value) => resolvePromise(value),
  };
}
