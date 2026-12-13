import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Attachments, extraBesideMedia } from "./attachments";
import type { MediaItem } from "./types";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function installTelegram() {
  window.Telegram = {
    WebApp: {
      initData: "query_id=test",
      initDataUnsafe: {},
      themeParams: {},
      ready: vi.fn(),
      expand: vi.fn(),
    },
  };
}

const PHOTO: MediaItem = { kind: "photo", ownerId: 1, id: 2, width: 100, height: 80 };
const STICKER: MediaItem = { kind: "sticker", stickerId: 4, productId: 9 };
const GRAFFITI: MediaItem = { kind: "graffiti", ownerId: 3, id: 8, width: 64, height: 64 };
const VOICE: MediaItem = { kind: "voice", ownerId: 1, id: 5, duration: 3, transcript: "алло" };
const VIDEO: MediaItem = {
  kind: "video",
  ownerId: 1,
  id: 6,
  shape: "video",
  playerUrl: "https://vk.ru/video1_6",
};
const CIRCLE: MediaItem = { kind: "video", ownerId: 1, id: 7, shape: "video_message" };
const DOC: MediaItem = { kind: "doc", ownerId: 1, id: 11, title: "отчёт.pdf", size: 20, ext: "pdf" };
const POLL: MediaItem = {
  kind: "poll",
  ownerId: 1,
  pollId: 15,
  question: "Куда идём?",
  votes: 10,
  answers: [
    { id: 1, text: "Дом", votes: 8, rate: 80 },
    { id: 2, text: "Парк", votes: 2, rate: 20 },
  ],
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete window.Telegram;
});

describe("Attachments", () => {
  it("draws each kind from a ticket path and does not send tma on that path", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.startsWith("/media/") && method === "GET") {
        const headers = new Headers(init?.headers);
        if (headers.has("Authorization")) throw new Error("ticket src sent tma");
        return new Response(null, { status: 200 });
      }
      if (url.startsWith("/api/polls/") && method === "GET") return json(POLL);
      if (url !== "/api/media/ticket") throw new Error(`unexpected ${url}`);
      const body = JSON.parse(String(init?.body)) as { messageId: number; index: number };
      return json({
        url: `/media/${body.messageId}/${body.index}?ticket=t${body.index}`,
        expiresAt: 1_700_000_000,
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    installTelegram();

    const media: MediaItem[] = [PHOTO, STICKER, GRAFFITI, VOICE, VIDEO, CIRCLE, DOC, POLL];
    const { container } = render(<Attachments messageId={4} media={media} />);

    await waitFor(() => {
      expect(container.querySelectorAll("img")).toHaveLength(3);
      expect(container.querySelector("audio")).not.toBeNull();
      expect(container.querySelectorAll("video")).toHaveLength(2);
      expect(container.querySelector("a.attachment-file")).not.toBeNull();
    });

    const src = (selector: string) => container.querySelector(selector)?.getAttribute("src");
    expect(src('img[alt="фото"]')).toBe("/media/4/0?ticket=t0");
    expect(src('img[alt="стикер"]')).toBe("/media/4/1?ticket=t1");
    expect(src('img[alt="граффити"]')).toBe("/media/4/2?ticket=t2");
    expect(src("audio")).toBe("/media/4/3?ticket=t3");
    expect(src("video.attachment-video:not(.round)")).toBe("/media/4/4?ticket=t4");
    expect(src("video.round")).toBe("/media/4/5?ticket=t5");
    expect(container.querySelector("video")?.getAttribute("src")).not.toContain("vk.ru");

    const file = container.querySelector("a.attachment-file");
    expect(file?.getAttribute("href")).toBe("/media/4/6?ticket=t6");
    expect(file?.getAttribute("download")).toBe("отчёт.pdf");
    expect(file?.textContent).toBe("отчёт.pdf");

    expect(container.querySelector(".poll-question")?.textContent).toBe("Куда идём?");
    expect(container.querySelector(".poll button")).toBeNull();

    const calls = fetchMock.mock.calls.filter((call) => String(call[0]) === "/api/media/ticket");
    expect(calls).toHaveLength(7);
    const indexes: number[] = [];
    for (const call of calls) {
      expect(String(call[0])).toBe("/api/media/ticket");
      const init = call[1] as RequestInit;
      expect(init.method).toBe("POST");
      const headers = init.headers as Record<string, string>;
      expect(headers.Authorization).toBe("tma query_id=test");
      expect(headers["Content-Type"]).toBe("application/json");
      const body = JSON.parse(String(init.body)) as { messageId: number; index: number };
      expect(body.messageId).toBe(4);
      indexes.push(body.index);
      expect(String(call[0]).startsWith("/media/")).toBe(false);
    }
    expect(indexes).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(calls.some((call) => String(call[0]).includes("/api/polls"))).toBe(false);
  });

  it("does not point an element at a ticket url that is not a media path", async () => {
    const fetchMock = vi.fn(async () => json({ url: "https://cdn.example/secret.jpg", expiresAt: 1 }));
    vi.stubGlobal("fetch", fetchMock);
    installTelegram();
    const { container } = render(<Attachments messageId={1} media={[PHOTO]} />);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await act(async () => {
      const result = fetchMock.mock.results[0];
      if (result?.type === "return") await result.value;
    });
    expect(container.querySelector("img")).toBeNull();
    expect(container.innerHTML).not.toContain("cdn.example");
  });
});

describe("extraBesideMedia", () => {
  const photoLine = 'фото: <a href="https://cdn.example/p.jpg">фото</a>';
  const stickerLine = 'стикер: <a href="https://vk.ru/sticker/1-4-512b">стикер</a>';
  const fileLine = 'файл: <a href="https://vk.ru/doc1_11">отчёт.pdf</a>';

  it("drops a kind that media already shows and keeps the other kinds", () => {
    const extra = [photoLine, "голос", "опрос", stickerLine, "граффити", "видео", fileLine, "клип", "аудио", "ссылка"].join(
      "\n",
    );
    const media: MediaItem[] = [PHOTO, VOICE, POLL, STICKER, GRAFFITI, VIDEO, DOC];

    expect(extraBesideMedia(extra, media)).toBe("клип\nаудио\nссылка");
  });

  it("does not treat a voice as the audio word", () => {
    expect(extraBesideMedia("аудио\nголос", [VOICE])).toBe("аудио");
  });

  it("keeps every extra line when media is empty", () => {
    expect(extraBesideMedia(`${photoLine}\nклип`, [])).toBe(`${photoLine}\nклип`);
  });

  it("removes every line of a shown kind and leaves a kind that is not shown", () => {
    const extra = [photoLine, "клип", 'фото: <a href="https://cdn.example/q.jpg">фото</a>', stickerLine].join("\n");
    expect(extraBesideMedia(extra, [PHOTO])).toBe(`клип\n${stickerLine}`);
  });
});
