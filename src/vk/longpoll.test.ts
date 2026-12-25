import { describe, expect, it, vi } from "vitest";
import { getKv, getLpPts, getLpTs, setKv, setLpPts, setLpTs } from "../db/kv.js";
import { openDatabase } from "../db/open.js";
import type { Inbound } from "./events.js";
import { VkTransportError } from "./http.js";
import {
  HISTORY_PAGE_LIMIT,
  LONG_POLL_HISTORY_TRUNCATED,
  LONG_POLL_VERSION_REJECTED,
  LP_HTTP_TIMEOUT_MS,
  LP_MODE,
  LP_VERSION,
  LP_VERSION_KEY,
  LP_WAIT_SECONDS,
  BACKOFF_MAX_MS,
  nextBackoff,
  runVkLongPoll,
  type LongPollNotice,
} from "./longpoll.js";
import type { LongPollHistory, LongPollServer } from "./methods.js";

type Bridge = ReturnType<typeof openDatabase>;

const KEY = "super-secret-key";
const HOST = "queue.vk.ru/im1";

type CheckExpect = {
  server: string;
  key: string;
  ts: string;
  version: number;
};

type Step =
  | { op: "server"; result: LongPollServer; lpVersion?: number }
  | { op: "server-throw" }
  | { op: "history"; pts: string; result: LongPollHistory }
  | { op: "history-throw" }
  | { op: "check"; expect: CheckExpect; body: string }
  | { op: "status"; expect: CheckExpect; status: number }
  | { op: "throw"; expect: CheckExpect; reason: "timeout" | "network" };

function server(overrides: Partial<LongPollServer> = {}): LongPollServer {
  return {
    server: HOST,
    key: KEY,
    ts: "100",
    pts: "50",
    ...overrides,
  };
}

function history(overrides: Partial<LongPollHistory> & Pick<LongPollHistory, "newPts">): LongPollHistory {
  return {
    more: false,
    messages: [],
    history: [],
    conversations: [],
    profiles: [],
    groups: [],
    ...overrides,
  };
}

function message(fields: {
  id: number;
  peerId: number;
  text: string;
  out?: number;
  date?: number;
}): Record<string, unknown> {
  return {
    id: fields.id,
    peer_id: fields.peerId,
    date: fields.date ?? 1_700_000_000,
    text: fields.text,
    out: fields.out ?? 0,
  };
}

describe("long poll constants", () => {
  it("uses version 21, mode 682, wait 25, and a deadline above wait", () => {
    expect(LP_VERSION).toBe(21);
    expect(LP_MODE).toBe(682);
    expect(LP_WAIT_SECONDS).toBe(25);
    expect(LP_HTTP_TIMEOUT_MS).toBe(35_000);
    expect(LP_HTTP_TIMEOUT_MS).toBeGreaterThan(LP_WAIT_SECONDS * 1000);
    expect(HISTORY_PAGE_LIMIT).toBe(20);
    expect(LP_VERSION_KEY).toBe("lp_version");
  });
});

describe("first session", () => {
  it("stores the server pts, polls that ts, and does not dump history", async () => {
    const db = openDatabase(":memory:");
    setLpTs(db, "3");
    const seenDuringEvent: Array<string | null> = [];
    const script = play(db, [
      { op: "server", result: server({ ts: "100", pts: "40" }), lpVersion: 21 },
      {
        op: "check",
        expect: { server: HOST, key: KEY, ts: "100", version: 21 },
        body: JSON.stringify({
          ts: "100",
          updates: [
            [4, 1, 0, 50, 1_700_000_000, "in", {}],
            [4, 2, 2, 50, 1_700_000_000, "out", {}],
            [4, 3, 128, 50, 1_700_000_000, "gone", {}],
            [4, 4, 0, 50, 1_700_000_000, "service", { source_act: "chat_title_update" }],
            [4, 5, 2, 60, 1_700_000_000, "me", {}],
            [10004, 9, 2, 0, 70, 1_700_000_000, "high", {}, {}, 5, 11, 0],
            [63, 50, 1],
          ],
        }),
      },
      {
        op: "check",
        expect: { server: HOST, key: KEY, ts: "100", version: 21 },
        body: JSON.stringify({ ts: "105", updates: [] }),
      },
      {
        op: "check",
        expect: { server: HOST, key: KEY, ts: "105", version: 21 },
        body: JSON.stringify({ ts: "105", updates: [] }),
      },
    ]);

    try {
      const result = await script.run({
        selfId: 77,
        userAgent: "VkMe/1",
        onEvent: () => {
          seenDuringEvent.push(getLpTs(db));
        },
      });

      expect(result.historyPts).toEqual([]);
      expect(result.serverVersions).toEqual([21]);
      expect(getLpPts(db)).toBe("40");
      expect(getLpTs(db)).toBe("105");
      expect(seenDuringEvent).toEqual(["3", "3", "3", "3", "3", "3"]);
      expect(result.events.map((event) => event.text)).toEqual([
        "in",
        "out",
        "gone",
        "service",
        "me",
        "high",
      ]);
      expect(result.events.map((event) => event.outgoing)).toEqual([
        false,
        true,
        false,
        false,
        true,
        true,
      ]);
      expect(result.events[2]?.deleted).toBe(true);
      expect(result.events[3]?.service).toBe(true);
      expect(result.events[4]?.senderVkId).toBe(77);
      expect(result.checks[0]?.headers.get("user-agent")).toBe("VkMe/1");
      expect(result.logs.join("\n")).not.toContain(KEY);
    } finally {
      db.close();
    }
  });

  it("keeps a ts and pts that do not fit in a safe integer", async () => {
    const db = openDatabase(":memory:");
    const ts = "9007199254740993";
    const pts = "9007199254740995";
    const script = play(db, [
      { op: "server", result: server({ ts: "10", pts: "17000000000000000001" }) },
      {
        op: "check",
        expect: { server: HOST, key: KEY, ts: "10", version: 21 },
        body: `{"ts":${ts},"pts":${pts},"updates":[]}`,
      },
      {
        op: "check",
        expect: { server: HOST, key: KEY, ts, version: 21 },
        body: `{"ts":${ts},"updates":[]}`,
      },
    ]);

    try {
      await script.run();
      expect(getLpTs(db)).toBe(ts);
      expect(getLpPts(db)).toBe(pts);
      expect(getLpTs(db)).not.toBe(String(Number(ts)));
      expect(getLpPts(db)).not.toBe(String(Number(pts)));
    } finally {
      db.close();
    }
  });
});

describe("history catch-up", () => {
  it("reads every history message, then polls the new server ts", async () => {
    const db = openDatabase(":memory:");
    setLpPts(db, "5");
    const big = "17000000000000000001";
    const next = "17000000000000000002";
    const script = play(db, [
      {
        op: "server",
        result: server({ server: "s2.vk.ru/b", key: "k2", ts: "200", pts: "999" }),
      },
      {
        op: "history",
        pts: "5",
        result: history({
          newPts: big,
          more: true,
          messages: [
            message({ id: 1, peerId: 2_000_000_001, text: "a" }),
            message({ id: 2, peerId: 2_000_000_002, text: "b", out: 1 }),
          ],
          history: [[4, 99, 0, 9, 1, "from-rows", {}]],
          conversations: [
            { peer_id: 2_000_000_002, chat_settings: { title: "Второй" } },
            { peer_id: 2_000_000_001, chat_settings: { title: "Первый" } },
            { peer: { id: 2_000_000_099 }, chat_settings: { title: "Чужой" } },
          ],
        }),
      },
      {
        op: "history",
        pts: big,
        result: history({
          newPts: next,
          more: false,
          messages: [message({ id: 3, peerId: 9, text: "c" })],
        }),
      },
      {
        op: "check",
        expect: { server: "s2.vk.ru/b", key: "k2", ts: "200", version: 21 },
        body: JSON.stringify({ ts: "201", updates: [] }),
      },
    ]);

    try {
      const result = await script.run();
      expect(result.events.map((event) => event.text)).toEqual(["a", "b", "c"]);
      expect(result.events.map((event) => event.outgoing)).toEqual([false, true, false]);
      expect(result.events[0]?.titleHint).toBe("Первый");
      expect(result.events[1]?.titleHint).toBe("Второй");
      expect(result.events[2]?.titleHint).toBeUndefined();
      expect(result.events.some((event) => event.text === "from-rows")).toBe(false);
      expect(getLpPts(db)).toBe(next);
      expect(getLpTs(db)).toBe("201");
    } finally {
      db.close();
    }
  });

  it("stops after 20 pages, keeps the last new_pts, and tells the owner once", async () => {
    const db = openDatabase(":memory:");
    setLpPts(db, "0");
    const steps: Step[] = [
      { op: "server", result: server({ ts: "10", pts: "999" }) },
    ];
    for (let page = 0; page < HISTORY_PAGE_LIMIT; page += 1) {
      steps.push({
        op: "history",
        pts: String(page),
        result: history({
          newPts: String(page + 1),
          more: true,
          messages: [message({ id: page + 1, peerId: 9, text: `p${page}` })],
        }),
      });
    }
    steps.push({
      op: "check",
      expect: { server: HOST, key: KEY, ts: "10", version: 21 },
      body: JSON.stringify({ ts: "11", updates: [] }),
    });
    const script = play(db, steps);

    try {
      const result = await script.run();
      expect(result.historyPts).toHaveLength(20);
      expect(result.historyPts[19]).toBe("19");
      expect(result.events).toHaveLength(20);
      expect(result.notices).toEqual([
        { type: "history-truncated", text: LONG_POLL_HISTORY_TRUNCATED },
      ]);
      expect(getLpPts(db)).toBe("20");
    } finally {
      db.close();
    }
  });

  it("retries a failed history page without asking for a new server", async () => {
    const db = openDatabase(":memory:");
    setLpPts(db, "5");
    const script = play(db, [
      { op: "server", result: server({ ts: "10", pts: "80" }) },
      { op: "history-throw" },
      {
        op: "history",
        pts: "5",
        result: history({
          newPts: "6",
          messages: [message({ id: 1, peerId: 9, text: "later" })],
        }),
      },
      {
        op: "check",
        expect: { server: HOST, key: KEY, ts: "10", version: 21 },
        body: JSON.stringify({ ts: "10", updates: [] }),
      },
    ]);

    try {
      const result = await script.run();
      expect(result.sleeps).toEqual([1_000]);
      expect(result.serverVersions).toEqual([21]);
      expect(result.events.map((event) => event.text)).toEqual(["later"]);
      expect(getLpPts(db)).toBe("6");
    } finally {
      db.close();
    }
  });
});

describe("failed responses", () => {
  it("failed 1 takes the returned ts and catches up from the saved pts", async () => {
    const db = openDatabase(":memory:");
    const tsDuring: Array<string | null> = [];
    const script = play(db, [
      { op: "server", result: server({ server: "s1.vk.ru/a", key: "k1", ts: "1", pts: "5" }) },
      {
        op: "check",
        expect: { server: "s1.vk.ru/a", key: "k1", ts: "1", version: 21 },
        body: JSON.stringify({ failed: 1, ts: 9 }),
      },
      {
        op: "history",
        pts: "5",
        result: history({
          newPts: "8",
          messages: [
            message({ id: 1, peerId: 9, text: "gap-in" }),
            message({ id: 2, peerId: 9, text: "gap-out", out: 1 }),
          ],
        }),
      },
      {
        op: "check",
        expect: { server: "s1.vk.ru/a", key: "k1", ts: "9", version: 21 },
        body: JSON.stringify({
          ts: "10",
          updates: [[4, 3, 0, 9, 1_700_000_000, "live", {}]],
        }),
      },
    ]);

    try {
      const result = await script.run({
        onEvent: () => {
          tsDuring.push(getLpTs(db));
        },
      });
      expect(result.events.map((event) => event.text)).toEqual(["gap-in", "gap-out", "live"]);
      expect(result.events[1]?.outgoing).toBe(true);
      expect(tsDuring).toEqual([null, null, "9"]);
      expect(getLpPts(db)).toBe("8");
      expect(getLpTs(db)).toBe("10");
      expect(result.logs).toContain("VK long poll failed 1");
    } finally {
      db.close();
    }
  });

  it.each([2, 3])("failed %s replaces the server and the key, then reads history", async (code) => {
    const db = openDatabase(":memory:");
    const script = play(db, [
      { op: "server", result: server({ server: "s1.vk.ru/a", key: "k1", ts: "1", pts: "5" }) },
      {
        op: "check",
        expect: { server: "s1.vk.ru/a", key: "k1", ts: "1", version: 21 },
        body: JSON.stringify({ failed: code }),
      },
      {
        op: "server",
        result: server({ server: "s2.vk.ru/b", key: "k2", ts: "30", pts: "50" }),
      },
      {
        op: "history",
        pts: "5",
        result: history({
          newPts: "6",
          messages: [message({ id: 1, peerId: 9, text: "missed" })],
        }),
      },
      {
        op: "check",
        expect: { server: "s2.vk.ru/b", key: "k2", ts: "30", version: 21 },
        body: JSON.stringify({ ts: "31", updates: [] }),
      },
    ]);

    try {
      const result = await script.run();
      expect(result.events.map((event) => event.text)).toEqual(["missed"]);
      expect(result.checks[1]?.url).toBe("https://s2.vk.ru/b");
      expect(result.checks[1]?.url).not.toContain("s1.vk.ru");
      expect(new URLSearchParams(result.checks[1]?.body).get("key")).toBe("k2");
      expect(getLpPts(db)).toBe("6");
      expect(result.logs).toContain(`VK long poll failed ${code}`);
      expect(result.logs.join("\n")).not.toContain("k1");
      expect(result.logs.join("\n")).not.toContain("k2");
    } finally {
      db.close();
    }
  });

  it("failed 4 adopts max_version, and the same 4 waits and notifies", async () => {
    const db = openDatabase(":memory:");
    const script = play(db, [
      { op: "server", lpVersion: 21, result: server({ ts: "5", pts: "1" }) },
      {
        op: "check",
        expect: { server: HOST, key: KEY, ts: "5", version: 21 },
        body: JSON.stringify({ failed: 4, min_version: 10, max_version: 22 }),
      },
      { op: "server", lpVersion: 22, result: server({ ts: "8", pts: "3", key: "k2" }) },
      {
        op: "check",
        expect: { server: HOST, key: "k2", ts: "8", version: 22 },
        body: JSON.stringify({ failed: 4, max_version: 22 }),
      },
      { op: "server", lpVersion: 22, result: server({ ts: "9", pts: "4", key: "k3" }) },
    ]);

    try {
      const result = await script.run();
      expect(getKv(db, LP_VERSION_KEY)).toBe("22");
      expect(result.serverVersions).toEqual([21, 22, 22]);
      expect(result.historyPts).toEqual([]);
      expect(result.notices).toEqual([
        { type: "version-rejected", text: LONG_POLL_VERSION_REJECTED },
      ]);
      expect(result.sleeps).toEqual([30_000]);
      expect(result.checks.map((call) => new URLSearchParams(call.body).get("version"))).toEqual([
        "21",
        "22",
      ]);
    } finally {
      db.close();
    }
  });

  it("starts from a version stored after a previous failed 4", async () => {
    const db = openDatabase(":memory:");
    setKv(db, LP_VERSION_KEY, "22");
    const script = play(db, [
      { op: "server", lpVersion: 22, result: server({ ts: "5", pts: "1" }) },
      {
        op: "check",
        expect: { server: HOST, key: KEY, ts: "5", version: 22 },
        body: JSON.stringify({ ts: "6", updates: [] }),
      },
    ]);

    try {
      const result = await script.run();
      expect(result.serverVersions).toEqual([22]);
    } finally {
      db.close();
    }
  });
});

describe("transport", () => {
  it("keeps ts across HTTP 5xx and backs off from 1s, resetting after a success", async () => {
    const db = openDatabase(":memory:");
    const script = play(db, [
      { op: "server", result: server({ ts: "7", pts: "1" }) },
      { op: "status", status: 500, expect: { server: HOST, key: KEY, ts: "7", version: 21 } },
      { op: "status", status: 502, expect: { server: HOST, key: KEY, ts: "7", version: 21 } },
      {
        op: "check",
        expect: { server: HOST, key: KEY, ts: "7", version: 21 },
        body: JSON.stringify({ ts: "8", updates: [] }),
      },
      { op: "status", status: 500, expect: { server: HOST, key: KEY, ts: "8", version: 21 } },
    ]);

    try {
      const result = await script.run();
      expect(result.serverVersions).toEqual([21]);
      expect(result.sleeps).toEqual([1_000, 2_000, 1_000]);
      expect(result.logs).toEqual([
        "VK long poll HTTP 500",
        "VK long poll HTTP 502",
        "VK long poll HTTP 500",
      ]);
      expect(getLpTs(db)).toBe("8");
    } finally {
      db.close();
    }
  });

  it("retries the same ts after a timeout and does not mint a new server", async () => {
    const db = openDatabase(":memory:");
    const script = play(db, [
      { op: "server", result: server({ ts: "7", pts: "1" }) },
      { op: "throw", reason: "timeout", expect: { server: HOST, key: KEY, ts: "7", version: 21 } },
      {
        op: "check",
        expect: { server: HOST, key: KEY, ts: "7", version: 21 },
        body: JSON.stringify({ ts: "7", updates: [] }),
      },
    ]);

    try {
      const result = await script.run();
      expect(result.serverVersions).toEqual([21]);
      expect(result.sleeps).toEqual([1_000]);
      expect(result.logs).toEqual(["VK long poll timed out"]);
    } finally {
      db.close();
    }
  });

  it("retries getLongPollServer after a method transport error", async () => {
    const db = openDatabase(":memory:");
    const script = play(db, [
      { op: "server-throw" },
      { op: "server", result: server({ ts: "4", pts: "1" }) },
      {
        op: "check",
        expect: { server: HOST, key: KEY, ts: "4", version: 21 },
        body: JSON.stringify({ ts: "4", updates: [] }),
      },
    ]);

    try {
      const result = await script.run();
      expect(result.sleeps).toEqual([1_000]);
      expect(result.logs).toEqual(["VK long poll method transport"]);
    } finally {
      db.close();
    }
  });

  it("aborts a hung a_check at the 35s deadline and retries that ts", async () => {
    vi.useFakeTimers();
    const db = openDatabase(":memory:");
    const controller = new AbortController();
    let calls = 0;
    const sleeps: number[] = [];
    const fetchImpl: typeof fetch = (_input, init) => {
      calls += 1;
      if (calls > 1) {
        controller.abort();
        throw new DOMException("The operation was aborted", "AbortError");
      }
      const signal = init?.signal;
      return new Promise((_resolve, reject) => {
        if (!signal) {
          reject(new Error("missing deadline"));
          return;
        }
        const fail = () => {
          reject(signal.reason ?? new DOMException("timeout", "TimeoutError"));
        };
        if (signal.aborted) fail();
        else signal.addEventListener("abort", fail, { once: true });
      });
    };

    const pending = runVkLongPoll({
      db,
      signal: controller.signal,
      fetch: fetchImpl,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      log: () => undefined,
      methods: {
        async getLongPollServer() {
          return server({ ts: "7", pts: "1" });
        },
        async getLongPollHistory() {
          throw new Error("history was not expected");
        },
      },
      onEvent: () => undefined,
    });

    try {
      await vi.advanceTimersByTimeAsync(LP_HTTP_TIMEOUT_MS - 1);
      expect(calls).toBe(1);
      expect(controller.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(sleeps).toEqual([1_000]);
      expect(calls).toBe(2);
      expect(getLpTs(db)).toBeNull();
    } finally {
      vi.useRealTimers();
      db.close();
    }
  });
});

describe("supervision", () => {
  it("caps backoff at 30s", () => {
    expect(nextBackoff(1_000)).toBe(2_000);
    expect(nextBackoff(16_000)).toBe(BACKOFF_MAX_MS);
    expect(nextBackoff(BACKOFF_MAX_MS)).toBe(BACKOFF_MAX_MS);
  });

  it("restarts after an unexpected error, backs off with a cap, and catches up from pts", async () => {
    const db = openDatabase(":memory:");
    setLpPts(db, "5");
    const controller = new AbortController();
    const sleeps: number[] = [];
    const logs: string[] = [];
    const events: string[] = [];
    let servers = 0;
    let checks = 0;

    try {
      await runVkLongPoll({
        db,
        signal: controller.signal,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        log: (message) => {
          logs.push(message);
        },
        methods: {
          async getLongPollServer() {
            servers += 1;
            if (servers <= 6) throw new Error("socket exploded");
            return server({ ts: "40", pts: "80" });
          },
          async getLongPollHistory(input) {
            expect(input.pts).toBe("5");
            return history({
              newPts: "9",
              messages: [message({ id: 1, peerId: 9, text: "missed" })],
            });
          },
        },
        fetch: async () => {
          checks += 1;
          if (checks === 1) {
            return new Response(JSON.stringify({ ts: "41", updates: [] }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          controller.abort();
          throw new DOMException("The operation was aborted", "AbortError");
        },
        onEvent: (event) => {
          events.push(event.text);
        },
      });

      expect(events).toEqual(["missed"]);
      expect(getLpPts(db)).toBe("9");
      expect(sleeps).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000]);
      expect(sleeps.every((ms) => ms <= BACKOFF_MAX_MS)).toBe(true);
      expect(logs.filter((line) => line.includes("socket exploded")).length).toBe(6);
      expect(servers).toBe(7);
    } finally {
      db.close();
    }
  });
});

describe("delivery", () => {
  it("keeps polling after the consumer throws mid-batch", async () => {
    const db = openDatabase(":memory:");
    const script = play(db, [
      { op: "server", result: server({ ts: "3", pts: "50" }) },
      {
        op: "check",
        expect: { server: HOST, key: KEY, ts: "3", version: 21 },
        body: JSON.stringify({
          ts: "4",
          pts: 999,
          updates: [
            [4, 1, 0, 9, 1, "first", {}],
            [4, 2, 0, 9, 1, "second", {}],
          ],
        }),
      },
      {
        op: "check",
        expect: { server: HOST, key: KEY, ts: "4", version: 21 },
        body: JSON.stringify({ ts: "5", updates: [] }),
      },
    ]);
    let seen = 0;

    try {
      const result = await script.run({
        onEvent: () => {
          seen += 1;
          if (seen === 2) throw new Error("boom");
        },
      });
      expect(seen).toBe(2);
      expect(result.events.map((event) => event.text)).toEqual(["first", "second"]);
      expect(getLpTs(db)).toBe("5");
      expect(getLpPts(db)).toBe("999");
      expect(result.logs.some((line) => line.includes("event failed") && line.includes("boom"))).toBe(
        true,
      );
    } finally {
      db.close();
    }
  });

  it("advances pts and keeps polling when the consumer throws during history", async () => {
    const db = openDatabase(":memory:");
    setLpPts(db, "5");
    const script = play(db, [
      { op: "server", result: server({ ts: "3", pts: "80" }) },
      {
        op: "history",
        pts: "5",
        result: history({
          newPts: "9",
          messages: [message({ id: 1, peerId: 9, text: "gap" })],
        }),
      },
      {
        op: "check",
        expect: { server: HOST, key: KEY, ts: "3", version: 21 },
        body: JSON.stringify({ ts: "4", updates: [] }),
      },
    ]);

    try {
      const result = await script.run({
        onEvent: () => {
          throw new Error("boom");
        },
      });
      expect(getLpPts(db)).toBe("9");
      expect(getLpTs(db)).toBe("4");
      expect(result.logs.some((line) => line.includes("event failed"))).toBe(true);
    } finally {
      db.close();
    }
  });

  it("returns when the signal is already aborted", async () => {
    const db = openDatabase(":memory:");
    const controller = new AbortController();
    controller.abort();
    const fetchImpl: typeof fetch = () => {
      throw new Error("fetch should not be called");
    };

    try {
      await runVkLongPoll({
        db,
        signal: controller.signal,
        fetch: fetchImpl,
        methods: {
          async getLongPollServer() {
            throw new Error("server should not be called");
          },
          async getLongPollHistory() {
            throw new Error("history should not be called");
          },
        },
        onEvent: () => undefined,
      });
    } finally {
      db.close();
    }
  });
});

interface Play {
  run(options?: {
    selfId?: number;
    userAgent?: string;
    onEvent?: (event: Inbound) => Promise<void> | void;
  }): Promise<{
    events: Inbound[];
    notices: LongPollNotice[];
    sleeps: number[];
    logs: string[];
    serverVersions: Array<number | undefined>;
    historyPts: string[];
    checks: Array<{ url: string; body: string; headers: Headers }>;
  }>;
}

function play(db: Bridge, steps: Step[]): Play {
  return {
    async run(options = {}) {
      const controller = new AbortController();
      const events: Inbound[] = [];
      const notices: LongPollNotice[] = [];
      const sleeps: number[] = [];
      const logs: string[] = [];
      const serverVersions: Array<number | undefined> = [];
      const historyPts: string[] = [];
      const checks: Array<{ url: string; body: string; headers: Headers }> = [];
      let sleepCount = 0;

      const take = (op: Step["op"]): Step => {
        const step = steps.shift();
        if (!step) {
          controller.abort();
          throw new DOMException("The operation was aborted", "AbortError");
        }
        if (step.op !== op) {
          throw new Error(`script expected ${step.op}, called ${op}`);
        }
        return step;
      };

      const takeServer = (): Extract<Step, { op: "server" | "server-throw" }> => {
        const step = steps[0];
        if (!step) return take("server") as Extract<Step, { op: "server" }>;
        if (step.op !== "server" && step.op !== "server-throw") {
          throw new Error(`script expected ${step.op}, called server`);
        }
        steps.shift();
        return step;
      };

      await runVkLongPoll({
        db,
        signal: controller.signal,
        selfId: options.selfId,
        userAgent: options.userAgent,
        fetch: async (input, init) => {
          const url = String(input);
          const body = String(init?.body ?? "");
          const headers = new Headers(init?.headers);
          const step = steps[0];
          if (!step || (step.op !== "check" && step.op !== "status" && step.op !== "throw")) {
            if (!step) {
              controller.abort();
              throw new DOMException("The operation was aborted", "AbortError");
            }
            throw new Error(`script expected ${step.op}, called check`);
          }
          steps.shift();
          checks.push({ url, body, headers });
          expect(init?.method).toBe("POST");
          expect(init?.redirect).toBe("manual");
          expect(headers.get("content-type")).toBe("application/x-www-form-urlencoded");
          expect(url).toBe(`https://${step.expect.server}`);
          expect(url).not.toContain(step.expect.key);
          const params = new URLSearchParams(body);
          expect(params.get("act")).toBe("a_check");
          expect(params.get("key")).toBe(step.expect.key);
          expect(params.get("ts")).toBe(step.expect.ts);
          expect(params.get("wait")).toBe(String(LP_WAIT_SECONDS));
          expect(params.get("mode")).toBe(String(LP_MODE));
          expect(params.get("version")).toBe(String(step.expect.version));
          expect(init?.signal).toBeInstanceOf(AbortSignal);
          if (step.op === "throw") {
            if (step.reason === "timeout") {
              throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
            }
            throw new TypeError("network down");
          }
          if (step.op === "status") return new Response("nope", { status: step.status });
          return new Response(step.body, {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
        sleep: async (ms) => {
          sleepCount += 1;
          if (sleepCount > 30) throw new Error("too many sleeps");
          sleeps.push(ms);
        },
        log: (message) => {
          logs.push(message);
        },
        methods: {
          async getLongPollServer(input) {
            const step = takeServer();
            serverVersions.push(input?.lpVersion);
            if (step.op === "server-throw") throw new VkTransportError("socket", 503);
            if (step.lpVersion !== undefined) expect(input?.lpVersion).toBe(step.lpVersion);
            return step.result;
          },
          async getLongPollHistory(input) {
            const peeked = steps[0];
            if (peeked?.op === "history-throw") {
              steps.shift();
              throw new VkTransportError("socket", 503);
            }
            const step = take("history");
            if (step.op !== "history") throw new Error(`script expected ${step.op}, called history`);
            historyPts.push(input.pts);
            expect(input.pts).toBe(step.pts);
            return step.result;
          },
        },
        onEvent: async (event) => {
          events.push(event);
          await options.onEvent?.(event);
        },
        onNotice: (notice) => {
          notices.push(notice);
        },
      });

      expect(steps).toEqual([]);
      expect(logs.join("\n")).not.toContain(KEY);
      return { events, notices, sleeps, logs, serverVersions, historyPts, checks };
    },
  };
}
