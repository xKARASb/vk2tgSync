import { describe, expect, it } from "vitest";
import { escapeHtml, formatMessage } from "./format.js";

function assertTagsIntact(html: string): void {
  expect(html).not.toMatch(/<[^>]*$/);
  const withoutTags = html.replace(/<[^>]*>/g, "");
  expect(withoutTags).not.toContain("<");
  expect(withoutTags).not.toContain(">");
  expect(withoutTags).not.toMatch(/&(?!(?:amp|lt|gt);)/);
  expect(html.startsWith("<b>")).toBe(true);
  expect(html.endsWith("</a>")).toBe(true);
  expect(html).toContain("</b>");
}

describe("escapeHtml", () => {
  it("escapes &, < and >", () => {
    expect(escapeHtml(`a & b <c> "d"`)).toBe(`a &amp; b &lt;c&gt; "d"`);
  });
});

describe("formatMessage", () => {
  it("builds a bold title, sender, text, attachments and the original link", () => {
    const message = formatMessage({
      peerId: 10,
      title: "Название чата",
      senderName: "Имя отправителя",
      text: "текст",
      attachments: ["фото: https://cdn.example/p.jpg", "стикер", "файл: notes.txt"],
    });

    expect(message.parse_mode).toBe("HTML");
    expect(message.text).toBe(
      [
        "<b>Название чата</b>",
        "Имя отправителя:",
        "текст",
        "",
        "фото: https://cdn.example/p.jpg",
        "стикер",
        "файл: notes.txt",
        '<a href="https://web.vk.me/convo/10">оригинал</a>',
      ].join("\n"),
    );
  });

  it("escapes <, > and & in the title, sender and text", () => {
    const message = formatMessage({
      peerId: 42,
      title: "A & B <C>",
      senderName: "Tom & Jerry <script>",
      text: "1 < 2 & 3 > 1",
    });

    expect(message.parse_mode).toBe("HTML");
    expect(message.text).toBe(
      [
        "<b>A &amp; B &lt;C&gt;</b>",
        "Tom &amp; Jerry &lt;script&gt;:",
        "1 &lt; 2 &amp; 3 &gt; 1",
        "",
        '<a href="https://web.vk.me/convo/42">оригинал</a>',
      ].join("\n"),
    );
    assertTagsIntact(message.text);
  });

  it("sends empty text when an attachment is present", () => {
    const fragment = 'фото: <a href="https://cdn.example/p.jpg?x=1&amp;y=2">p.jpg</a>';
    const message = formatMessage({
      peerId: 7,
      title: "Friends",
      senderName: "Anna",
      text: "",
      attachments: [fragment],
    });

    expect(message.parse_mode).toBe("HTML");
    expect(message.text).toBe(
      [
        "<b>Friends</b>",
        "Anna:",
        "",
        fragment,
        '<a href="https://web.vk.me/convo/7">оригинал</a>',
      ].join("\n"),
    );
    expect(message.text).toContain(fragment);
    expect(message.text).not.toContain("&amp;amp;");
  });

  it("caps the body at 3500 characters before escaping", () => {
    const message = formatMessage({
      peerId: 1,
      title: "Chat",
      senderName: "Ann",
      text: "a".repeat(3501),
    });

    const lines = message.text.split("\n");
    expect(lines[2]).toBe("a".repeat(3500));
    expect(message.text).not.toContain("a".repeat(3501));
    expect(message.text.length).toBeLessThanOrEqual(4000);
    expect(message.parse_mode).toBe("HTML");
  });

  it("drops a fragment that would be cut in the middle of a tag", () => {
    const huge = `<a href="https://example.com/${"x".repeat(5000)}">фото</a>`;
    const message = formatMessage({
      peerId: 1,
      title: "Chat",
      senderName: "Ann",
      text: "hi",
      attachments: ["стикер", huge],
    });

    expect(message.text).toContain("стикер");
    expect(message.text).not.toContain("фото</a>");
    expect(message.text).not.toContain("<a href=\"https://example.com/");
    expect(message.text.length).toBeLessThanOrEqual(4000);
    expect(message.text).toContain('<a href="https://web.vk.me/convo/1">оригинал</a>');
    assertTagsIntact(message.text);
  });

  it("shrinks an escaped body so tags and entities stay whole under 4000", () => {
    const message = formatMessage({
      peerId: -15,
      title: "A & B",
      senderName: "C < D",
      text: "&<>".repeat(2000),
      attachments: ["<b>фото</b>"],
    });

    expect(message.text.length).toBeLessThanOrEqual(4000);
    expect(message.text).toContain("<b>A &amp; B</b>");
    expect(message.text).toContain("C &lt; D:");
    expect(message.text).not.toContain("<b>фото</b>");
    expect(message.text).toContain('<a href="https://web.vk.me/convo/-15">оригинал</a>');
    assertTagsIntact(message.text);
  });
});
