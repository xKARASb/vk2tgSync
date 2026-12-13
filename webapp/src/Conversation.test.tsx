import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Conversation } from "./Conversation";
import type { Message, Peer } from "./types";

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
