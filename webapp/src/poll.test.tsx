import { cleanup, render } from "@testing-library/react";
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
  answerIds: [2],
  answers: [
    { id: 1, text: "Дом <a>", votes: 8, rate: 80 },
    { id: 2, text: "Парк & лес", votes: 2, rate: 20.5 },
  ],
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Poll", () => {
  it("shows the question, options, and counts without a vote request", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { container } = render(<Poll poll={POLL} />);

    const poll = container.querySelector(".poll");
    expect(poll?.querySelector(".poll-question")?.textContent).toBe("Куда идём?");
    const options = [...(poll?.querySelectorAll(".poll-option") ?? [])];
    expect(options.map((option) => option.querySelector(".poll-option-text")?.textContent)).toEqual([
      "Дом <a>",
      "Парк & лес",
    ]);
    expect(options.map((option) => option.querySelector(".poll-votes")?.textContent)).toEqual(["8", "2"]);
    expect(poll?.querySelector(".poll-total")?.textContent).toBe("Голосов: 10");
    expect(poll?.querySelector("button")).toBeNull();
    expect(poll?.querySelector("a")).toBeNull();
    expect(poll?.innerHTML).not.toContain("<a>");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not throw when the question and the answers are missing", () => {
    const { container } = render(<Poll poll={{ kind: "poll", ownerId: 1, pollId: 2 }} />);
    expect(container.querySelector(".poll")).not.toBeNull();
    expect(container.querySelector(".poll-question")).toBeNull();
    expect(container.querySelector(".poll-option")).toBeNull();
    expect(container.querySelector("button")).toBeNull();
  });
});
