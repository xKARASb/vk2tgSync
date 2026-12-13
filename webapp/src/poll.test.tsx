import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Poll } from "./poll";
import type { PollMedia } from "./types";

const POLL: PollMedia = {
  kind: "poll",
  ownerId: 4242,
  pollId: 15,
  question: "Куда идём?",
  anonymous: true,
  multiple: false,
  closed: false,
  canVote: true,
  disableUnvote: false,
  isBoard: false,
  votes: 10,
  answerIds: [],
  answers: [
    { id: 1, text: "Дом <a>", votes: 8, rate: 80 },
    { id: 2, text: "Парк & лес", votes: 2, rate: 20.5 },
  ],
};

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

function voteBody(call: unknown[]): { messageId?: number; index?: number; answerIds?: number[]; ownerId?: number } {
  const init = call[1] as RequestInit;
  return JSON.parse(String(init.body)) as { messageId?: number; index?: number; answerIds?: number[]; ownerId?: number };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete window.Telegram;
});

describe("Poll", () => {
  it("loads the snapshot and posts the chosen option", async () => {
    const voted: PollMedia = {
      ...POLL,
      votes: 11,
      answerIds: [1],
      answers: [
        { id: 1, text: "Дом <a>", votes: 9, rate: 81 },
        { id: 2, text: "Парк & лес", votes: 2, rate: 19 },
      ],
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/polls/9/0" && method === "GET") return json(POLL);
      if (url === "/api/polls/vote" && method === "POST") return json(voted);
      throw new Error(`${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    installTelegram();

    const { container } = render(<Poll poll={POLL} messageId={9} index={0} />);
    expect(container.querySelector(".poll-question")?.textContent).toBe("Куда идём?");
    expect(container.innerHTML).not.toContain("<a>");

    const choice = await screen.findByRole("button", { name: /Дом/ });
    await waitFor(() => expect(choice).toHaveProperty("disabled", false));
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/polls/9/0",
      expect.objectContaining({
        method: "GET",
        headers: expect.objectContaining({ Authorization: "tma query_id=test" }) as object,
      }),
    );
    const getInit = fetchMock.mock.calls.find((call) => String(call[0]) === "/api/polls/9/0")?.[1] as RequestInit;
    expect(getInit.body).toBeUndefined();

    fireEvent.click(choice);
    await waitFor(() => expect(container.querySelector(".poll-total")?.textContent).toBe("Голосов: 11"));
    expect(container.querySelector(".poll-option-text")?.textContent).toBe("Дом <a>");
    expect(container.querySelectorAll(".poll-votes")[0]?.textContent).toBe("9");
    expect(choice.getAttribute("aria-pressed")).toBe("true");

    const posts = fetchMock.mock.calls.filter((call) => String(call[0]) === "/api/polls/vote");
    expect(posts).toHaveLength(1);
    const init = posts[0]?.[1] as RequestInit;
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe("tma query_id=test");
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    expect(voteBody(posts[0] ?? [])).toEqual({ messageId: 9, index: 0, answerIds: [1] });
    expect(JSON.stringify(init.body)).not.toContain("ownerId");
    expect(JSON.stringify(init.body)).not.toContain("4242");
  });

  it("posts both options when a second choice is added", async () => {
    const open: PollMedia = { ...POLL, multiple: true, answerIds: [] };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/polls/9/0" && method === "GET") return json(open);
      if (url === "/api/polls/vote" && method === "POST") {
        const body = JSON.parse(String(init?.body)) as { answerIds: number[] };
        return json({
          ...open,
          votes: 10 + body.answerIds.length,
          answerIds: body.answerIds,
        });
      }
      throw new Error(`${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    installTelegram();
    render(<Poll poll={open} messageId={9} index={0} />);

    const first = await screen.findByRole("button", { name: /Дом/ });
    const second = screen.getByRole("button", { name: /Парк/ });
    await waitFor(() => expect(first).toHaveProperty("disabled", false));

    fireEvent.click(first);
    await waitFor(() => expect(first.getAttribute("aria-pressed")).toBe("true"));
    await waitFor(() => expect(first).toHaveProperty("disabled", false));

    fireEvent.click(second);
    await waitFor(() => expect(second.getAttribute("aria-pressed")).toBe("true"));

    const posts = fetchMock.mock.calls.filter((call) => String(call[0]) === "/api/polls/vote");
    expect(posts.map((call) => voteBody(call))).toEqual([
      { messageId: 9, index: 0, answerIds: [1] },
      { messageId: 9, index: 0, answerIds: [1, 2] },
    ]);
    expect(posts.every((call) => !JSON.stringify((call[1] as RequestInit).body).includes("ownerId"))).toBe(true);
    expect(screen.getByText("Голосов: 12")).toBeTruthy();
    expect(first.getAttribute("aria-pressed")).toBe("true");
  });

  it("disables every option while the vote request is in flight", async () => {
    let release: (response: Response) => void = () => {};
    const pending = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/polls/9/0" && method === "GET") return json(POLL);
      if (url === "/api/polls/vote" && method === "POST") return pending;
      throw new Error(`${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    installTelegram();
    render(<Poll poll={POLL} messageId={9} index={0} />);

    const first = await screen.findByRole("button", { name: /Дом/ });
    const second = screen.getByRole("button", { name: /Парк/ });
    await waitFor(() => expect(first).toHaveProperty("disabled", false));
    expect(second).toHaveProperty("disabled", false);

    fireEvent.click(first);
    await waitFor(() => {
      expect(first).toHaveProperty("disabled", true);
      expect(second).toHaveProperty("disabled", true);
    });
    fireEvent.click(second);
    fireEvent.click(first);
    expect(fetchMock.mock.calls.filter((call) => String(call[0]) === "/api/polls/vote")).toHaveLength(1);
    expect(voteBody(fetchMock.mock.calls.find((call) => String(call[0]) === "/api/polls/vote") ?? [])).toEqual({
      messageId: 9,
      index: 0,
      answerIds: [1],
    });

    release(json({ ...POLL, votes: 11, answerIds: [1] }));
    await waitFor(() => expect(first).toHaveProperty("disabled", false));
    expect(second).toHaveProperty("disabled", false);
    expect(screen.getByText("Голосов: 11")).toBeTruthy();
  });

  it("renders no buttons when the poll is closed or cannot be voted", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/polls/9/0" && method === "GET") return json({ ...POLL, closed: true });
      if (url === "/api/polls/9/1" && method === "GET") return json({ ...POLL, closed: false, canVote: false });
      throw new Error(`${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    installTelegram();

    const closed = render(<Poll poll={{ ...POLL, closed: true }} messageId={9} index={0} />);
    expect(closed.container.querySelector(".poll-question")?.textContent).toBe("Куда идём?");
    expect(closed.container.querySelector(".poll-total")?.textContent).toBe("Голосов: 10");
    expect(closed.container.querySelector("button")).toBeNull();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(closed.container.querySelector("button")).toBeNull();
    expect(fetchMock.mock.calls.some((call) => String(call[0]) === "/api/polls/vote")).toBe(false);
    closed.unmount();

    const blocked = render(<Poll poll={{ ...POLL, closed: false, canVote: false }} messageId={9} index={1} />);
    expect(blocked.container.querySelector("button")).toBeNull();
    await waitFor(() => expect(String(fetchMock.mock.calls.at(-1)?.[0])).toBe("/api/polls/9/1"));
    expect(blocked.container.querySelector("button")).toBeNull();
  });

  it("does not throw when the question and the answers are missing", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ kind: "poll", ownerId: 1, pollId: 2 })));
    installTelegram();
    const { container } = render(<Poll poll={{ kind: "poll", ownerId: 1, pollId: 2 }} messageId={3} index={0} />);
    expect(container.querySelector(".poll")).not.toBeNull();
    expect(container.querySelector(".poll-question")).toBeNull();
    expect(container.querySelector(".poll-option")).toBeNull();
    expect(container.querySelector("button")).toBeNull();
    await waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/polls/3/0", expect.anything()));
  });
});
