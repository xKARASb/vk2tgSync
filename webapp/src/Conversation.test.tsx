import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Conversation } from "./Conversation";
import type { MediaItem, Message, Peer } from "./types";

function peer(overrides: Partial<Peer> = {}): Peer {
  return {
    peerId: 7,
    title: "ОГОНЕК 26",
    kind: "chat",
    muted: false,
    excluded: false,
    lastText: "Привет",
    lastAt: 1_700_000_000,
    ...overrides,
  };
}

function message(id: number, overrides: Partial<Message> = {}): Message {
  return {
    id,
    peerId: 7,
    vkMessageId: id,
    direction: "in",
    senderName: "Алиса",
    body: `текст ${id}`,
    extra: null,
    media: null,
    createdAt: 1_700_000_000 + id,
    ...overrides,
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function summaryResult(text: string) {
  return {
    text,
    startMessageId: 10,
    endMessageId: 40,
    cached: false,
    truncated: false,
  };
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

function renderChat() {
  render(
    <Conversation
      peer={peer()}
      onBack={() => {}}
      onPeer={() => {}}
      onActivity={() => {}}
    />,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete window.Telegram;
  window.history.pushState({}, "", "/");
});

describe("Conversation summary", () => {
  it("posts the matching window for each summary button", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/peers/7/messages" && method === "GET") return json({ messages: [message(1)] });
      if (url === "/api/peers/7/summary" && method === "POST") {
        return json(summaryResult("Темы\n<b>не html</b>\n\nЧто просят у вас\nнет"));
      }
      throw new Error(`${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    installTelegram();
    renderChat();

    const unread = await screen.findByRole("button", { name: "Непрочитанные" });
    fireEvent.click(unread);
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/peers/7/summary",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ mode: "unread" }),
          headers: expect.objectContaining({
            Authorization: "tma query_id=test",
            "Content-Type": "application/json",
          }) as object,
        }),
      );
    });

    const summary = await screen.findByText(/не html/);
    expect(summary.className).toBe("summary");
    expect(summary.querySelector("b")).toBeNull();
    expect(summary.textContent).toContain("Темы\n<b>не html</b>");
    const thread = document.querySelector(".thread");
    expect(thread?.contains(summary)).toBe(false);
    expect(summary.compareDocumentPosition(thread as Node) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    await waitFor(() => expect(screen.getByRole("button", { name: "Последние 50" })).toHaveProperty("disabled", false));
    fireEvent.click(screen.getByRole("button", { name: "Последние 50" }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/peers/7/summary",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ mode: "last", limit: 50 }),
        }),
      );
    });

    await waitFor(() => expect(screen.getByRole("button", { name: "За сутки" })).toHaveProperty("disabled", false));
    fireEvent.click(screen.getByRole("button", { name: "За сутки" }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/peers/7/summary",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ mode: "hours", hours: 24 }),
        }),
      );
    });
  });

  it("disables all summary buttons while the request is unresolved", async () => {
    let release: (response: Response) => void = () => {};
    const pending = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/peers/7/messages" && method === "GET") return json({ messages: [] });
      if (url === "/api/peers/7/summary" && method === "POST") return pending;
      throw new Error(`${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    installTelegram();
    renderChat();

    const unread = await screen.findByRole("button", { name: "Непрочитанные" });
    const last = screen.getByRole("button", { name: "Последние 50" });
    const day = screen.getByRole("button", { name: "За сутки" });
    expect(unread).toHaveProperty("disabled", false);
    expect(last).toHaveProperty("disabled", false);
    expect(day).toHaveProperty("disabled", false);

    fireEvent.click(unread);
    await waitFor(() => {
      expect(unread).toHaveProperty("disabled", true);
      expect(last).toHaveProperty("disabled", true);
      expect(day).toHaveProperty("disabled", true);
    });
    expect(fetchMock.mock.calls.filter((call) => String(call[0]).endsWith("/summary"))).toHaveLength(1);

    fireEvent.click(last);
    fireEvent.click(day);
    expect(fetchMock.mock.calls.filter((call) => String(call[0]).endsWith("/summary"))).toHaveLength(1);

    release(json(summaryResult("Темы\nодна")));
    await waitFor(() => expect(document.querySelector(".summary")?.textContent).toBe("Темы\nодна"));
    await waitFor(() => {
      expect(unread).toHaveProperty("disabled", false);
      expect(last).toHaveProperty("disabled", false);
      expect(day).toHaveProperty("disabled", false);
    });
  });

  it("shows a summary failure in the mute notice", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/peers/7/messages" && method === "GET") return json({ messages: [message(1)] });
      if (url === "/api/peers/7/summary" && method === "POST") return json({ error: "Сводка выключена." }, 503);
      throw new Error(`${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    installTelegram();
    renderChat();

    fireEvent.click(await screen.findByRole("button", { name: "Непрочитанные" }));
    const notice = await screen.findByRole("alert");
    expect(notice.className).toBe("notice");
    expect(notice.textContent).toBe("Сводка выключена.");
    expect(document.querySelector(".summary")).toBeNull();
    await waitFor(() => expect(screen.getByRole("button", { name: "Непрочитанные" })).toHaveProperty("disabled", false));
  });
});

describe("Conversation media", () => {
  it("draws media from a ticket and does not repeat that kind in extra", async () => {
    const photo: MediaItem = { kind: "photo", ownerId: 1, id: 2, width: 40, height: 40 };
    const voice: MediaItem = { kind: "voice", ownerId: 1, id: 3, duration: 2 };
    const poll: MediaItem = {
      kind: "poll",
      ownerId: 1,
      pollId: 9,
      question: "Куда идём?",
      votes: 10,
      answers: [
        { id: 1, text: "Дом <a>", votes: 8, rate: 80 },
        { id: 2, text: "Парк", votes: 2, rate: 20 },
      ],
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/peers/7/messages" && method === "GET") {
        return json({
          messages: [
            message(1, {
              body: "старое",
              media: null,
              extra: 'фото: <a href="https://cdn.example/old.jpg">фото</a>',
            }),
            message(2, {
              body: "новое",
              media: [photo, voice, poll],
              extra: [
                'фото: <a href="https://cdn.example/new.jpg">фото</a>',
                "голос",
                "опрос",
                'стикер: <a href="https://vk.ru/sticker/1-9-512b">стикер</a>',
                "клип",
                "аудио",
                "<script>alert(1)</script>",
              ].join("\n"),
            }),
          ],
        });
      }
      if (url.startsWith("/api/polls/") && method === "GET") return json(poll);
      if (url === "/api/media/ticket" && method === "POST") {
        const body = JSON.parse(String(init?.body)) as { messageId: number; index: number };
        return json({
          url: `/media/${body.messageId}/${body.index}?ticket=t`,
          expiresAt: 1_700_000_000,
        });
      }
      if (url.startsWith("/media/") && method === "GET") {
        const headers = new Headers(init?.headers);
        if (headers.has("Authorization")) throw new Error("ticket src sent tma");
        return new Response(null, { status: 200 });
      }
      throw new Error(`${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    installTelegram();
    renderChat();

    const oldBubble = (await screen.findByText("старое")).closest("article");
    expect(oldBubble?.querySelector('a[href="https://cdn.example/old.jpg"]')).not.toBeNull();
    expect(oldBubble?.querySelector("img")).toBeNull();
    expect(oldBubble?.querySelector(".extra")?.textContent).toContain("фото");

    const fresh = (await screen.findByText("новое")).closest("article");
    await waitFor(() => {
      expect(fresh?.querySelector('img[alt="фото"]')?.getAttribute("src")).toBe("/media/2/0?ticket=t");
      expect(fresh?.querySelector("audio")?.getAttribute("src")).toBe("/media/2/1?ticket=t");
    });

    const extra = fresh?.querySelector(".extra");
    expect(extra?.innerHTML).not.toContain("cdn.example");
    expect(extra?.innerHTML).not.toContain("alert");
    expect(extra?.textContent).not.toContain("голос");
    expect(extra?.textContent).not.toContain("опрос");
    expect(extra?.textContent).not.toContain("фото");
    expect(extra?.querySelector('a[href="https://vk.ru/sticker/1-9-512b"]')).not.toBeNull();
    expect(extra?.textContent).toContain("клип");
    expect(extra?.textContent).toContain("аудио");

    const pollNode = fresh?.querySelector(".poll");
    expect(pollNode?.querySelector(".poll-question")?.textContent).toBe("Куда идём?");
    expect(pollNode?.textContent).toContain("Дом <a>");
    expect(pollNode?.textContent).toContain("8");
    expect(pollNode?.textContent).toContain("Голосов: 10");
    expect(pollNode?.querySelector("button")).toBeNull();
    expect(pollNode?.querySelector("a")).toBeNull();
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/polls/2/2",
        expect.objectContaining({
          method: "GET",
          headers: expect.objectContaining({ Authorization: "tma query_id=test" }) as object,
        }),
      );
    });

    const tickets = fetchMock.mock.calls.filter((call) => String(call[0]) === "/api/media/ticket");
    expect(tickets).toHaveLength(2);
    for (const call of tickets) {
      const init = call[1] as RequestInit;
      expect(init.method).toBe("POST");
      expect((init.headers as Record<string, string>).Authorization).toBe("tma query_id=test");
    }
    expect(tickets.map((call) => String((call[1] as RequestInit).body))).toEqual([
      JSON.stringify({ messageId: 2, index: 0 }),
      JSON.stringify({ messageId: 2, index: 1 }),
    ]);
    const pollCalls = fetchMock.mock.calls.filter((call) => String(call[0]).includes("/api/polls"));
    expect(pollCalls.map((call) => String(call[0]))).toEqual(["/api/polls/2/2"]);
    expect((pollCalls[0]?.[1] as RequestInit).method).toBe("GET");
    expect(JSON.stringify((pollCalls[0]?.[1] as RequestInit).body ?? "")).not.toContain("ownerId");
    for (const call of fetchMock.mock.calls) {
      const url = String(call[0]);
      if (!url.startsWith("/media/")) continue;
      const headers = new Headers((call[1] as RequestInit | undefined)?.headers);
      expect(headers.has("Authorization")).toBe(false);
    }
    expect(screen.getByRole("button", { name: "Непрочитанные" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Последние 50" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "За сутки" })).toBeTruthy();
  });

  it("scrolls the history to the msg row", async () => {
    window.history.pushState({}, "", "/?peer=7&msg=2");
    const seen: Element[] = [];
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) {
      seen.push(this);
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/peers/7/messages" && method === "GET") {
        return json({ messages: [message(1), message(2), message(3)] });
      }
      throw new Error(`${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    installTelegram();
    renderChat();

    const row = (await screen.findByText("текст 2")).closest("article");
    expect(row?.getAttribute("data-message-id")).toBe("2");
    await waitFor(() => expect(seen.includes(row as Element)).toBe(true));
    expect(screen.getByRole("button", { name: "Непрочитанные" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Последние 50" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "За сутки" })).toBeTruthy();
  });
});
