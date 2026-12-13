import { describe, expect, it, vi } from "vitest";
import { parseMedia, type MediaModel, type ParsedMedia } from "./media.js";

const OGG = "https://psv4.vkuserphoto.ru/c/voice.ogg";
const MP3 = "https://psv4.vkuserphoto.ru/c/voice.mp3";
const PHOTO_BASE =
  "https://sun9-1.userapi.com/base.jpg?as=1&from=2&quality=3&u=4&cs=5";
const PHOTO_ORIG = "https://sun9-1.userapi.com/orig.jpg?as=1&from=2&quality=3&u=4";
const DOC_URL = "https://vk.ru/doc3_7?api=1&dl=1&hash=doc-hash&no_preview=1";
const STICKER_JSON = "https://vk.ru/sticker/animation/3145.json";
const MP4_720 = "https://vkvd1.okcdn.ru/720.mp4?expires=1&sig=cdn-sig";
const HLS = "https://vkvd1.okcdn.ru/index.m3u8?expires=1";
const DASH = "https://vkvd1.okcdn.ru/sep.mpd?expires=1";
const PLAYER = "https://vk.ru/video4242_88";
const DIRECT = "https://vkvideo.ru/video4242_88";
const CIRCLE_480 = "https://vkvd2.okcdn.ru/480.mp4?expires=2";
const GRAFFITI_URL = "https://vk.ru/graffiti/4.png";
const PHOTO_130 = "https://sun1.userapi.com/photo_130.jpg";

function voice(overrides: Record<string, unknown> = {}): unknown {
  return {
    type: "audio_message",
    audio_message: {
      id: 9001,
      owner_id: 4242,
      duration: 8,
      waveform: [0, 1, 2, 3],
      link_ogg: OGG,
      link_mp3: MP3,
      transcript: "привет",
      transcript_state: "done",
      access_key: "voice-access",
      ...overrides,
    },
  };
}

function photo(): unknown {
  return {
    type: "photo",
    photo: {
      id: 55,
      owner_id: -200,
      access_key: "photo-access",
      sizes: [
        {
          type: "s",
          url: "https://sun9-1.userapi.com/s.jpg?as=1&from=2&quality=3&u=4",
          width: 75,
          height: 50,
        },
        { type: "base", url: PHOTO_BASE, width: 1280, height: 720 },
      ],
      orig_photo: { type: "base", url: PHOTO_ORIG, width: 640, height: 480 },
    },
  };
}

describe("parseMedia", () => {
  it("reads a voice and keeps the file url, waveform, and access key off the model", () => {
    const [parsed] = parseMedia([voice()]);

    expect(parsed).toEqual({
      model: {
        kind: "voice",
        ownerId: 4242,
        id: 9001,
        duration: 8,
        transcript: "привет",
      },
      downloadUrl: OGG,
    });
    expect(stored(parsed)).not.toContain("psv4.vkuserphoto.ru");
    expect(stored(parsed)).not.toContain("waveform");
    expect(stored(parsed)).not.toContain("voice-access");
    expect(stored(parsed)).not.toContain("access_key");
  });

  it("uses link_mp3 when link_ogg is missing", () => {
    const [parsed] = parseMedia([voice({ link_ogg: undefined })]);

    expect(parsed?.downloadUrl).toBe(MP3);
    expect(parsed?.model).toMatchObject({ kind: "voice", transcript: "привет" });
  });

  it("omits a transcript that is not done", () => {
    const [parsed] = parseMedia([
      voice({ transcript_state: "in_progress", transcript: "ещё нет" }),
    ]);

    expect(parsed?.model).toEqual({
      kind: "voice",
      ownerId: 4242,
      id: 9001,
      duration: 8,
    });
  });

  it("picks the largest photo size and leaves the CDN query on the download url", () => {
    const [parsed] = parseMedia([photo()]);

    expect(parsed).toEqual({
      model: { kind: "photo", ownerId: -200, id: 55, width: 1280, height: 720 },
      downloadUrl: PHOTO_BASE,
    });
    expect(stored(parsed)).not.toContain("userapi.com");
    expect(stored(parsed)).not.toContain("photo-access");
    expect(stored(parsed)).not.toContain("as=1");
    expect(stored(parsed)).not.toContain("cs=5");
  });

  it("accepts orig_photo when it is the largest url", () => {
    const [parsed] = parseMedia([
      {
        type: "photo",
        photo: {
          id: 1,
          owner_id: 2,
          sizes: [{ type: "s", url: "https://sun9-1.userapi.com/s.jpg", width: 75, height: 50 }],
          orig_photo: {
            type: "base",
            url: PHOTO_ORIG,
            width: 2000,
            height: 2000,
          },
        },
      },
    ]);

    expect(parsed).toEqual({
      model: { kind: "photo", ownerId: 2, id: 1, width: 2000, height: 2000 },
      downloadUrl: PHOTO_ORIG,
    });
  });

  it("uses orig_photo when sizes have no url", () => {
    const [parsed] = parseMedia([
      {
        type: "photo",
        photo: {
          id: 1,
          owner_id: 2,
          sizes: [{ type: "s", width: 10, height: 10 }],
          orig_photo: { type: "base", url: PHOTO_ORIG, width: 800, height: 600 },
        },
      },
    ]);

    expect(parsed?.downloadUrl).toBe(PHOTO_ORIG);
    expect(parsed?.model).toMatchObject({ width: 800, height: 600 });
  });

  it("reads a document without its numeric type or its url", () => {
    const [parsed] = parseMedia([
      {
        type: "doc",
        doc: {
          id: 7,
          owner_id: 3,
          title: "notes.pdf",
          size: 4096,
          ext: "pdf",
          type: 1,
          url: DOC_URL,
          access_key: "doc-access",
        },
      },
    ]);

    expect(parsed).toEqual({
      model: { kind: "doc", ownerId: 3, id: 7, title: "notes.pdf", size: 4096, ext: "pdf" },
      downloadUrl: DOC_URL,
    });
    expect(parsed?.model).not.toHaveProperty("type");
    expect(stored(parsed)).not.toContain("doc-hash");
    expect(stored(parsed)).not.toContain("doc-access");
  });

  it("builds the sticker PNG when images are missing and ignores animation JSON", () => {
    const [parsed] = parseMedia([
      {
        type: "sticker",
        sticker: {
          sticker_id: 3145,
          product_id: 90,
          inner_type: "base_sticker_new",
          is_allowed: true,
          pack_url: "https://vk.ru/stickers/90",
          animation_url: STICKER_JSON,
          animations: [{ type: "light", url: "https://vk.ru/sticker/animation/3145-light.json" }],
        },
      },
    ]);

    expect(parsed).toEqual({
      model: { kind: "sticker", stickerId: 3145, productId: 90 },
      downloadUrl: "https://vk.ru/sticker/1-3145-512b",
    });
    expect(stored(parsed)).not.toContain("512b");
    expect(stored(parsed)).not.toContain(STICKER_JSON);
    expect(stored(parsed)).not.toContain("animation");
    expect(stored(parsed)).not.toContain("pack_url");
  });

  it("uses the largest sticker image and does not build the template", () => {
    const largest = "https://vk.ru/images/3145-512.png";
    const [parsed] = parseMedia([
      {
        type: "sticker",
        sticker: {
          sticker_id: 3145,
          images: [
            { url: "https://vk.ru/images/3145-128.png", width: 128, height: 128 },
            { url: "https://vk.ru/images/3145-256.png", width: 256, height: 256 },
          ],
          images_with_background: [{ url: largest, width: 512, height: 512 }],
          animation_url: STICKER_JSON,
        },
      },
    ]);

    expect(parsed?.downloadUrl).toBe(largest);
    expect(parsed?.downloadUrl).not.toContain("512b");
    expect(stored(parsed)).not.toContain(largest);
    expect(stored(parsed)).not.toContain(".json");
  });

  it("omits productId when the sticker has none", () => {
    const [parsed] = parseMedia([{ type: "sticker", sticker: { sticker_id: 4 } }]);

    expect(parsed).toEqual({
      model: { kind: "sticker", stickerId: 4 },
      downloadUrl: "https://vk.ru/sticker/1-4-512b",
    });
  });

  it("reads a poll into the model and returns no download url", () => {
    const [parsed] = parseMedia([
      {
        type: "poll",
        poll: {
          id: 15,
          owner_id: 4242,
          question: "Куда идём?",
          votes: 10,
          answer_ids: [2],
          multiple: false,
          anonymous: true,
          can_vote: true,
          closed: false,
          disable_unvote: false,
          is_board: false,
          answers: [
            { id: 1, text: "Дом <a>", votes: 8, rate: 80 },
            { id: 2, text: "Парк & лес", votes: 2, rate: 20.5 },
          ],
          embed_hash: "poll-embed",
          friends: [{ id: 1 }],
        },
      },
    ]);

    expect(parsed).toEqual({
      model: {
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
      },
    });
    expect(parsed).not.toHaveProperty("downloadUrl");
    expect(stored(parsed)).not.toContain("poll-embed");
    expect(stored(parsed)).not.toContain("embed_hash");
    expect(stored(parsed)).not.toContain("friends");
  });

  it("reads poll flags that arrive as 0 and 1", () => {
    const [parsed] = parseMedia([
      {
        type: "poll",
        poll: {
          id: 1,
          owner_id: 2,
          question: "",
          votes: 0,
          multiple: 1,
          anonymous: 0,
          can_vote: 1,
          closed: 0,
          disable_unvote: 1,
          is_board: 1,
          answers: [],
        },
      },
    ]);

    expect(parsed?.model).toMatchObject({
      question: "",
      multiple: true,
      anonymous: false,
      canVote: true,
      closed: false,
      disableUnvote: true,
      isBoard: true,
      votes: 0,
      answerIds: [],
      answers: [],
    });
    expect(parsed).not.toHaveProperty("downloadUrl");
  });

  it("picks the best mp4 and stores the vk.ru player, not hls or dash", () => {
    const [parsed] = parseMedia([
      {
        type: "video",
        video: {
          id: 88,
          owner_id: 4242,
          duration: 64,
          width: 1280,
          height: 720,
          title: "Ролик",
          player: PLAYER,
          direct_url: DIRECT,
          access_key: "video-access",
          embed_hash: "video-embed",
          files: {
            mp4_144: "https://vkvd1.okcdn.ru/144.mp4?expires=1",
            mp4_240: "https://vkvd1.okcdn.ru/240.mp4?expires=1",
            mp4_360: "https://vkvd1.okcdn.ru/360.mp4?expires=1",
            mp4_480: "https://vkvd1.okcdn.ru/480.mp4?expires=1",
            mp4_720: MP4_720,
            hls: HLS,
            dash_sep: DASH,
          },
        },
      },
    ]);

    expect(parsed).toEqual({
      model: {
        kind: "video",
        ownerId: 4242,
        id: 88,
        duration: 64,
        width: 1280,
        height: 720,
        shape: "video",
        title: "Ролик",
        playerUrl: PLAYER,
      },
      downloadUrl: MP4_720,
    });
    expect(Object.keys(parsed?.model ?? {})).toEqual([
      "kind",
      "ownerId",
      "id",
      "duration",
      "width",
      "height",
      "shape",
      "title",
      "playerUrl",
    ]);
    const json = stored(parsed);
    expect(json).not.toContain(MP4_720);
    expect(json).not.toContain("okcdn.ru");
    expect(json).not.toContain(".m3u8");
    expect(json).not.toContain("dash");
    expect(json).not.toContain("video-access");
    expect(json).not.toContain("video-embed");
    expect(json).not.toContain(DIRECT);
    expect(json).toContain(PLAYER);
  });

  it("falls back to the vkvideo.ru page when player is a playlist", () => {
    const [parsed] = parseMedia([
      {
        type: "video",
        video: {
          id: 2,
          owner_id: 1,
          player: HLS,
          direct_url: DIRECT,
          files: { hls: HLS, dash_sep: DASH, mp4_360: "https://vkvd1.okcdn.ru/360.mp4?expires=1" },
        },
      },
    ]);

    expect(parsed?.model).toMatchObject({ shape: "video", playerUrl: DIRECT });
    expect(parsed?.downloadUrl).toBe("https://vkvd1.okcdn.ru/360.mp4?expires=1");
    expect(stored(parsed)).not.toContain(".m3u8");
    expect(stored(parsed)).not.toContain(".mpd");
  });

  it("rejects a vk.com player page", () => {
    const [parsed] = parseMedia([
      {
        type: "video",
        video: {
          id: 2,
          owner_id: 1,
          player: "https://vk.com/video1_2",
          files: { mp4_144: "https://vkvd1.okcdn.ru/144.mp4" },
        },
      },
    ]);

    expect(parsed?.model).not.toHaveProperty("playerUrl");
    expect(parsed?.downloadUrl).toBe("https://vkvd1.okcdn.ru/144.mp4");
  });

  it("marks a video message and picks mp4_480 over mp4_240", () => {
    const [parsed] = parseMedia([
      {
        type: "video_message",
        video_message: {
          id: 5,
          owner_id: 9,
          duration: 3,
          width: 480,
          height: 480,
          player: "https://vk.ru/video9_5",
          files: {
            mp4_240: "https://vkvd2.okcdn.ru/240.mp4?expires=2",
            mp4_480: CIRCLE_480,
            hls: "https://vkvd2.okcdn.ru/circle.m3u8",
          },
        },
      },
    ]);

    expect(parsed).toEqual({
      model: {
        kind: "video",
        ownerId: 9,
        id: 5,
        duration: 3,
        width: 480,
        height: 480,
        shape: "video_message",
        playerUrl: "https://vk.ru/video9_5",
      },
      downloadUrl: CIRCLE_480,
    });
    expect(stored(parsed)).not.toContain("m3u8");
  });

  it("treats an inner video type of video_message as a circle", () => {
    const [parsed] = parseMedia([
      {
        type: "video",
        video: { id: 1, owner_id: 2, type: "video_message", width: 240, height: 240 },
      },
    ]);

    expect(parsed?.model).toMatchObject({ kind: "video", shape: "video_message" });
    expect(parsed).not.toHaveProperty("downloadUrl");
  });

  it("reads graffiti from url and ignores a wall photo_130", () => {
    const [parsed] = parseMedia([
      {
        type: "graffiti",
        graffiti: {
          id: 4,
          owner_id: 6,
          url: GRAFFITI_URL,
          photo_130: PHOTO_130,
          photo_200: "https://sun1.userapi.com/photo_200.jpg",
          width: 320,
          height: 160,
        },
      },
    ]);

    expect(parsed).toEqual({
      model: { kind: "graffiti", ownerId: 6, id: 4, width: 320, height: 160 },
      downloadUrl: GRAFFITI_URL,
    });
    expect(stored(parsed)).not.toContain("photo_130");
    expect(stored(parsed)).not.toContain("userapi.com");
  });

  it("does not use photo_130 as the graffiti download when url is absent", () => {
    const [parsed] = parseMedia([
      {
        type: "graffiti",
        graffiti: { id: 4, owner_id: 6, photo_130: PHOTO_130, width: 130, height: 130 },
      },
    ]);

    expect(parsed?.model).toMatchObject({ kind: "graffiti", ownerId: 6, id: 4 });
    expect(parsed).not.toHaveProperty("downloadUrl");
    expect(stored(parsed)).not.toContain(PHOTO_130);
  });

  it("skips audio and clip and keeps the surrounding items in order", () => {
    const parsed = parseMedia([
      voice(),
      { type: "audio", audio: { id: 1, owner_id: 2, url: "https://cdn.example/a.mp3" } },
      { type: "clip", clip: { id: 3, owner_id: 4, player: PLAYER } },
      photo(),
      { type: "wall", wall: { id: 1, owner_id: 2 } },
      { type: "link", link: { url: "https://example.com" } },
    ]);

    expect(parsed.map((item) => item.model.kind)).toEqual(["voice", "photo"]);
  });

  it("parses a long-poll id list and skips unknown types", () => {
    const parsed = parseMedia({
      attach1_type: "photo",
      attach1: "123456_417336473",
      attach2_type: "audio",
      attach2: "1_2",
      attach3_type: "clip",
      attach3: "3_4",
      attach4_type: "video_message",
      attach4: "-8_9",
      attach5_type: "sticker",
      attach5: "3145",
      attach5_product_id: "90",
      attach10_type: "poll",
      attach10: "15_16",
      reply: '{"conversation_message_id":4}',
      fwd: "0_0",
    });

    expect(parsed.map((item) => item.model)).toEqual([
      { kind: "photo", ownerId: 123456, id: 417336473 },
      { kind: "video", ownerId: -8, id: 9, shape: "video_message" },
      { kind: "sticker", stickerId: 3145, productId: 90 },
      { kind: "poll", ownerId: 15, pollId: 16 },
    ]);
    expect(parsed[0]).not.toHaveProperty("downloadUrl");
    expect(parsed[1]).not.toHaveProperty("downloadUrl");
    expect(parsed[2]?.downloadUrl).toBe("https://vk.ru/sticker/1-3145-512b");
    expect(parsed[3]).not.toHaveProperty("downloadUrl");
    expect(stored(parsed[2])).not.toContain("512b");
  });

  it("drops an access key glued onto a long-poll id", () => {
    const parsed = parseMedia({
      attach1_type: "doc",
      attach1: "3_7_doc-access",
      attach2_type: "photo",
      attach2: "-15_99",
    });

    expect(parsed.map((item) => item.model)).toEqual([
      { kind: "doc", ownerId: 3, id: 7 },
      { kind: "photo", ownerId: -15, id: 99 },
    ]);
    expect(JSON.stringify(parsed)).not.toContain("doc-access");
  });

  it("reads a doc audiomsg id as voice and a doc graffiti id as graffiti", () => {
    const parsed = parseMedia({
      attach1_type: "doc",
      attach1: "1_2",
      attach1_kind: "audiomsg",
      attach2_type: "doc",
      attach2: "3_4",
      attach2_kind: "graffiti",
      attach3_type: "audio_message",
      attach3: "5_6",
    });

    expect(parsed.map((item) => item.model)).toEqual([
      { kind: "voice", ownerId: 1, id: 2 },
      { kind: "graffiti", ownerId: 3, id: 4 },
      { kind: "voice", ownerId: 5, id: 6 },
    ]);
  });

  it("prefers nested long-poll JSON over the id strings", () => {
    const parsed = parseMedia({
      attach1_type: "photo",
      attach1: "1_2",
      attach2_type: "sticker",
      attach2: "9",
      attachments: JSON.stringify([photo()]),
    });

    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toEqual({
      model: { kind: "photo", ownerId: -200, id: 55, width: 1280, height: 720 },
      downloadUrl: PHOTO_BASE,
    });
  });

  it("accepts a nested attachments array that is already parsed", () => {
    const parsed = parseMedia({
      attachments: [{ type: "sticker", sticker: { sticker_id: 4, product_id: 1 } }],
    });

    expect(parsed[0]?.model).toEqual({ kind: "sticker", stickerId: 4, productId: 1 });
  });

  it("falls back to attach ids when the nested JSON is broken", () => {
    const parsed = parseMedia({
      attach1_type: "video",
      attach1: "1_2",
      attachments: "{not json",
    });

    expect(parsed.map((item) => item.model)).toEqual([
      { kind: "video", ownerId: 1, id: 2, shape: "video" },
    ]);
  });

  it("parses a sticker id of product_sticker from the long-poll string", () => {
    const [parsed] = parseMedia({ attach1_type: "sticker", attach1: "90_3145" });

    expect(parsed).toEqual({
      model: { kind: "sticker", stickerId: 3145, productId: 90 },
      downloadUrl: "https://vk.ru/sticker/1-3145-512b",
    });
  });

  it("does not throw on garbage and does not call the network", () => {
    const fetchMock = vi.fn(() => {
      throw new Error("network");
    });
    vi.stubGlobal("fetch", fetchMock);

    try {
      const inputs: unknown[] = [
        null,
        undefined,
        1,
        "nope",
        "{not json",
        { attach1_type: 5 },
        { foo: "bar" },
        [{ type: 1 }, "photo", null],
        { attachments: 5, reply: "{}" },
        { type: "photo", photo: { id: "nope" } },
      ];

      for (const input of inputs) {
        expect(() => parseMedia(input)).not.toThrow();
        expect(parseMedia(input)).toEqual([]);
      }
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not mutate the input", () => {
    const attachments = [voice(), photo()];
    const snapshot = structuredClone(attachments);

    parseMedia(attachments);

    expect(attachments).toEqual(snapshot);
  });

  it("parses a JSON string of an attachments array", () => {
    const parsed = parseMedia(JSON.stringify([voice({ link_ogg: OGG })]));

    expect(parsed[0]?.model).toMatchObject({ kind: "voice", id: 9001 });
    expect(parsed[0]?.downloadUrl).toBe(OGG);
  });

  it("stores no disk path on any model", () => {
    const parsed = parseMedia([
      voice(),
      photo(),
      {
        type: "doc",
        doc: { id: 1, owner_id: 2, title: "a", size: 1, ext: "gz", url: DOC_URL },
      },
    ]);
    const json = JSON.stringify(parsed.map((item) => item.model));

    expect(json).not.toContain("/data/");
    expect(json).not.toContain("media/");
    expect(json).not.toContain("downloadUrl");
  });
});

function stored(parsed: ParsedMedia | undefined): string {
  return JSON.stringify(parsed?.model satisfies MediaModel | undefined);
}
