import { describe, expect, it, vi } from "vitest";
import { formatMessage } from "../tg/format.js";
import { summarizeAttachments } from "./attachments.js";

function photo(sizes: unknown): { type: "photo"; photo: { sizes: unknown } } {
  return { type: "photo", photo: { sizes } };
}

describe("summarizeAttachments", () => {
  it("ends with the conversation link and keeps it out of the media lines", () => {
    const summary = summarizeAttachments(undefined, 2_000_000_004);

    expect(summary.fragments).toEqual([]);
    expect(summary.original).toBe(
      '<a href="https://web.vk.me/convo/2000000004">оригинал</a>',
    );
  });

  it("uses a negative peer id in the conversation link", () => {
    expect(summarizeAttachments(null, -15).original).toBe(
      '<a href="https://web.vk.me/convo/-15">оригинал</a>',
    );
  });

  it("picks the photo size with the largest area, including type base", () => {
    const summary = summarizeAttachments(
      [
        photo([
          { type: "s", url: "https://cdn.example/s.jpg", width: 75, height: 50 },
          { type: "w", url: "https://cdn.example/w.jpg", width: 800, height: 600 },
          { type: "base", url: "https://cdn.example/base.jpg?size=1&crop=2", width: 1280, height: 720 },
        ]),
      ],
      42,
    );

    expect(summary.fragments).toEqual([
      'фото: <a href="https://cdn.example/base.jpg?size=1&amp;crop=2">фото</a>',
    ]);
  });

  it("uses the letter order when photo sizes have no dimensions", () => {
    const summary = summarizeAttachments(
      [
        photo([
          { type: "s", url: "https://cdn.example/s.jpg" },
          { type: "x", url: "https://cdn.example/x.jpg" },
          { type: "base", url: "https://cdn.example/base.jpg" },
          { type: "m", url: "https://cdn.example/m.jpg" },
        ]),
      ],
      1,
    );

    expect(summary.fragments).toEqual([
      'фото: <a href="https://cdn.example/x.jpg">фото</a>',
    ]);
  });

  it("does not throw on an unknown photo size type and still uses its url", () => {
    const sizes = [
      { type: "not-a-letter", url: "https://cdn.example/unknown.jpg" },
      { type: { unexpected: true }, url: "https://cdn.example/object.jpg" },
      { type: "base", url: "https://cdn.example/base.jpg" },
    ];

    expect(() => summarizeAttachments([photo(sizes)], 1)).not.toThrow();
    expect(summarizeAttachments([photo(sizes)], 1).fragments).toEqual([
      'фото: <a href="https://cdn.example/unknown.jpg">фото</a>',
    ]);
  });

  it("keeps an unknown size when it is the only one with a url and dimensions", () => {
    const summary = summarizeAttachments(
      [
        photo([
          { type: "s", width: 10, height: 10 },
          { type: "weird", url: "https://cdn.example/weird.jpg", width: 400, height: 300 },
        ]),
      ],
      1,
    );

    expect(summary.fragments[0]).toContain("https://cdn.example/weird.jpg");
  });

  it("says фото when a photo has no url", () => {
    expect(
      summarizeAttachments([photo([{ type: "w", width: 100, height: 100 }])], 1).fragments,
    ).toEqual(["фото"]);
  });

  it("links the largest sticker image from images or images_with_background", () => {
    const summary = summarizeAttachments(
      [
        {
          type: "sticker",
          sticker: {
            sticker_id: 123,
            product_id: 1,
            images: [
              { url: "https://cdn.example/64.png", width: 64, height: 64 },
              { url: "https://cdn.example/128.png", width: 128, height: 128 },
            ],
            images_with_background: [
              { url: "https://cdn.example/bg.png", width: 512, height: 512 },
            ],
          },
        },
      ],
      7,
    );

    expect(summary.fragments).toEqual([
      'стикер: <a href="https://cdn.example/bg.png">стикер</a>',
    ]);
    expect(JSON.stringify(summary)).not.toContain("vk.com/sticker");
    expect(JSON.stringify(summary)).not.toContain("512b");
  });

  it("uses images when they are the only list with a url", () => {
    const summary = summarizeAttachments(
      [
        {
          type: "sticker",
          sticker: {
            images: [{ url: "https://cdn.example/only.png", width: 128, height: 128 }],
            images_with_background: [{ width: 512, height: 512 }],
          },
        },
      ],
      1,
    );

    expect(summary.fragments[0]).toContain("https://cdn.example/only.png");
  });

  it("falls back to images_with_background when images have no url", () => {
    const summary = summarizeAttachments(
      [
        {
          type: "sticker",
          sticker: {
            images: [{ width: 64, height: 64 }],
            images_with_background: [
              { url: "https://cdn.example/small.png", width: 64, height: 64 },
              { url: "https://cdn.example/large.png", width: 256, height: 256 },
            ],
          },
        },
      ],
      1,
    );

    expect(summary.fragments[0]).toContain("https://cdn.example/large.png");
  });

  it("says стикер and does not build the old sticker url", () => {
    const summary = summarizeAttachments(
      [{ type: "sticker", sticker: { sticker_id: 123, product_id: 1, images: [] } }],
      1,
    );

    expect(summary.fragments).toEqual(["стикер"]);
    expect(JSON.stringify(summary)).not.toContain("sticker/1-");
  });

  it("uses the last unsized images url before images_with_background", () => {
    const summary = summarizeAttachments(
      [
        {
          type: "sticker",
          sticker: {
            images: [
              { url: "https://cdn.example/a.png" },
              { url: "https://cdn.example/b.png" },
            ],
            images_with_background: [{ url: "https://cdn.example/bg.png" }],
          },
        },
      ],
      1,
    );

    expect(summary.fragments[0]).toContain("https://cdn.example/b.png");
    expect(summary.fragments[0]).not.toContain("bg.png");
  });

  it("puts the document title and url in one fragment and does not download it", () => {
    const fetchMock = vi.fn(() => {
      throw new Error("network");
    });
    vi.stubGlobal("fetch", fetchMock);

    try {
      const summary = summarizeAttachments(
        [
          {
            type: "doc",
            doc: {
              title: "notes <1>.txt",
              url: "https://vk.com/doc2_1?hash=a&dl=1",
              size: 40,
            },
          },
        ],
        9,
      );

      expect(fetchMock).not.toHaveBeenCalled();
      expect(summary.fragments).toEqual([
        'файл: <a href="https://vk.com/doc2_1?hash=a&amp;dl=1">notes &lt;1&gt;.txt</a>',
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps a document title when the url is missing", () => {
    expect(
      summarizeAttachments([{ type: "doc", doc: { title: "a & b" } }], 1).fragments,
    ).toEqual(["файл: a &amp; b"]);
  });

  it("says файл when a document has neither title nor url", () => {
    expect(summarizeAttachments([{ type: "doc", doc: { id: 1 } }], 1).fragments).toEqual([
      "файл",
    ]);
  });

  it("uses one Russian word for video, voice, audio and poll, without their urls", () => {
    const summary = summarizeAttachments(
      [
        { type: "video", video: { player: "https://vk.com/video1_2" } },
        { type: "audio_message", audio_message: { link_mp3: "https://cdn.example/v.mp3" } },
        { type: "audio", audio: { url: "https://cdn.example/a.mp3" } },
        { type: "poll", poll: { question: "yes?" } },
      ],
      3,
    );

    expect(summary.fragments).toEqual(["видео", "голос", "аудио", "опрос"]);
    expect(summary.fragments.join("\n")).not.toContain("https://");
  });

  it("uses one word for an unknown type", () => {
    expect(summarizeAttachments([{ type: "carousel", carousel: { id: 1 } }], 1).fragments).toEqual([
      "вложение",
    ]);
  });

  it("reads a long-poll id without a url as the type word", () => {
    const attachments = {
      attach1_type: "photo",
      attach1: "123456_417336473",
      attach2_type: "doc",
      attach2: "1_2",
      reply: '{"conversation_message_id":4}',
      fwd: "0_0",
    };
    const snapshot = structuredClone(attachments);

    expect(summarizeAttachments(attachments, 123456).fragments).toEqual(["фото", "файл"]);
    expect(attachments).toEqual(snapshot);
  });

  it("treats a long-poll audiomsg doc as голос", () => {
    expect(
      summarizeAttachments(
        { attach1_type: "doc", attach1: "1_2", attach1_kind: "audiomsg" },
        1,
      ).fragments,
    ).toEqual(["голос"]);
  });

  it("prefers the nested long-poll JSON over id-only keys", () => {
    const summary = summarizeAttachments(
      {
        attach1_type: "photo",
        attach1: "1_2",
        attach2_type: "sticker",
        attach2: "9",
        attachments: JSON.stringify([
          photo([
            { type: "base", url: "https://cdn.example/live.jpg", width: 100, height: 80 },
          ]),
        ]),
      },
      5,
    );

    expect(summary.fragments).toEqual([
      'фото: <a href="https://cdn.example/live.jpg">фото</a>',
    ]);
  });

  it("accepts a parsed nested attachments array", () => {
    const summary = summarizeAttachments(
      {
        attachments: [
          { type: "sticker", sticker: { sticker_id: 4 } },
          { type: "wall", wall: { id: 1 } },
        ],
      },
      5,
    );

    expect(summary.fragments).toEqual(["стикер", "запись"]);
  });

  it("falls back to attach types when the nested JSON is broken", () => {
    expect(
      summarizeAttachments(
        { attach1_type: "video", attach1: "1_2", attachments: "{not json" },
        1,
      ).fragments,
    ).toEqual(["видео"]);
  });

  it("keeps at most 10 media fragments", () => {
    const items = Array.from({ length: 12 }, (_, index) => ({
      type: "photo",
      photo: {
        sizes: [{ type: "base", url: `https://cdn.example/${index}.jpg`, width: 10, height: 10 }],
      },
    }));

    const summary = summarizeAttachments(items, 8);

    expect(summary.fragments).toHaveLength(10);
    expect(summary.fragments[0]).toContain("https://cdn.example/0.jpg");
    expect(summary.fragments[9]).toContain("https://cdn.example/9.jpg");
    expect(summary.fragments.join("\n")).not.toContain("https://cdn.example/10.jpg");
    expect(summary.original).toContain("https://web.vk.me/convo/8");
  });

  it("does not throw on garbage", () => {
    const inputs: unknown[] = [
      null,
      undefined,
      1,
      "nope",
      { attach1_type: 5 },
      { foo: "bar" },
      [{ type: 1 }, "photo", null],
      { attachments: 5, reply: "{}" },
    ];

    for (const input of inputs) {
      expect(() => summarizeAttachments(input, 1)).not.toThrow();
      expect(summarizeAttachments(input, 1).original).toContain("https://web.vk.me/convo/1");
    }
  });

  it("passes media lines to the telegram formatter without a second original link", () => {
    const summary = summarizeAttachments(
      [photo([{ type: "base", url: "https://cdn.example/p.jpg?x=1&y=2", width: 20, height: 20 }])],
      10,
    );
    const message = formatMessage({
      peerId: 10,
      title: "Название чата",
      senderName: "Имя",
      text: "",
      attachments: summary.fragments,
    });

    expect(message.text.match(/оригинал/g)).toHaveLength(1);
    expect(message.text).toContain(summary.fragments[0]);
    expect(message.text).toContain('href="https://cdn.example/p.jpg?x=1&amp;y=2"');
    expect(message.text).not.toContain("&amp;amp;");
    expect(message.text.endsWith(summary.original)).toBe(true);
  });
});
