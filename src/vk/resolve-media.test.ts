import { describe, expect, it, vi } from "vitest";
import { parseMedia } from "./media.js";
import { resolveMedia, type ResolveMediaInput } from "./resolve-media.js";

const OGG = "https://psv4.vkuserphoto.ru/c/voice.ogg";
const PHOTO = "https://sun9-1.userapi.com/base.jpg?as=1&from=2&quality=3&u=4";
const DOC = "https://vk.ru/doc3_7?api=1&dl=1&hash=doc-hash&no_preview=1";
const MP4 = "https://vkvd1.okcdn.ru/720.mp4?expires=1&sig=cdn-sig";
const CIRCLE = "https://vkvd2.okcdn.ru/480.mp4?expires=2";
const GRAFFITI = "https://vk.ru/graffiti/4.png";
const STICKER = "https://vk.ru/sticker/1-3145-512.png";
const HLS = "https://vkvd1.okcdn.ru/index.m3u8?expires=1";
const VK_MESSAGE_ID = 88001;

const voice = {
  type: "audio_message",
  audio_message: {
    id: 9001,
    owner_id: 4242,
    duration: 8,
    link_ogg: OGG,
    transcript: "привет",
    transcript_state: "done",
  },
};

const photo = {
  type: "photo",
  photo: {
    id: 55,
    owner_id: -200,
    sizes: [{ type: "base", url: PHOTO, width: 1280, height: 720 }],
  },
};

const doc = {
  type: "doc",
  doc: { id: 7, owner_id: 3, title: "notes.pdf", size: 4096, ext: "pdf", url: DOC },
};

const video = {
  type: "video",
  video: {
    id: 88,
    owner_id: 4242,
    duration: 64,
    width: 1280,
    height: 720,
    player: "https://vk.ru/video4242_88",
    files: { mp4_720: MP4, hls: HLS },
  },
};

const circle = {
  type: "video_message",
  video_message: {
    id: 5,
    owner_id: 9,
    duration: 3,
    width: 480,
    height: 480,
    files: { mp4_480: CIRCLE },
  },
};

const sticker = {
  type: "sticker",
  sticker: {
    sticker_id: 3145,
    product_id: 90,
    images: [{ url: STICKER, width: 512, height: 512 }],
  },
};

const graffiti = {
  type: "graffiti",
  graffiti: { id: 4, owner_id: 6, url: GRAFFITI, width: 320, height: 160 },
};

const poll = {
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
      { id: 1, text: "Дом", votes: 8, rate: 80 },
      { id: 2, text: "Парк", votes: 2, rate: 20 },
    ],
  },
};

const emptyQuestionPoll = {
  type: "poll",
  poll: {
    id: 1,
    owner_id: 2,
    question: "",
    votes: 0,
    answers: [],
    multiple: false,
    anonymous: true,
    can_vote: false,
    closed: false,
    disable_unvote: false,
    is_board: false,
  },
};

/** Long-poll ids. Voice, photo, video, file, graffiti, and poll have no payload. */
const bareIds = {
  attach1_type: "doc",
  attach1: "1_2",
  attach1_kind: "audiomsg",
  attach2_type: "photo",
  attach2: "3_4",
  attach3_type: "video",
  attach3: "5_6",
  attach4_type: "doc",
  attach4: "7_8",
  attach5_type: "graffiti",
  attach5: "9_10",
  attach6_type: "poll",
  attach6: "11_12",
  attach7_type: "video_message",
  attach7: "13_14",
  attach8_type: "sticker",
  attach8: "90_3145",
};

const fullList = [voice, photo, video, circle, sticker, graffiti, doc, poll];

function message(attachments: unknown): unknown {
  return { id: VK_MESSAGE_ID, peer_id: 4242, text: "hi", attachments };
}

function refusingGetById(): ResolveMediaInput["getById"] {
  return vi.fn(async () => {
    throw new Error("getById must not be called");
  });
}

describe("resolveMedia", () => {
  it("does not call getById when every file has a download url and the poll has its object", async () => {
    const getById = refusingGetById();

    const resolved = await resolveMedia({
      attachments: fullList,
      vkMessageId: VK_MESSAGE_ID,
      getById,
    });

    expect(resolved).toEqual(parseMedia(fullList));
    expect(resolved.map((item) => item.downloadUrl)).toEqual([
      OGG,
      PHOTO,
      MP4,
      CIRCLE,
      STICKER,
      GRAFFITI,
      DOC,
      undefined,
    ]);
    expect(getById).not.toHaveBeenCalled();
  });

  it("does not call getById for a sticker png template or an empty poll question", async () => {
    const getById = refusingGetById();
    const attachments = [
      { type: "sticker", sticker: { sticker_id: 3145 } },
      emptyQuestionPoll,
    ];

    const resolved = await resolveMedia({
      attachments,
      vkMessageId: VK_MESSAGE_ID,
      getById,
    });

    expect(resolved).toEqual(parseMedia(attachments));
    expect(resolved[0]?.downloadUrl).toBe("https://vk.ru/sticker/1-3145-512b");
    expect(resolved[1]?.model).toMatchObject({ kind: "poll", question: "" });
    expect(resolved[1]).not.toHaveProperty("downloadUrl");
    expect(getById).not.toHaveBeenCalled();
  });

  it("does not call getById when the event has no stored attachments", async () => {
    const getById = refusingGetById();
    const attachments = [
      { type: "audio", audio: { id: 1, owner_id: 2 } },
      { type: "clip", clip: { id: 3, owner_id: 4 } },
    ];

    await expect(
      resolveMedia({ attachments, vkMessageId: VK_MESSAGE_ID, getById }),
    ).resolves.toEqual([]);
    await expect(
      resolveMedia({ attachments: null, vkMessageId: VK_MESSAGE_ID, getById }),
    ).resolves.toEqual([]);
    expect(getById).not.toHaveBeenCalled();
  });

  it("loads the message once when several attachments have no file url or poll object", async () => {
    const loaded = message(fullList);
    const getById = vi.fn(async (id: number) => {
      expect(id).toBe(VK_MESSAGE_ID);
      return loaded;
    });

    const resolved = await resolveMedia({
      attachments: bareIds,
      vkMessageId: VK_MESSAGE_ID,
      getById,
    });

    expect(getById).toHaveBeenCalledTimes(1);
    expect(getById.mock.calls).toEqual([[VK_MESSAGE_ID]]);
    expect(resolved).toEqual(parseMedia(loaded));
    expect(resolved).not.toEqual(parseMedia(bareIds));
    expect(resolved.find((item) => item.model.kind === "poll")?.model).toMatchObject({
      question: "Куда идём?",
      answers: [
        { id: 1, text: "Дом", votes: 8, rate: 80 },
        { id: 2, text: "Парк", votes: 2, rate: 20 },
      ],
    });
  });

  it.each([
    ["voice", { type: "audio_message", audio_message: { id: 1, owner_id: 2, duration: 3 } }],
    ["photo", { type: "photo", photo: { id: 1, owner_id: 2, width: 10, height: 10 } }],
    ["video", { type: "video", video: { id: 1, owner_id: 2, player: "https://vk.ru/video2_1", files: { hls: HLS } } }],
    ["video_message", { type: "video_message", video_message: { id: 1, owner_id: 2, width: 240, height: 240 } }],
    ["file", { type: "doc", doc: { id: 1, owner_id: 2, title: "a.pdf", size: 4, ext: "pdf" } }],
    ["graffiti", { type: "graffiti", graffiti: { id: 1, owner_id: 2, width: 8, height: 8 } }],
    ["poll", { attach1_type: "poll", attach1: "11_12" }],
  ] as const)("calls getById once when a %s has no data", async (_label, attachments) => {
    const loaded = message([photo]);
    const getById = vi.fn(async () => loaded);

    const resolved = await resolveMedia({
      attachments,
      vkMessageId: VK_MESSAGE_ID,
      getById,
    });

    expect(getById).toHaveBeenCalledTimes(1);
    expect(getById).toHaveBeenCalledWith(VK_MESSAGE_ID);
    expect(resolved).toEqual(parseMedia(loaded));
  });

  it("calls getById once when a sticker already has a url and a poll is only an id", async () => {
    const attachments = {
      attach1_type: "sticker",
      attach1: "3145",
      attach2_type: "poll",
      attach2: "11_12",
    };
    const loaded = message([sticker, poll]);
    const getById = vi.fn(async () => loaded);

    const resolved = await resolveMedia({
      attachments,
      vkMessageId: 42,
      getById,
    });

    expect(getById.mock.calls).toEqual([[42]]);
    expect(resolved).toEqual(parseMedia(loaded));
  });

  it("does not call getById again when the loaded message is still missing a url", async () => {
    const stillBare = { attach1_type: "photo", attach1: "3_4" };
    const getById = vi.fn(async () => stillBare);

    const resolved = await resolveMedia({
      attachments: stillBare,
      vkMessageId: VK_MESSAGE_ID,
      getById,
    });

    expect(getById).toHaveBeenCalledTimes(1);
    expect(resolved).toEqual(parseMedia(stillBare));
    expect(resolved[0]).not.toHaveProperty("downloadUrl");
  });

  it("returns the first parse when getById rejects and does not log it", async () => {
    const error = new Error("authorization failed secret-token");
    const getById = vi.fn(async () => {
      throw error;
    });
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);

    try {
      const resolved = await resolveMedia({
        attachments: bareIds,
        vkMessageId: VK_MESSAGE_ID,
        getById,
      });

      expect(resolved).toEqual(parseMedia(bareIds));
      expect(getById).toHaveBeenCalledTimes(1);
      expect(errorLog).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
      expect(JSON.stringify(resolved)).not.toContain("secret-token");
    } finally {
      errorLog.mockRestore();
      log.mockRestore();
    }
  });

  it("returns the first parse when getById throws a non-error", async () => {
    const getById = vi.fn(() => Promise.reject("offline"));

    await expect(
      resolveMedia({ attachments: bareIds, vkMessageId: VK_MESSAGE_ID, getById }),
    ).resolves.toEqual(parseMedia(bareIds));
    expect(getById).toHaveBeenCalledTimes(1);
  });

  it("uses a separate getById call for a later message", async () => {
    const getById = vi.fn(async (id: number) => message([{ ...photo, id }]));

    await resolveMedia({ attachments: bareIds, vkMessageId: 1, getById });
    await resolveMedia({ attachments: bareIds, vkMessageId: 2, getById });

    expect(getById.mock.calls).toEqual([[1], [2]]);
  });

  it("does not call fetch", async () => {
    const fetchMock = vi.fn(() => {
      throw new Error("network");
    });
    vi.stubGlobal("fetch", fetchMock);

    try {
      const loaded = message(fullList);
      const getById = vi.fn(async () => loaded);
      const resolved = await resolveMedia({
        attachments: bareIds,
        vkMessageId: VK_MESSAGE_ID,
        getById,
      });

      expect(resolved).toEqual(parseMedia(loaded));
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
