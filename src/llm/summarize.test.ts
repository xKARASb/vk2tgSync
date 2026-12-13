import { describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { insertMessage, type Message } from "../db/messages.js";
import { openDatabase } from "../db/open.js";
import { upsertPeer } from "../db/peers.js";
import {
  SUMMARY_WINDOW_CAP,
  InvalidSummaryLimitError,
  loadHoursWindow,
  readPeerRead,
  readSummary,
  setPeerRead,
  writeSummary,
} from "../db/summaries.js";
import {
  SUMMARY_SYSTEM_PROMPT,
  TRANSCRIPT_CHAR_BUDGET,
  buildMergePrompt,
  chunkTranscript,
} from "./chunk.js";
import { LlmProviderError, type LlmCompleteOptions, type LlmMessage, type LlmProvider } from "./provider.js";
import { summarize, summaryFailureText, type SummaryWindowRequest } from "./summarize.js";

/** November 2023. Windows must use this clock, not Date.now(). */
const NOW = 1_700_000_000;
const PEER = 7;
const MODEL = "GigaChat-2";

const EMPTY_TEXT = "В этом окне нет сообщений";
const NOT_ALL = "Показаны не все сообщения окна.";
const NO_MARK = "Отметки прочтения ещё не было. Показаны последние сутки.";

const COMPLETE_OPTIONS = { temperature: 0.2, maxTokens: 900 };

type Sqlite = Database.Database;

interface RecordedCall {
  messages: readonly LlmMessage[];
  options: LlmCompleteOptions | undefined;
}

interface FakeProvider extends LlmProvider {
  calls: RecordedCall[];
  maxActive: number;
}

async function withMemory(run: (db: Sqlite) => Promise<void>): Promise<void> {
  const db = openDatabase(":memory:");
  try {
    await run(db);
  } finally {
    db.close();
  }
}

function providerWith(
  respond: (call: RecordedCall, index: number) => Promise<{ text: string }> | { text: string },
): FakeProvider {
  const calls: RecordedCall[] = [];
  let active = 0;
  const fake: FakeProvider = {
    calls,
    maxActive: 0,
    async complete(messages, options) {
      active += 1;
      fake.maxActive = Math.max(fake.maxActive, active);
      const call = { messages, options };
      calls.push(call);
      try {
        await Promise.resolve();
        return await respond(call, calls.length - 1);
      } finally {
        active -= 1;
      }
    },
  };
  return fake;
}

function texts(provider: FakeProvider): string[] {
  return provider.calls.map((call) => call.messages[1]?.content ?? "");
}

function seedPeer(db: Sqlite): void {
  upsertPeer(db, { peerId: PEER, title: "Анна", now: NOW });
}

function addMessage(db: Sqlite, vkMessageId: number, body: string, createdAt: number): Message {
  return insertMessage(
    db,
    {
      peerId: PEER,
      vkMessageId,
      direction: "in",
      senderName: "Анна",
      body,
      createdAt,
    },
    NOW,
  ).message;
}

function summaryCount(db: Sqlite): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM summaries").get() as { n: number };
  return row.n;
}

describe("summaryFailureText", () => {
  it("maps each provider kind to one owner phrase", () => {
    expect(summaryFailureText("auth")).toBe("Токен GigaChat не принят. Обновите GIGACHAT_TOKEN.");
    expect(summaryFailureText("quota")).toBe("Закончились токены GigaChat для этой модели.");
    expect(summaryFailureText("rate")).toBe("GigaChat занят. Повторите через минуту.");
    expect(summaryFailureText("context")).toBe("Окно слишком большое даже по частям.");
    expect(summaryFailureText("refused")).toBe("Модель отказалась суммировать этот фрагмент.");
    expect(summaryFailureText("unavailable")).toBe("GigaChat сейчас не ответил.");
  });
});

describe("summarize", () => {
  it("calls the provider once for one chunk and serves the same boundaries from the cache", async () => {
    await withMemory(async (db) => {
      seedPeer(db);
      const older = addMessage(db, 1, "первый", NOW - 20);
      const newer = addMessage(db, 2, "второй", NOW - 10);
      const provider = providerWith(() => ({ text: "Темы\nодин" }));

      const result = await summarize(db, provider, MODEL, NOW, PEER, { mode: "last", limit: 50 });

      expect(provider.calls).toHaveLength(1);
      expect(provider.calls[0]?.options).toEqual(COMPLETE_OPTIONS);
      expect(provider.calls[0]?.messages).toEqual([
        { role: "system", content: SUMMARY_SYSTEM_PROMPT },
        { role: "user", content: chunkTranscript([older, newer]).chunks[0] },
      ]);
      expect(result).toEqual({
        text: "Темы\nодин",
        startMessageId: older.id,
        endMessageId: newer.id,
        cached: false,
        truncated: false,
      });
      expect(readSummary(db, { peerId: PEER, model: MODEL, startMessageId: older.id, endMessageId: newer.id })).toBe(
        "Темы\nодин",
      );
      const storedAt = db.prepare("SELECT created_at FROM summaries").get() as { created_at: number };
      expect(storedAt.created_at).toBe(NOW);
      expect(readPeerRead(db, PEER)).toBeNull();

      const again = await summarize(db, provider, MODEL, NOW, PEER, { mode: "last", limit: 50 });

      expect(provider.calls).toHaveLength(1);
      expect(again).toEqual({
        text: "Темы\nодин",
        startMessageId: older.id,
        endMessageId: newer.id,
        cached: true,
        truncated: false,
      });
      expect(readPeerRead(db, PEER)).toBeNull();

      const hours = await summarize(db, provider, MODEL, NOW, PEER, { mode: "hours", hours: 24 });
      const since = await summarize(db, provider, MODEL, NOW, PEER, {
        mode: "since",
        messageId: older.id,
      });
      expect(provider.calls).toHaveLength(1);
      expect(hours.cached).toBe(true);
      expect(since.cached).toBe(true);
      expect(hours.text).toBe(result.text);
      expect(since.text).toBe(result.text);
    });
  });

  it("calls the provider twice and then merges when the transcript is two chunks", async () => {
    await withMemory(async (db) => {
      seedPeer(db);
      const olderBody = `OLDER-${"а".repeat(7_000)}-END`;
      const newerBody = `NEWER-${"б".repeat(7_000)}-END`;
      const older = addMessage(db, 1, olderBody, NOW - 20);
      const newer = addMessage(db, 2, newerBody, NOW - 10);
      expect(olderBody.length + newerBody.length).toBeGreaterThan(TRANSCRIPT_CHAR_BUDGET);
      const packed = chunkTranscript([older, newer]);
      expect(packed.chunks).toHaveLength(2);
      const provider = providerWith((_call, index) => ({ text: index === 2 ? "склеено" : `часть-${index}` }));

      const result = await summarize(db, provider, MODEL, NOW, PEER, { mode: "since", messageId: older.id });

      expect(provider.calls).toHaveLength(3);
      expect(provider.maxActive).toBe(1);
      expect(texts(provider).slice(0, 2)).toEqual(packed.chunks);
      expect(texts(provider)[2]).toBe(buildMergePrompt(["часть-0", "часть-1"]));
      expect(texts(provider)[2]).not.toContain("OLDER-");
      expect(texts(provider)[2]).not.toContain("NEWER-");
      for (const call of provider.calls) {
        expect(call.messages[0]).toEqual({ role: "system", content: SUMMARY_SYSTEM_PROMPT });
        expect(call.options).toEqual(COMPLETE_OPTIONS);
      }
      expect(result).toEqual({
        text: "склеено",
        startMessageId: older.id,
        endMessageId: newer.id,
        cached: false,
        truncated: false,
      });
      expect(readPeerRead(db, PEER)).toBeNull();
    });
  });

  it("returns the empty-window sentence and does not call the provider or write the cache", async () => {
    await withMemory(async (db) => {
      seedPeer(db);
      const provider = providerWith(() => {
        throw new Error("provider should not be called");
      });
      const requests: SummaryWindowRequest[] = [
        { mode: "last", limit: 50 },
        { mode: "hours", hours: 24 },
        { mode: "since", messageId: 999_999 },
        { mode: "unread" },
      ];

      const results = await Promise.all(requests.map((window) => summarize(db, provider, MODEL, NOW, PEER, window)));

      expect(provider.calls).toHaveLength(0);
      for (const result of results) {
        expect(result).toEqual({
          text: EMPTY_TEXT,
          startMessageId: null,
          endMessageId: null,
          cached: false,
          truncated: false,
        });
      }
      expect(summaryCount(db)).toBe(0);
      expect(readPeerRead(db, PEER)).toBeNull();
    });
  });

  it("lets an invalid last-N limit propagate and does not call the provider", async () => {
    await withMemory(async (db) => {
      seedPeer(db);
      const provider = providerWith(() => ({ text: "нет" }));
      expect(() => summarize(db, provider, MODEL, NOW, PEER, { mode: "last", limit: 0 })).toThrow(
        InvalidSummaryLimitError,
      );
      expect(provider.calls).toHaveLength(0);
    });
  });

  it("does not move the read cursor after since, last, or hours", async () => {
    const windows = (firstId: number): SummaryWindowRequest[] => [
      { mode: "since", messageId: firstId },
      { mode: "last", limit: 50 },
      { mode: "hours", hours: 24 },
    ];
    for (const pick of [0, 1, 2]) {
      await withMemory(async (db) => {
        seedPeer(db);
        const first = addMessage(db, 1, "первый", NOW - 20);
        addMessage(db, 2, "второй", NOW - 10);
        setPeerRead(db, PEER, first.id, NOW - 5);
        const provider = providerWith(() => ({ text: "кратко" }));
        const window = windows(first.id)[pick];
        if (!window) throw new Error("missing window");

        const result = await summarize(db, provider, MODEL, NOW, PEER, window);

        expect(result.cached).toBe(false);
        expect(result.text).toBe("кратко");
        expect(provider.calls).toHaveLength(1);
        expect(readPeerRead(db, PEER)).toEqual({ peerId: PEER, messageId: first.id, updatedAt: NOW - 5 });
      });
    }
  });

  it("moves the unread cursor only after a successful summary", async () => {
    await withMemory(async (db) => {
      seedPeer(db);
      const older = addMessage(db, 1, "старое", NOW - 30);
      const newer = addMessage(db, 2, "новое", NOW - 10);
      setPeerRead(db, PEER, older.id, NOW - 40);
      const failure = new LlmProviderError("unavailable", "timeout");
      let fail = true;
      const provider = providerWith(() => {
        if (fail) throw failure;
        return { text: "непрочитанное" };
      });

      await expect(summarize(db, provider, MODEL, NOW, PEER, { mode: "unread" })).rejects.toBe(failure);
      expect(provider.calls).toHaveLength(1);
      expect(readPeerRead(db, PEER)).toEqual({ peerId: PEER, messageId: older.id, updatedAt: NOW - 40 });
      expect(summaryCount(db)).toBe(0);

      fail = false;
      const result = await summarize(db, provider, MODEL, NOW, PEER, { mode: "unread" });

      expect(provider.calls).toHaveLength(2);
      expect(result).toEqual({
        text: "непрочитанное",
        startMessageId: newer.id,
        endMessageId: newer.id,
        cached: false,
        truncated: false,
      });
      expect(result.text).not.toContain(NO_MARK);
      expect(readPeerRead(db, PEER)).toEqual({ peerId: PEER, messageId: newer.id, updatedAt: NOW });
    });
  });

  it("does not move the cursor when an unread request is a cache hit", async () => {
    await withMemory(async (db) => {
      seedPeer(db);
      const older = addMessage(db, 1, "первый", NOW - 20);
      const newer = addMessage(db, 2, "второй", NOW - 10);
      const provider = providerWith(() => ({ text: "из кэша" }));

      const written = await summarize(db, provider, MODEL, NOW, PEER, { mode: "last", limit: 50 });
      expect(written.cached).toBe(false);
      expect(readPeerRead(db, PEER)).toBeNull();

      const hit = await summarize(db, provider, MODEL, NOW, PEER, { mode: "unread" });

      expect(provider.calls).toHaveLength(1);
      expect(hit).toEqual({
        text: "из кэша",
        startMessageId: older.id,
        endMessageId: newer.id,
        cached: true,
        truncated: false,
      });
      expect(hit.text).not.toContain(NO_MARK);
      expect(readPeerRead(db, PEER)).toBeNull();
    });
  });

  it("says the read mark was missing without asking the model to add that sentence", async () => {
    await withMemory(async (db) => {
      seedPeer(db);
      const only = addMessage(db, 1, "за сутки", NOW - 60);
      const provider = providerWith(() => ({ text: "Темы\nдень" }));

      const result = await summarize(db, provider, MODEL, NOW, PEER, { mode: "unread" });

      expect(provider.calls).toHaveLength(1);
      expect(texts(provider)[0]).not.toContain(NO_MARK);
      expect(texts(provider)[0]).not.toContain("Отметки прочтения");
      expect(result).toEqual({
        text: `${NO_MARK}\nТемы\nдень`,
        startMessageId: only.id,
        endMessageId: only.id,
        cached: false,
        truncated: false,
      });
      expect(readSummary(db, { peerId: PEER, model: MODEL, startMessageId: only.id, endMessageId: only.id })).toBe(
        result.text,
      );
      expect(readPeerRead(db, PEER)).toEqual({ peerId: PEER, messageId: only.id, updatedAt: NOW });
    });
  });

  it("prefixes a truncated hours window, caches that text, and reads truncated back from the prefix", async () => {
    await withMemory(async (db) => {
      seedPeer(db);
      const count = SUMMARY_WINDOW_CAP + 1;
      for (let index = 0; index < count; index += 1) {
        addMessage(db, index + 1, `m${index}`, NOW - count + index);
      }
      const loaded = loadHoursWindow(db, PEER, 24, NOW);
      expect(loaded.truncated).toBe(true);
      expect(loaded.messages).toHaveLength(SUMMARY_WINDOW_CAP);
      const anchorId = loaded.messages[0]?.id;
      if (anchorId === undefined) throw new Error("truncated window is empty");
      setPeerRead(db, PEER, anchorId, NOW - 5);
      const provider = providerWith(() => ({ text: "сводка окна" }));

      const result = await summarize(db, provider, MODEL, NOW, PEER, { mode: "hours", hours: 24 });

      expect(provider.calls.length).toBeGreaterThan(0);
      expect(result.truncated).toBe(true);
      expect(result.cached).toBe(false);
      expect(result.text.startsWith(`${NOT_ALL}\n`)).toBe(true);
      expect(result.text.endsWith("сводка окна")).toBe(true);
      expect(result.text).not.toContain(NO_MARK);
      expect(result.startMessageId).toBe(loaded.startMessageId);
      expect(result.endMessageId).toBe(loaded.endMessageId);
      for (const content of texts(provider)) {
        expect(content.startsWith(NOT_ALL)).toBe(false);
      }
      expect(readPeerRead(db, PEER)?.messageId).toBe(anchorId);
      const callsAfter = provider.calls.length;

      const again = await summarize(db, provider, MODEL, NOW, PEER, { mode: "hours", hours: 24 });

      expect(provider.calls).toHaveLength(callsAfter);
      expect(again).toEqual({ ...result, cached: true });
      expect(again.truncated).toBe(true);
    });
  });

  it("treats a cache hit as truncated only when the stored text starts with the dropped-rows sentence", async () => {
    await withMemory(async (db) => {
      seedPeer(db);
      const older = addMessage(db, 1, "первый", NOW - 20);
      const newer = addMessage(db, 2, "второй", NOW - 10);
      const prefixed = `${NOT_ALL}\nуже сохранено`;
      writeSummary(
        db,
        { peerId: PEER, model: MODEL, startMessageId: older.id, endMessageId: newer.id },
        prefixed,
        NOW - 1,
      );
      const provider = providerWith(() => ({ text: "не должны" }));

      const hit = await summarize(db, provider, MODEL, NOW, PEER, { mode: "last", limit: 50 });

      expect(provider.calls).toHaveLength(0);
      expect(hit).toEqual({
        text: prefixed,
        startMessageId: older.id,
        endMessageId: newer.id,
        cached: true,
        truncated: true,
      });

      writeSummary(
        db,
        { peerId: PEER, model: MODEL, startMessageId: older.id, endMessageId: newer.id },
        "без пометки",
        NOW,
      );
      const plain = await summarize(db, provider, MODEL, NOW, PEER, { mode: "last", limit: 50 });
      expect(provider.calls).toHaveLength(0);
      expect(plain.truncated).toBe(false);
      expect(plain.text).toBe("без пометки");
      expect(plain.cached).toBe(true);
    });
  });

  it("drops older chunks, marks the summary, and does not send those rows", async () => {
    await withMemory(async (db) => {
      seedPeer(db);
      const rows: Message[] = [];
      for (let index = 0; index < 9; index += 1) {
        rows.push(addMessage(db, index + 1, `m${index}-${"я".repeat(7_000)}`, NOW - 90 + index));
      }
      const packed = chunkTranscript(rows);
      expect(packed.truncated).toBe(true);
      expect(packed.chunks).toHaveLength(8);
      const provider = providerWith((_call, index) => ({
        text: index < 8 ? `часть-${index}` : "общая",
      }));

      const result = await summarize(db, provider, MODEL, NOW, PEER, { mode: "last", limit: 50 });

      expect(provider.calls).toHaveLength(9);
      expect(provider.maxActive).toBe(1);
      expect(texts(provider).slice(0, 8)).toEqual(packed.chunks);
      expect(texts(provider).join("\n")).not.toContain("m0-");
      expect(texts(provider)[7]).toContain("m8-");
      expect(texts(provider)[8]).toBe(buildMergePrompt(Array.from({ length: 8 }, (_, index) => `часть-${index}`)));
      expect(result.text).toBe(`${NOT_ALL}\nобщая`);
      expect(result.truncated).toBe(true);
      expect(result.cached).toBe(false);
      expect(result.startMessageId).toBe(rows[0]?.id);
      expect(result.endMessageId).toBe(rows[8]?.id);
      expect(readPeerRead(db, PEER)).toBeNull();
    });
  });

  it("puts the missing-cursor sentence after the truncation prefix", async () => {
    await withMemory(async (db) => {
      seedPeer(db);
      const count = SUMMARY_WINDOW_CAP + 1;
      for (let index = 0; index < count; index += 1) {
        addMessage(db, index + 1, `u${index}`, NOW - count + index);
      }
      const provider = providerWith(() => ({ text: "хвост" }));

      const result = await summarize(db, provider, MODEL, NOW, PEER, { mode: "unread" });

      expect(result.text.startsWith(`${NOT_ALL}\n${NO_MARK}\n`)).toBe(true);
      expect(result.text.endsWith("хвост")).toBe(true);
      expect(result.truncated).toBe(true);
      expect(texts(provider).join("\n")).not.toContain(NO_MARK);
      expect(texts(provider).join("\n")).not.toContain(NOT_ALL);
      expect(readPeerRead(db, PEER)).toEqual({
        peerId: PEER,
        messageId: result.endMessageId,
        updatedAt: NOW,
      });
    });
  });

  it("splits a context failure once and merges the two halves", async () => {
    await withMemory(async (db) => {
      seedPeer(db);
      const older = addMessage(db, 1, "левая половина", NOW - 20);
      const newer = addMessage(db, 2, "правая половина", NOW - 10);
      expect(chunkTranscript([older, newer]).chunks).toHaveLength(1);
      const context = new LlmProviderError("context", "422");
      const provider = providerWith((_call, index) => {
        if (index === 0) throw context;
        if (index === 1) return { text: "лево" };
        if (index === 2) return { text: "право" };
        return { text: "обе" };
      });

      const result = await summarize(db, provider, MODEL, NOW, PEER, { mode: "last", limit: 50 });

      expect(provider.calls).toHaveLength(4);
      expect(provider.maxActive).toBe(1);
      expect(texts(provider)[1]).toBe(chunkTranscript([older]).chunks[0]);
      expect(texts(provider)[2]).toBe(chunkTranscript([newer]).chunks[0]);
      expect(texts(provider)[3]).toBe(buildMergePrompt(["лево", "право"]));
      expect(result.text).toBe("обе");
      expect(result.cached).toBe(false);
      expect(summaryCount(db)).toBe(1);
    });
  });

  it("does not split a one-message context failure or a context failure of a half", async () => {
    await withMemory(async (db) => {
      seedPeer(db);
      addMessage(db, 1, "одно", NOW - 10);
      const context = new LlmProviderError("context", "one message");
      const provider = providerWith(() => {
        throw context;
      });

      await expect(summarize(db, provider, MODEL, NOW, PEER, { mode: "last", limit: 50 })).rejects.toBe(context);
      expect(provider.calls).toHaveLength(1);
      expect(summaryCount(db)).toBe(0);
      expect(readPeerRead(db, PEER)).toBeNull();
    });

    await withMemory(async (db) => {
      seedPeer(db);
      for (let index = 0; index < 4; index += 1) {
        addMessage(db, index + 1, `ряд-${index}`, NOW - 40 + index);
      }
      const context = new LlmProviderError("context", "half still too big");
      const provider = providerWith(() => {
        throw context;
      });

      await expect(summarize(db, provider, MODEL, NOW, PEER, { mode: "last", limit: 50 })).rejects.toBe(context);
      expect(provider.calls).toHaveLength(2);
      expect(summaryCount(db)).toBe(0);
    });
  });

  it("rethrows other provider errors without splitting, caching, or partial text", async () => {
    await withMemory(async (db) => {
      seedPeer(db);
      addMessage(db, 1, "а", NOW - 20);
      addMessage(db, 2, "б", NOW - 10);
      const quota = new LlmProviderError("quota", "pack");
      const provider = providerWith(() => {
        throw quota;
      });

      await expect(summarize(db, provider, MODEL, NOW, PEER, { mode: "last", limit: 50 })).rejects.toBe(quota);
      expect(provider.calls).toHaveLength(1);
      expect(summaryCount(db)).toBe(0);
    });

    await withMemory(async (db) => {
      seedPeer(db);
      const older = addMessage(db, 1, `OLDER-${"а".repeat(7_000)}`, NOW - 20);
      addMessage(db, 2, `NEWER-${"б".repeat(7_000)}`, NOW - 10);
      const refused = new LlmProviderError("refused", "blacklist");
      const provider = providerWith((_call, index) => {
        if (index < 2) return { text: `часть-${index}` };
        throw refused;
      });

      await expect(
        summarize(db, provider, MODEL, NOW, PEER, { mode: "since", messageId: older.id }),
      ).rejects.toBe(refused);
      expect(provider.calls).toHaveLength(3);
      expect(summaryCount(db)).toBe(0);
      expect(readPeerRead(db, PEER)).toBeNull();
    });
  });

  it("fails a merge context error without saving partial summaries", async () => {
    await withMemory(async (db) => {
      seedPeer(db);
      const older = addMessage(db, 1, `OLDER-${"а".repeat(7_000)}`, NOW - 20);
      addMessage(db, 2, `NEWER-${"б".repeat(7_000)}`, NOW - 10);
      const context = new LlmProviderError("context", "merge too wide");
      const provider = providerWith((_call, index) => {
        if (index < 2) return { text: `часть-${index}` };
        throw context;
      });

      await expect(
        summarize(db, provider, MODEL, NOW, PEER, { mode: "since", messageId: older.id }),
      ).rejects.toBe(context);
      expect(provider.calls).toHaveLength(3);
      expect(summaryCount(db)).toBe(0);
    });
  });

  it("shares one provider run between overlapping callers and allows a retry after failure", async () => {
    await withMemory(async (db) => {
      seedPeer(db);
      addMessage(db, 1, "общий", NOW - 10);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const provider = providerWith(async () => {
        await gate;
        return { text: "один прогон" };
      });

      const first = summarize(db, provider, MODEL, NOW, PEER, { mode: "last", limit: 50 });
      const second = summarize(db, provider, MODEL, NOW, PEER, { mode: "last", limit: 50 });
      expect(provider.calls).toHaveLength(1);
      release();
      const [left, right] = await Promise.all([first, second]);

      expect(provider.calls).toHaveLength(1);
      expect(left).toBe(right);
      expect(left.text).toBe("один прогон");
      expect(left.cached).toBe(false);
      expect(readPeerRead(db, PEER)).toBeNull();
    });

    await withMemory(async (db) => {
      seedPeer(db);
      const message = addMessage(db, 1, "ещё", NOW - 10);
      let release!: (error?: LlmProviderError) => void;
      const gate = new Promise<void>((resolve, reject) => {
        release = (error) => {
          if (error) reject(error);
          else resolve();
        };
      });
      const rate = new LlmProviderError("rate", "429");
      const provider = providerWith(async (_call, index) => {
        if (index === 0) await gate;
        return { text: "после повтора" };
      });

      const first = summarize(db, provider, MODEL, NOW, PEER, { mode: "unread" });
      const second = summarize(db, provider, MODEL, NOW, PEER, { mode: "unread" });
      expect(provider.calls).toHaveLength(1);
      release(rate);
      await expect(first).rejects.toBe(rate);
      await expect(second).rejects.toBe(rate);
      expect(summaryCount(db)).toBe(0);
      expect(readPeerRead(db, PEER)).toBeNull();

      const retried = await summarize(db, provider, MODEL, NOW, PEER, { mode: "unread" });
      expect(provider.calls).toHaveLength(2);
      expect(retried.text).toBe(`${NO_MARK}\nпосле повтора`);
      expect(retried.cached).toBe(false);
      expect(readPeerRead(db, PEER)).toEqual({ peerId: PEER, messageId: message.id, updatedAt: NOW });
    });
  });

  it("does not reuse a cache entry written for a different model", async () => {
    await withMemory(async (db) => {
      seedPeer(db);
      addMessage(db, 1, "модель", NOW - 10);
      const provider = providerWith((_call, index) => ({ text: `ответ-${index}` }));

      const first = await summarize(db, provider, MODEL, NOW, PEER, { mode: "last", limit: 10 });
      const other = await summarize(db, provider, "GigaChat-2-Pro", NOW, PEER, { mode: "last", limit: 10 });

      expect(provider.calls).toHaveLength(2);
      expect(first.text).toBe("ответ-0");
      expect(other.text).toBe("ответ-1");
      expect(other.cached).toBe(false);
    });
  });
});
