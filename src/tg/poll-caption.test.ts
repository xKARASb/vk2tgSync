import { describe, expect, it } from "vitest";
import { formatMessage } from "./format.js";
import { pollCaption } from "./poll-caption.js";

describe("pollCaption", () => {
  it("lists the question, each answer with its votes, and the total", () => {
    const fragment = pollCaption({
      question: "вопрос",
      votes: 10,
      answers: [
        { text: "вариант", votes: 8 },
        { text: "вариант", votes: 2 },
      ],
    });

    expect(fragment).toBe(
      ["Опрос: вопрос", "• вариант — 8", "• вариант — 2", "Голосов: 10"].join("\n"),
    );
    expect(fragment).not.toContain("<");
    expect(fragment).not.toMatch(/button|web_app|callback_data|sendPoll/i);
  });

  it("renders several distinct answers and keeps the poll total", () => {
    const fragment = pollCaption({
      question: "Куда идём?",
      votes: 4,
      answers: [
        { text: "парк", votes: 3 },
        { text: "кино", votes: 2 },
        { text: "дом", votes: 1 },
      ],
    });

    expect(fragment).toBe(
      [
        "Опрос: Куда идём?",
        "• парк — 3",
        "• кино — 2",
        "• дом — 1",
        "Голосов: 4",
      ].join("\n"),
    );
  });

  it("escapes <, > and & in the question and answers", () => {
    const fragment = pollCaption({
      question: `a & b <c> "d"`,
      votes: 5,
      answers: [
        { text: "yes <script>", votes: 3 },
        { text: "no & never >", votes: 2 },
      ],
    });

    expect(fragment).toBe(
      [
        `Опрос: a &amp; b &lt;c&gt; "d"`,
        "• yes &lt;script&gt; — 3",
        "• no &amp; never &gt; — 2",
        "Голосов: 5",
      ].join("\n"),
    );
    expect(fragment).not.toContain("<");
    expect(fragment).not.toContain(">");
    expect(fragment).not.toMatch(/&(?!(?:amp|lt|gt);)/);
    expect(fragment).not.toMatch(/<button|web_app|callback_data|sendPoll/i);
  });

  it("does not throw when the question is empty", () => {
    const input = {
      question: "",
      votes: 3,
      answers: [{ text: "да", votes: 3 }],
    };

    expect(() => pollCaption(input)).not.toThrow();
    expect(pollCaption(input)).toBe(["Опрос: ", "• да — 3", "Голосов: 3"].join("\n"));
  });

  it("is ready HTML and is not escaped again by formatMessage", () => {
    const fragment = pollCaption({
      question: "a < b & c",
      votes: 1,
      answers: [{ text: "x & y", votes: 1 }],
    });
    const message = formatMessage({
      peerId: 1,
      title: "Chat",
      senderName: "Ann",
      text: "",
      attachments: [fragment],
    });

    expect(message.parse_mode).toBe("HTML");
    expect(message.text).toContain("Опрос: a &lt; b &amp; c");
    expect(message.text).toContain("• x &amp; y — 1");
    expect(message.text).toContain("Голосов: 1");
    expect(message.text).not.toContain("&amp;lt;");
    expect(message.text).not.toContain("&amp;amp;");
  });
});
