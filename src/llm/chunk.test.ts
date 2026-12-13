import { describe, expect, it } from "vitest";

import {
  MAX_TRANSCRIPT_CHUNKS,
  SUMMARY_SYSTEM_PROMPT,
  TRANSCRIPT_CHAR_BUDGET,
  buildMergePrompt,
  chunkTranscript,
  type TranscriptMessage,
} from "./chunk.js";

/** 2023-11-14 22:13:20 UTC, which is 2023-11-15 01:13 in Europe/Moscow. */
const MOSCOW_SAMPLE_SECONDS = 1_700_000_000;

function message(
  overrides: Partial<TranscriptMessage> & Pick<TranscriptMessage, "id" | "body">,
): TranscriptMessage {
  return {
    direction: "in",
    senderName: "Имя",
    extra: null,
    createdAt: MOSCOW_SAMPLE_SECONDS,
    ...overrides,
  };
}

describe("chunkTranscript", () => {
  it("keeps short messages together, oldest first, and does not mutate the input", () => {
    const newestFirst = [
      message({ id: 3, body: "три", createdAt: MOSCOW_SAMPLE_SECONDS + 120, senderName: "Анна" }),
      message({
        id: 1,
        body: "один",
        createdAt: MOSCOW_SAMPLE_SECONDS,
        direction: "out",
        senderName: "не владелец",
      }),
      message({ id: 2, body: "два", createdAt: MOSCOW_SAMPLE_SECONDS + 60, senderName: null }),
    ];
    const snapshot = newestFirst.map((row) => row.id);

    const result = chunkTranscript(newestFirst);

    expect(newestFirst.map((row) => row.id)).toEqual(snapshot);
    expect(result.truncated).toBe(false);
    expect(result.chunks).toEqual([
      [
        "[2023-11-15 01:13 МСК] вы: один",
        "[2023-11-15 01:14 МСК] участник: два",
        "[2023-11-15 01:15 МСК] Анна: три",
      ].join("\n"),
    ]);
  });

  it("splits on message boundaries and keeps each body whole", () => {
    const older = `OLDER-${"а".repeat(7_000)}-END`;
    const newer = `NEWER-${"б".repeat(7_000)}-END`;
    const result = chunkTranscript([
      message({ id: 2, body: newer, createdAt: MOSCOW_SAMPLE_SECONDS + 10 }),
      message({ id: 1, body: older, createdAt: MOSCOW_SAMPLE_SECONDS }),
    ]);

    expect(result.truncated).toBe(false);
    expect(result.chunks).toHaveLength(2);
    expect(result.chunks[0]).toContain(older);
    expect(result.chunks[0]).not.toContain("NEWER-");
    expect(result.chunks[1]).toContain(newer);
    expect(result.chunks[1]).not.toContain("OLDER-");
    for (const chunk of result.chunks) {
      expect(chunk.length).toBeLessThanOrEqual(TRANSCRIPT_CHAR_BUDGET);
    }
  });

  it("never returns more than 8 chunks and drops older messages first", () => {
    const wide = "y".repeat(Math.floor(TRANSCRIPT_CHAR_BUDGET / 2));
    const many = Array.from({ length: MAX_TRANSCRIPT_CHUNKS + 2 }, (_, index) => {
      const id = index + 1;
      return message({
        id,
        body: `m${String(id).padStart(2, "0")}-${wide}`,
        createdAt: MOSCOW_SAMPLE_SECONDS + index,
      });
    });

    const overflow = chunkTranscript(many);
    expect(overflow.chunks.length).toBeLessThanOrEqual(MAX_TRANSCRIPT_CHUNKS);
    expect(overflow.chunks).toHaveLength(MAX_TRANSCRIPT_CHUNKS);
    expect(overflow.truncated).toBe(true);
    const kept = overflow.chunks.join("\n");
    expect(kept).not.toContain("m01-");
    expect(kept).not.toContain("m02-");
    expect(overflow.chunks[0]).toContain("m03-");
    expect(overflow.chunks[MAX_TRANSCRIPT_CHUNKS - 1]).toContain("m10-");

    const exact = chunkTranscript(many.slice(2));
    expect(exact.chunks).toHaveLength(MAX_TRANSCRIPT_CHUNKS);
    expect(exact.truncated).toBe(false);
  });

  it("drops only the oldest prefix when a later chunk still has room", () => {
    const header = chunkTranscript([
      message({ id: 1, body: "", senderName: "Имя", createdAt: MOSCOW_SAMPLE_SECONDS }),
    ]).chunks[0];
    expect(header).toBeDefined();
    const lineOverhead = (header ?? "").length + 1;
    const perChunk = 3;
    const bodyLen = Math.floor(
      (TRANSCRIPT_CHAR_BUDGET - (perChunk - 1) - perChunk * lineOverhead) / perChunk,
    );
    const fill = "x".repeat(bodyLen);
    const count = perChunk * MAX_TRANSCRIPT_CHUNKS + 1;
    const rows = Array.from({ length: count }, (_, index) => {
      const id = index + 1;
      const tag = `m${String(id).padStart(2, "0")}-`;
      return message({
        id,
        body: tag + fill.slice(tag.length),
        createdAt: MOSCOW_SAMPLE_SECONDS,
      });
    });

    const three = chunkTranscript(rows.slice(0, perChunk));
    expect(three.chunks).toHaveLength(1);
    const four = chunkTranscript(rows.slice(0, perChunk + 1));
    expect(four.chunks).toHaveLength(2);

    const result = chunkTranscript(rows);
    expect(result.chunks).toHaveLength(MAX_TRANSCRIPT_CHUNKS);
    expect(result.truncated).toBe(true);
    const text = result.chunks.join("\n");
    expect(text).not.toContain("m01-");
    expect(text).toContain("m02-");
    expect(text).toContain(`m${String(count).padStart(2, "0")}-`);
  });

  it("renders createdAt in Europe/Moscow", () => {
    const result = chunkTranscript([
      message({
        id: 1,
        direction: "out",
        senderName: "Анна",
        body: "пинг",
        createdAt: MOSCOW_SAMPLE_SECONDS,
      }),
    ]);

    expect(result.chunks[0]).toContain("[2023-11-15 01:13 МСК] вы: пинг");
    expect(result.chunks[0]).not.toContain("22:13");
  });

  it("turns attachment HTML into a file name or a Russian word, without tags or web.vk.me", () => {
    const extra = [
      "фото",
      "файл: a &amp; b.txt",
      'фото: <a href="https://cdn.example/p.jpg?x=1&amp;y=2">фото</a>',
      'файл: <a href="https://vk.com/doc2_1?hash=a&amp;dl=1">report.pdf</a>',
      '<a href="https://web.vk.me/convo/7">оригинал</a>',
    ].join("\n");
    const result = chunkTranscript([
      message({ id: 4, body: "смотри", extra, senderName: "Борис" }),
    ]);
    const text = result.chunks[0] ?? "";

    expect(text).toContain("[2023-11-15 01:13 МСК] Борис: смотри");
    expect(text).toContain("фото");
    expect(text).toContain("a & b.txt");
    expect(text).toContain("report.pdf");
    expect(text).not.toMatch(/<\/?[a-z][^>]*>/i);
    expect(text).not.toContain("web.vk.me");
    expect(text).not.toContain("cdn.example");
    expect(text).not.toContain("vk.com");
    expect(text).not.toContain("&amp;");
    expect(text).not.toContain("оригинал");
  });

  it("shortens one message that exceeds the budget and leaves the next message whole", () => {
    const header = chunkTranscript([
      message({ id: 1, body: "", createdAt: MOSCOW_SAMPLE_SECONDS }),
    ]).chunks[0];
    const exactBody = "e".repeat(TRANSCRIPT_CHAR_BUDGET - (header ?? "").length - 1);
    const exact = chunkTranscript([
      message({ id: 1, body: exactBody, createdAt: MOSCOW_SAMPLE_SECONDS }),
    ]);
    expect(exact.chunks[0]).toHaveLength(TRANSCRIPT_CHAR_BUDGET);
    expect(exact.chunks[0]).not.toContain("текст обрезан");

    const tail = "TAIL-SHOULD-BE-CUT";
    const huge = "z".repeat(TRANSCRIPT_CHAR_BUDGET) + tail;
    const result = chunkTranscript([
      message({ id: 1, body: huge, createdAt: MOSCOW_SAMPLE_SECONDS }),
      message({ id: 2, body: "после", createdAt: MOSCOW_SAMPLE_SECONDS + 1 }),
    ]);

    expect(result.truncated).toBe(false);
    expect(result.chunks).toHaveLength(2);
    expect(result.chunks[0]).toHaveLength(TRANSCRIPT_CHAR_BUDGET);
    expect(result.chunks[0]?.endsWith("текст обрезан")).toBe(true);
    expect(result.chunks[0]).not.toContain(tail);
    expect(result.chunks[0]).not.toContain("после");
    expect(result.chunks[1]).toContain("после");
  });

  it("returns no chunks for an empty list", () => {
    expect(chunkTranscript([])).toEqual({ chunks: [], truncated: false });
  });
});

describe("SUMMARY_SYSTEM_PROMPT", () => {
  it("includes the three section headings", () => {
    expect(SUMMARY_SYSTEM_PROMPT).toContain("Отвечай по-русски.");
    expect(SUMMARY_SYSTEM_PROMPT).toContain("Темы");
    expect(SUMMARY_SYSTEM_PROMPT).toContain("Что просят у вас");
    expect(SUMMARY_SYSTEM_PROMPT).toContain("Сроки");
    expect(SUMMARY_SYSTEM_PROMPT).toContain("вы");
    expect(SUMMARY_SYSTEM_PROMPT).toContain("нет");
    expect(SUMMARY_SYSTEM_PROMPT).toContain("Не выдумывай срок");
  });
});

describe("buildMergePrompt", () => {
  it("asks for one document of the same shape from partial summaries", () => {
    const prompt = buildMergePrompt(["Темы\nодин", "Сроки\nдва"]);

    expect(prompt).toContain("Темы");
    expect(prompt).toContain("Что просят у вас");
    expect(prompt).toContain("Сроки");
    expect(prompt).toContain("без повторов");
    expect(prompt).toContain("Сводка 1:\nТемы\nодин");
    expect(prompt).toContain("Сводка 2:\nСроки\nдва");
    expect(prompt).toContain("не сырая переписка");
  });
});
