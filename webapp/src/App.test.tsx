import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { MESSAGE_PAGE_SIZE } from "./api";
import type { Message, Peer } from "./types";

function peer(overrides: Partial<Peer> = {}): Peer {
  return {
    peerId: 1,
    title: "Алиса",
    kind: "user",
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
    peerId: 1,
    vkMessageId: id,
    direction: id % 2 === 0 ? "out" : "in",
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

function installTelegram(startParam?: string) {
  window.Telegram = {
    WebApp: {
      initData: "query_id=test",
      initDataUnsafe: { start_param: startParam },
      themeParams: {
        bg_color: "#1c1c1e",
        text_color: "#ffffff",
        hint_color: "#98989d",
        button_color: "#2ea6ff",
        button_text_color: "#ffffff",
        secondary_bg_color: "#2c2c2e",
        header_bg_color: "#1c1c1e",
      },
      ready: vi.fn(),
      expand: vi.fn(),
      onEvent: vi.fn(),
      offEvent: vi.fn(),
      setHeaderColor: vi.fn(),
      setBackgroundColor: vi.fn(),
    },
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete window.Telegram;
  window.history.pushState({}, "", "/");
});

describe("App", () => {
  it("filters chats by title on the client", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/peers") {
        return json({
          peers: [
            peer({ peerId: 1, title: "Алиса", lastAt: 200, lastText: "давно" }),
            peer({ peerId: 2, title: "Борис", lastAt: 100, lastText: "позже" }),
          ],
        });
      }
      throw new Error(url);
    });
    vi.stubGlobal("fetch", fetchMock);
    installTelegram();

    render(<App />);

    expect(await screen.findByRole("button", { name: /Алиса/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Борис/ })).toBeTruthy();
    expect(window.Telegram?.WebApp.ready).toHaveBeenCalledTimes(1);
    expect(window.Telegram?.WebApp.expand).toHaveBeenCalledTimes(1);
    expect(document.documentElement.style.getPropertyValue("--tg-theme-button-color")).toBe("#2ea6ff");

    const callsBefore = fetchMock.mock.calls.length;
    fireEvent.change(screen.getByRole("searchbox", { name: "Поиск по названию" }), {
      target: { value: "бор" },
    });

    expect(screen.queryByRole("button", { name: /Алиса/ })).toBeNull();
    expect(screen.getByRole("button", { name: /Борис/ })).toBeTruthy();
    expect(fetchMock.mock.calls.length).toBe(callsBefore);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/peers",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "tma query_id=test" }) as object,
      }),
    );
  });

  it("requests the previous page with before", async () => {
    const latest = Array.from({ length: MESSAGE_PAGE_SIZE }, (_, index) => message(index + 41));
    const older = [message(1), message(2)];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/peers") return json({ peers: [peer()] });
      if (url === "/api/peers/1/messages") return json({ messages: latest });
      if (url === "/api/peers/1/messages?before=41") return json({ messages: older });
      throw new Error(url);
    });
    vi.stubGlobal("fetch", fetchMock);
    installTelegram();

    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: /Алиса/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Раньше" }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/peers/1/messages?before=41",
        expect.objectContaining({
          headers: expect.objectContaining({ Authorization: "tma query_id=test" }) as object,
        }),
      );
    });
    expect(await screen.findByText("текст 1")).toBeTruthy();
    expect(screen.getByText("текст 80")).toBeTruthy();
  });

  it("disables send while the request is in flight", async () => {
    let release: (response: Response) => void = () => {};
    const pending = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/peers") return json({ peers: [peer()] });
      if (url === "/api/peers/1/messages" && method === "GET") return json({ messages: [message(1)] });
      if (url === "/api/peers/1/messages" && method === "POST") return pending;
      throw new Error(`${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    installTelegram();

    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: /Алиса/ }));
    const field = await screen.findByRole("textbox", { name: "Сообщение" });
    const send = screen.getByRole("button", { name: "Отправить" });
    expect(send).toHaveProperty("disabled", true);

    fireEvent.change(field, { target: { value: "привет" } });
    expect(send).toHaveProperty("disabled", false);
    fireEvent.click(send);

    await waitFor(() => expect(send).toHaveProperty("disabled", true));
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/peers/1/messages",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ text: "привет" }),
        headers: expect.objectContaining({
          Authorization: "tma query_id=test",
          "Content-Type": "application/json",
        }) as object,
      }),
    );
    fireEvent.click(send);
    expect(fetchMock.mock.calls.filter((call) => call[1]?.method === "POST")).toHaveLength(1);

    release(json({ ...message(2), direction: "out", body: "привет" }));
    expect(await screen.findByText("привет")).toBeTruthy();
    await waitFor(() => expect(field).toHaveProperty("value", ""));
  });

  it("opens a peer from the query and from start_param", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/peers") {
        return json({
          peers: [peer({ peerId: 1, title: "Алиса" }), peer({ peerId: 2, title: "Борис" })],
        });
      }
      if (url === "/api/peers/1/messages" || url === "/api/peers/2/messages") {
        return json({ messages: [] });
      }
      throw new Error(url);
    });
    vi.stubGlobal("fetch", fetchMock);

    window.history.pushState({}, "", "/?peer=2");
    installTelegram("p1");
    const first = render(<App />);
    expect(await screen.findByRole("heading", { name: "Борис" })).toBeTruthy();
    first.unmount();

    window.history.pushState({}, "", "/");
    installTelegram("p1");
    render(<App />);
    expect(await screen.findByRole("heading", { name: "Алиса" })).toBeTruthy();
  });

  it("stays on the list when the peer is missing or excluded", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        json({
          peers: [peer({ peerId: 5, title: "Скрытый", excluded: true }), peer({ title: "Алиса" })],
        }),
      ),
    );
    window.history.pushState({}, "", "/?peer=5");
    installTelegram();

    render(<App />);

    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "Чат не найден");
    expect(screen.getByRole("searchbox", { name: "Поиск по названию" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Скрытый/ })).toBeNull();
    expect(screen.getByRole("button", { name: /Алиса/ })).toBeTruthy();
  });
});
