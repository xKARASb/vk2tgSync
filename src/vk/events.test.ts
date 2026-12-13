import { describe, expect, it } from "vitest";
import { parseVkEvent } from "./events.js";

const officialAttachments = {
  attach1_type: "photo",
  attach1: "123456_417336473",
};

describe("event 4 official layout", () => {
  it("parses the documented new-message row", () => {
    const event = [
      4,
      2105994,
      561,
      123456,
      1496404246,
      "hello",
      { title: "..." },
      officialAttachments,
    ];

    expect(parseVkEvent(event)).toEqual({
      peerId: 123456,
      vkMessageId: 2105994,
      outgoing: false,
      deleted: false,
      service: false,
      sentAt: 1496404246,
      text: "hello",
      senderVkId: 123456,
      attachments: officialAttachments,
      titleHint: "...",
    });
    expect(parseVkEvent(event)?.attachments).toBe(officialAttachments);
  });

  it("reads from, random_id and a chat title, and decodes the text", () => {
    const attachments = { attach1_type: "doc", attach1: "1_2" };
    expect(
      parseVkEvent(
        [
          4,
          15,
          2,
          2_000_000_003,
          1_700_000_000,
          "a<br>b &lt;c&gt; &amp; &quot;d&quot;",
          { from: "42", title: "Чат" },
          attachments,
          777,
        ],
        { selfId: 7 },
      ),
    ).toEqual({
      peerId: 2_000_000_003,
      vkMessageId: 15,
      outgoing: true,
      deleted: false,
      service: false,
      sentAt: 1_700_000_000,
      text: "a\nb <c> & \"d\"",
      senderVkId: 42,
      randomId: 777,
      attachments,
      titleHint: "Чат",
    });
  });

  it("uses selfId for an outgoing message with no from", () => {
    expect(
      parseVkEvent([4, 16, 2, 555, 1_700_000_001, "me", {}, {}, 9], { selfId: 100 }),
    ).toMatchObject({ outgoing: true, senderVkId: 100, randomId: 9, peerId: 555 });
  });

  it("does not invent a sender for an outgoing message without selfId", () => {
    expect(parseVkEvent([4, 16, 2, 555, 1, "me", {}])).toEqual({
      peerId: 555,
      vkMessageId: 16,
      outgoing: true,
      deleted: false,
      service: false,
      sentAt: 1,
      text: "me",
    });
  });

  it("leaves the sender unknown on an incoming chat with no from", () => {
    const parsed = parseVkEvent([4, 17, 0, 2_000_000_001, 1, "x", {}]);
    expect(parsed?.senderVkId).toBeUndefined();
    expect(parsed?.outgoing).toBe(false);
  });

  it("leaves the sender unknown on an incoming community with no from", () => {
    expect(parseVkEvent([4, 40, 0, -123, 1, "hi", {}])?.senderVkId).toBeUndefined();
  });

  it("marks deleted for bit 128 and bit 131072", () => {
    expect(parseVkEvent([4, 18, 128, 10, 1, "gone", {}])).toMatchObject({
      deleted: true,
      outgoing: false,
    });
    expect(parseVkEvent([4, 19, 131072, 10, 1, "gone", {}])).toMatchObject({
      deleted: true,
      outgoing: false,
    });
    expect(parseVkEvent([4, 20, 128 | 131072 | 2, 10, 1, "both", {}])).toMatchObject({
      deleted: true,
      outgoing: true,
    });
  });

  it("marks source_act as a service message and still returns the text", () => {
    expect(
      parseVkEvent([
        4,
        21,
        0,
        2_000_000_001,
        1,
        "Сообщение не поддерживается",
        { source_act: "chat_invite_user", source_mid: "5", from: "5" },
      ]),
    ).toMatchObject({
      service: true,
      senderVkId: 5,
      text: "Сообщение не поддерживается",
      peerId: 2_000_000_001,
    });
  });

  it("parses a row that ends at the text", () => {
    expect(parseVkEvent([4, 22, 0, 8, 1, ""])).toEqual({
      peerId: 8,
      vkMessageId: 22,
      outgoing: false,
      deleted: false,
      service: false,
      sentAt: 1,
      text: "",
      senderVkId: 8,
    });
  });

  it("keeps a negative from id", () => {
    expect(
      parseVkEvent([4, 23, 0, 2_000_000_001, 1, "g", { from: "-50" }])?.senderVkId,
    ).toBe(-50);
  });
});

describe("event 4 legacy seven fields", () => {
  it("treats two trailing strings as title and text", () => {
    expect(
      parseVkEvent([4, 31, 1, 2_000_000_001, 1_628_484_674, "School chat", "hello<br>there"]),
    ).toEqual({
      peerId: 2_000_000_001,
      vkMessageId: 31,
      outgoing: false,
      deleted: false,
      service: false,
      sentAt: 1_628_484_674,
      text: "hello\nthere",
      titleHint: "School chat",
    });
  });

  it("ignores a later attachments object when the title and text are strings", () => {
    const parsed = parseVkEvent([
      4,
      1,
      0,
      9,
      1,
      "Title",
      "body",
      { attach1_type: "photo", attach1: "1_1" },
    ]);
    expect(parsed).toEqual({
      peerId: 9,
      vkMessageId: 1,
      outgoing: false,
      deleted: false,
      service: false,
      sentAt: 1,
      text: "body",
      senderVkId: 9,
      titleHint: "Title",
    });
  });

  it("uses selfId when the legacy row is outgoing", () => {
    expect(
      parseVkEvent([4, 32, 2, 2_000_000_001, 1, "School chat", "out"], { selfId: 7 }),
    ).toMatchObject({ outgoing: true, senderVkId: 7, titleHint: "School chat" });
  });
});

describe("event 10004", () => {
  const full = [
    10004,
    5517,
    2 | 131072,
    111,
    2_000_000_004,
    1_700_000_100,
    "line1<br>line2",
    { from: "77", title: "Hint", source_act: "chat_title_update" },
    { attach1_type: "photo", attach1: "1_1" },
    12345,
    88001,
    1_700_000_101,
  ];

  it("reads the long row and ignores the minor id and the update time", () => {
    expect(parseVkEvent(full, { selfId: 1 })).toEqual({
      peerId: 2_000_000_004,
      vkMessageId: 88001,
      conversationMessageId: 5517,
      outgoing: true,
      deleted: true,
      service: true,
      sentAt: 1_700_000_100,
      text: "line1\nline2",
      senderVkId: 77,
      randomId: 12345,
      attachments: full[8],
      titleHint: "Hint",
    });
  });

  it("uses selfId when additional has no from", () => {
    const event: unknown[] = [...full];
    event[7] = {};
    expect(parseVkEvent(event, { selfId: 15 })?.senderVkId).toBe(15);
  });

  it("returns null when the row is shorter than 12", () => {
    expect(parseVkEvent([10004, 1, 128, 50])).toBeNull();
    expect(parseVkEvent([10004, 1, 0, 2, 3, 4, "t", {}, {}, 0, 9])).toBeNull();
  });

  it("returns null when the message id is not an integer", () => {
    const event: unknown[] = [...full];
    event[10] = "88001";
    expect(parseVkEvent(event)).toBeNull();
  });
});

describe("messages.getHistory", () => {
  it("parses an incoming item", () => {
    const attachments = [{ type: "photo", photo: { sizes: [] } }];
    expect(
      parseVkEvent({
        id: 999,
        conversation_message_id: 3,
        peer_id: 123456,
        from_id: 123456,
        date: 1_530_000_000,
        text: "hello<br>world",
        out: 0,
        random_id: 0,
        attachments,
      }),
    ).toEqual({
      peerId: 123456,
      vkMessageId: 999,
      conversationMessageId: 3,
      outgoing: false,
      deleted: false,
      service: false,
      sentAt: 1_530_000_000,
      text: "hello\nworld",
      senderVkId: 123456,
      randomId: 0,
      attachments,
    });
  });

  it("parses an outgoing item from from_id", () => {
    expect(
      parseVkEvent({
        id: 1000,
        peer_id: 123456,
        from_id: 50,
        date: 1_530_000_001,
        text: "",
        out: 1,
        attachments: [],
      }),
    ).toEqual({
      peerId: 123456,
      vkMessageId: 1000,
      outgoing: true,
      deleted: false,
      service: false,
      sentAt: 1_530_000_001,
      text: "",
      senderVkId: 50,
      attachments: [],
    });
  });

  it("uses selfId when an outgoing item has no from_id", () => {
    expect(
      parseVkEvent(
        { id: 1001, peer_id: 2_000_000_001, date: 1, text: "x", out: 1 },
        { selfId: 50 },
      ),
    ).toMatchObject({ outgoing: true, senderVkId: 50, text: "x" });
  });

  it("uses the peer as the sender of an incoming personal item with no from_id", () => {
    expect(
      parseVkEvent({ id: 1004, peer_id: 42, date: 1, text: "hi", out: 0 })?.senderVkId,
    ).toBe(42);
  });

  it("marks deleted and service action", () => {
    expect(
      parseVkEvent({
        id: 1002,
        peer_id: 1,
        from_id: 1,
        date: 1,
        text: "",
        deleted: 1,
        out: 0,
      }),
    ).toMatchObject({ deleted: true, service: false });

    expect(
      parseVkEvent({
        id: 1003,
        peer_id: 2_000_000_001,
        from_id: 8,
        date: 1,
        text: "",
        out: 0,
        action: { type: "chat_kick_user", member_id: 9 },
      }),
    ).toMatchObject({ service: true, senderVkId: 8, text: "" });
  });

  it("decodes entities the same way as a long-poll string", () => {
    expect(
      parseVkEvent({
        id: 1005,
        peer_id: 1,
        from_id: 1,
        date: 1,
        text: "&amp;lt;",
        out: 0,
      })?.text,
    ).toBe("&lt;");
  });

  it("returns null for a response envelope", () => {
    expect(parseVkEvent({ count: 1, items: [] })).toBeNull();
  });
});

describe("text", () => {
  it("expands br and the four VK entities, with amp last", () => {
    expect(parseVkEvent([4, 41, 0, 5, 1, "&amp;lt;", {}])?.text).toBe("&lt;");
    expect(parseVkEvent([4, 42, 0, 5, 1, "&lt;br&gt;", {}])?.text).toBe("<br>");
    expect(parseVkEvent([4, 43, 0, 5, 1, "<br>a<br>", {}])?.text).toBe("\na\n");
    expect(parseVkEvent([4, 44, 0, 5, 1, "&quot;&amp;&lt;&gt;", {}])?.text).toBe('"&<>');
  });
});

describe("rejected events", () => {
  it.each([
    null,
    undefined,
    "4",
    4,
    [],
    [5, 1, 2, 3, 4, "edit"],
    [10005, 1, 2, 3, 4, 5, "t", {}, {}, 0, 1, 0],
    [62, 1, 1],
    [80, 1, 0],
    [2, 1, 0],
    [4, 1, 0, 2, 3],
    [4, "1", 0, 2, 3, "hi"],
    [4, 1, 0, 2, 3, 4],
    { id: 1 },
    { items: [] },
  ])("returns null for %j", (input) => {
    expect(parseVkEvent(input)).toBeNull();
  });

  it("does not throw on garbage and does not mutate the row", () => {
    const event = [4, 2105994, 561, 123456, 1496404246, "hello", { title: "..." }];
    const snapshot = structuredClone(event);
    expect(() => parseVkEvent(event)).not.toThrow();
    expect(event).toEqual(snapshot);
  });
});
