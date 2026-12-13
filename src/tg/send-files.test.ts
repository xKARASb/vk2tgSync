import { Api, InputFile } from "grammy";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ALBUM_MAX_ITEMS,
  ALBUM_MIN_ITEMS,
  CAPTION_MAX_LENGTH,
  PHOTO_MAX_BYTES,
  UPLOAD_MAX_BYTES,
  sendAlbum,
  sendFile,
  type AlbumExtra,
  type FileSendApi,
  type OutboundBytes,
  type SentFile,
} from "./send-files.js";

const CHAT_ID = 4242;
const VK_VOICE_URL = "https://psv4.vkuserphoto.ru/c/voice.ogg";

type AlbumMedia = Parameters<FileSendApi["sendMediaGroup"]>[1][number];

function sent(messageId: number): SentFile {
  return { message_id: messageId, chat: { id: CHAT_ID } };
}

function harness() {
  const sendVoice = vi.fn<FileSendApi["sendVoice"]>(async () => sent(11));
  const sendAudio = vi.fn<FileSendApi["sendAudio"]>(async () => sent(12));
  const sendPhoto = vi.fn<FileSendApi["sendPhoto"]>(async () => sent(13));
  const sendVideo = vi.fn<FileSendApi["sendVideo"]>(async () => sent(14));
  const sendDocument = vi.fn<FileSendApi["sendDocument"]>(async () => sent(15));
  const sendMediaGroup = vi.fn<FileSendApi["sendMediaGroup"]>(async () => [sent(21), sent(22)]);
  const api: FileSendApi = {
    sendVoice,
    sendAudio,
    sendPhoto,
    sendVideo,
    sendDocument,
    sendMediaGroup,
  };
  return { api, sendVoice, sendAudio, sendPhoto, sendVideo, sendDocument, sendMediaGroup };
}

function oggBytes(): Uint8Array {
  return Uint8Array.from([0x4f, 0x67, 0x67, 0x53, 0x01, 0x02, 0x03]);
}

function photo(bytes?: Uint8Array, caption?: string): OutboundBytes {
  return {
    kind: "photo",
    bytes: bytes ?? Uint8Array.from([0xff, 0xd8, 0xff]),
    filename: "pic.jpg",
    caption,
  };
}

function video(bytes?: Uint8Array, caption?: string): OutboundBytes {
  return {
    kind: "video",
    bytes: bytes ?? Uint8Array.from([0x00, 0x00, 0x00, 0x18]),
    filename: "clip.mp4",
    caption,
    duration: 4,
  };
}

async function expectBytes(file: InputFile, bytes: Uint8Array): Promise<void> {
  expect(file).toBeInstanceOf(InputFile);
  expect(file.filename?.startsWith("http://")).toBe(false);
  expect(file.filename?.startsWith("https://")).toBe(false);
  const raw = await file.toRaw();
  expect(raw).toBeInstanceOf(Uint8Array);
  expect(Buffer.from(raw as Uint8Array)).toEqual(Buffer.from(bytes));
}

describe("sendFile", () => {
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("send-files must not call fetch");
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("uploads a voice as multipart bytes, not a URL", async () => {
    const { api, sendVoice, sendAudio } = harness();
    const bytes = oggBytes();

    const result = await sendFile(api, CHAT_ID, {
      kind: "voice",
      bytes,
      filename: VK_VOICE_URL,
      caption: "привет",
      duration: 3,
    }, { disableNotification: true });

    expect(result).toEqual(sent(11));
    expect(sendVoice).toHaveBeenCalledOnce();
    expect(sendAudio).not.toHaveBeenCalled();
    const call = sendVoice.mock.calls[0];
    expect(call).toHaveLength(3);
    expect(call?.[0]).toBe(CHAT_ID);
    const voice = call?.[1];
    if (!(voice instanceof InputFile)) throw new Error("voice was not an InputFile");
    expect(typeof voice).not.toBe("string");
    expect(voice).not.toBe(VK_VOICE_URL);
    expect(voice.filename).toBe("voice.ogg");
    await expectBytes(voice, bytes);
    expect(() => voice.toJSON()).toThrow(/grammY/);
    expect(call?.[2]).toEqual({
      caption: "привет",
      duration: 3,
      disable_notification: true,
    });
    expect(call?.[2]).not.toHaveProperty("reply_markup");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("sends an mp3 voice through sendVoice when the name says mp3", async () => {
    const { api, sendVoice, sendAudio } = harness();
    const bytes = Uint8Array.from([0xff, 0xfb, 0x90]);

    await sendFile(api, CHAT_ID, { kind: "voice", bytes, filename: "voice.mp3" });

    expect(sendVoice).toHaveBeenCalledOnce();
    expect(sendAudio).not.toHaveBeenCalled();
    const voice = sendVoice.mock.calls[0]?.[1];
    if (!(voice instanceof InputFile)) throw new Error("voice was not an InputFile");
    expect(voice.filename).toBe("voice.mp3");
    await expectBytes(voice, bytes);
  });

  it("calls sendAudio, sendPhoto, sendVideo, and sendDocument for those kinds", async () => {
    const { api, sendAudio, sendPhoto, sendVideo, sendDocument, sendVoice, sendMediaGroup } = harness();
    const bytes = Uint8Array.from([1, 2, 3, 4]);

    await sendFile(api, CHAT_ID, { kind: "audio", bytes, filename: "song.mp3", duration: 9 });
    await sendFile(api, CHAT_ID, { kind: "photo", bytes, filename: "pic.jpg", duration: 9 });
    await sendFile(api, CHAT_ID, { kind: "video", bytes, filename: "clip.mp4", duration: 8 });
    await sendFile(api, CHAT_ID, {
      kind: "document",
      bytes,
      filename: "notes/report.pdf",
      duration: 1,
    });

    expect(sendVoice).not.toHaveBeenCalled();
    expect(sendMediaGroup).not.toHaveBeenCalled();
    expect(sendAudio.mock.calls[0]?.[2]).toEqual({ duration: 9 });
    expect(sendPhoto.mock.calls[0]?.[2]).toEqual({});
    expect(sendVideo.mock.calls[0]?.[2]).toEqual({ duration: 8 });
    expect(sendDocument.mock.calls[0]?.[2]).toEqual({});

    const audio = sendAudio.mock.calls[0]?.[1];
    const photo = sendPhoto.mock.calls[0]?.[1];
    const video = sendVideo.mock.calls[0]?.[1];
    const document = sendDocument.mock.calls[0]?.[1];
    if (!(audio instanceof InputFile)) throw new Error("audio was not an InputFile");
    if (!(photo instanceof InputFile)) throw new Error("photo was not an InputFile");
    if (!(video instanceof InputFile)) throw new Error("video was not an InputFile");
    if (!(document instanceof InputFile)) throw new Error("document was not an InputFile");
    expect(audio.filename).toBe("song.mp3");
    expect(photo.filename).toBe("pic.jpg");
    expect(video.filename).toBe("clip.mp4");
    expect(document.filename).toBe("report.pdf");
    await expectBytes(document, bytes);
  });

  it("uses a fixed name when none is given and drops a directory", async () => {
    const { api, sendDocument, sendVoice } = harness();
    const bytes = Uint8Array.from([9]);

    await sendFile(api, CHAT_ID, { kind: "document", bytes, filename: "..\\..\\secret\\notes.pdf" });
    await sendFile(api, CHAT_ID, { kind: "voice", bytes });

    expect(sendDocument.mock.calls[0]?.[1].filename).toBe("notes.pdf");
    expect(sendVoice.mock.calls[0]?.[1].filename).toBe("voice.ogg");
    await expectBytes(sendDocument.mock.calls[0]?.[1] as InputFile, bytes);
  });

  it("keeps a caption of 1024 characters and cuts a longer one", async () => {
    const { api, sendPhoto } = harness();
    const bytes = Uint8Array.from([1]);
    const exact = "я".repeat(CAPTION_MAX_LENGTH);
    const emoji = "🙂";
    const split = `${"a".repeat(CAPTION_MAX_LENGTH - 1)}${emoji}`;

    await sendFile(api, CHAT_ID, { kind: "photo", bytes, caption: exact });
    await sendFile(api, CHAT_ID, { kind: "photo", bytes, caption: `${exact}!` });
    await sendFile(api, CHAT_ID, { kind: "photo", bytes, caption: split });
    await sendFile(api, CHAT_ID, { kind: "photo", bytes, caption: "" });

    expect(sendPhoto.mock.calls[0]?.[2]).toEqual({ caption: exact });
    expect(sendPhoto.mock.calls[1]?.[2]?.caption).toBe(exact);
    expect(sendPhoto.mock.calls[1]?.[2]?.caption).toHaveLength(CAPTION_MAX_LENGTH);
    expect(sendPhoto.mock.calls[2]?.[2]?.caption).toBe("a".repeat(CAPTION_MAX_LENGTH - 1));
    expect(sendPhoto.mock.calls[3]?.[2]).toEqual({});
  });

  it("sends a photo of 10 MB and refuses a larger one", async () => {
    const { api, sendPhoto } = harness();

    await sendFile(api, CHAT_ID, { kind: "photo", bytes: new Uint8Array(PHOTO_MAX_BYTES) });
    await expect(
      sendFile(api, CHAT_ID, { kind: "photo", bytes: new Uint8Array(PHOTO_MAX_BYTES + 1) }),
    ).rejects.toThrow(/photo exceeds 10 MB/);

    expect(sendPhoto).toHaveBeenCalledOnce();
  });

  it("allows a voice over the photo cap and refuses an upload over 50 MB", async () => {
    const { api, sendVoice, sendAudio, sendVideo, sendDocument } = harness();
    const overPhoto = new Uint8Array(PHOTO_MAX_BYTES + 1);

    await sendFile(api, CHAT_ID, { kind: "voice", bytes: overPhoto, filename: "voice.ogg" });
    expect(sendVoice).toHaveBeenCalledOnce();

    const overUpload = new Uint8Array(UPLOAD_MAX_BYTES + 1);
    await expect(sendFile(api, CHAT_ID, { kind: "voice", bytes: overUpload })).rejects.toThrow(
      /voice exceeds 50 MB/,
    );
    await expect(sendFile(api, CHAT_ID, { kind: "audio", bytes: overUpload })).rejects.toThrow(
      /audio exceeds 50 MB/,
    );
    await expect(sendFile(api, CHAT_ID, { kind: "video", bytes: overUpload })).rejects.toThrow(
      /video exceeds 50 MB/,
    );
    await expect(sendFile(api, CHAT_ID, { kind: "document", bytes: overUpload })).rejects.toThrow(
      /document exceeds 50 MB/,
    );
    expect(sendVoice).toHaveBeenCalledOnce();
    expect(sendAudio).not.toHaveBeenCalled();
    expect(sendVideo).not.toHaveBeenCalled();
    expect(sendDocument).not.toHaveBeenCalled();
  });

  it("sends an upload of exactly 50 MB", async () => {
    const { api, sendDocument } = harness();

    await sendFile(api, CHAT_ID, {
      kind: "document",
      bytes: new Uint8Array(UPLOAD_MAX_BYTES),
      filename: "archive.bin",
    });

    expect(sendDocument).toHaveBeenCalledOnce();
    expect(sendDocument.mock.calls[0]?.[1]).toBeInstanceOf(InputFile);
  });

  it("rejects a URL, a bad chat id, a bad kind, and a bad duration before any API call", async () => {
    const { api, sendVoice, sendPhoto } = harness();
    const bytes = oggBytes();

    await expect(
      sendFile(api, CHAT_ID, { kind: "voice", bytes: VK_VOICE_URL as unknown as Uint8Array }),
    ).rejects.toThrow(/not a URL/);
    await expect(sendFile(api, 1.5, { kind: "voice", bytes })).rejects.toThrow(
      /chatId must be a safe integer/,
    );
    await expect(
      sendFile(api, CHAT_ID, { kind: "sticker" as OutboundBytes["kind"], bytes }),
    ).rejects.toThrow(/kind must be/);
    await expect(
      sendFile(api, CHAT_ID, { kind: "voice", bytes, duration: -1 }),
    ).rejects.toThrow(/duration/);
    expect(sendVoice).not.toHaveBeenCalled();
    expect(sendPhoto).not.toHaveBeenCalled();
  });
});

describe("sendAlbum", () => {
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("send-files must not call fetch");
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sends 2 to 10 photos and videos as one group of multipart files", async () => {
    const { api, sendMediaGroup, sendPhoto, sendVideo, sendDocument, sendVoice } = harness();
    const items = [photo(), video(), photo(Uint8Array.from([3]), "кадр")];

    const result = await sendAlbum(api, CHAT_ID, items, {
      disableNotification: true,
      reply_markup: { inline_keyboard: [] },
    } as SendOptionsWithKeyboard);

    expect(result).toEqual([sent(21), sent(22)]);
    expect(sendMediaGroup).toHaveBeenCalledOnce();
    expect(sendPhoto).not.toHaveBeenCalled();
    expect(sendVideo).not.toHaveBeenCalled();
    expect(sendDocument).not.toHaveBeenCalled();
    expect(sendVoice).not.toHaveBeenCalled();

    const call = sendMediaGroup.mock.calls[0];
    expect(call).toHaveLength(3);
    expect(call?.[0]).toBe(CHAT_ID);
    const extra = call?.[2];
    expect(extra).toEqual({ disable_notification: true });
    expect(extra).not.toHaveProperty("reply_markup");
    expect(JSON.stringify(extra)).not.toContain("reply_markup");
    expect(JSON.stringify(extra)).not.toContain("keyboard");

    const media = call?.[1] ?? [];
    expect(media).toHaveLength(3);
    expect(media.map((item) => item.type)).toEqual(["photo", "video", "photo"]);
    const first = media[0];
    const second = media[1];
    const third = media[2];
    if (first === undefined || second === undefined || third === undefined) {
      throw new Error("album was short");
    }
    expect(first.media).toBeInstanceOf(InputFile);
    expect(second.media).toBeInstanceOf(InputFile);
    await expectBytes(first.media as InputFile, items[0]?.bytes ?? new Uint8Array());
    await expectBytes(second.media as InputFile, items[1]?.bytes ?? new Uint8Array());
    expect(second.caption).toBeUndefined();
    expect(third.caption).toBe("кадр");
    if (second.type === "video") expect(second.duration).toBe(4);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("accepts an album of 10 and refuses 1 or 11", async () => {
    const { api, sendMediaGroup } = harness();
    const ten = Array.from({ length: ALBUM_MAX_ITEMS }, () => photo());

    await sendAlbum(api, CHAT_ID, ten);
    expect(sendMediaGroup).toHaveBeenCalledOnce();
    expect(sendMediaGroup.mock.calls[0]?.[1]).toHaveLength(ALBUM_MAX_ITEMS);
    expect(sendMediaGroup.mock.calls[0]?.[2]).toEqual({});

    await expect(sendAlbum(api, CHAT_ID, [photo()])).rejects.toThrow(
      new RegExp(`${ALBUM_MIN_ITEMS} to ${ALBUM_MAX_ITEMS}`),
    );
    await expect(sendAlbum(api, CHAT_ID, [...ten, photo()])).rejects.toThrow(
      new RegExp(`${ALBUM_MIN_ITEMS} to ${ALBUM_MAX_ITEMS}`),
    );
    await expect(sendAlbum(api, CHAT_ID, [])).rejects.toThrow(/album must contain/);
    expect(sendMediaGroup).toHaveBeenCalledOnce();
  });

  it("refuses a document, a voice, or an audio inside an album", async () => {
    const { api, sendMediaGroup, sendDocument, sendVoice, sendAudio } = harness();
    const bytes = oggBytes();
    const cases: OutboundBytes[] = [
      { kind: "document", bytes, filename: "a.pdf" },
      { kind: "voice", bytes, filename: "a.ogg" },
      { kind: "audio", bytes, filename: "a.mp3" },
    ];

    for (const item of cases) {
      await expect(sendAlbum(api, CHAT_ID, [photo(), item])).rejects.toThrow(
        new RegExp(`album cannot include ${item.kind}`),
      );
    }
    expect(sendMediaGroup).not.toHaveBeenCalled();
    expect(sendDocument).not.toHaveBeenCalled();
    expect(sendVoice).not.toHaveBeenCalled();
    expect(sendAudio).not.toHaveBeenCalled();
  });

  it("applies the photo cap and the upload cap inside an album", async () => {
    const { api, sendMediaGroup } = harness();
    const overPhoto = new Uint8Array(PHOTO_MAX_BYTES + 1);

    await expect(
      sendAlbum(api, CHAT_ID, [photo(), photo(overPhoto)]),
    ).rejects.toThrow(/photo exceeds 10 MB/);
    await sendAlbum(api, CHAT_ID, [photo(), video(overPhoto)]);

    const overUpload = new Uint8Array(UPLOAD_MAX_BYTES + 1);
    await expect(
      sendAlbum(api, CHAT_ID, [photo(), video(overUpload)]),
    ).rejects.toThrow(/video exceeds 50 MB/);
    expect(sendMediaGroup).toHaveBeenCalledOnce();
  });

  it("cuts an album caption to 1024 characters", async () => {
    const { api, sendMediaGroup } = harness();
    const caption = "б".repeat(CAPTION_MAX_LENGTH + 5);

    await sendAlbum(api, CHAT_ID, [photo(undefined, caption), video()]);

    const media = sendMediaGroup.mock.calls[0]?.[1] ?? [];
    expect(media[0]?.caption).toBe("б".repeat(CAPTION_MAX_LENGTH));
    expect(media[0]?.caption).toHaveLength(CAPTION_MAX_LENGTH);
  });
});

describe("FileSendApi", () => {
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("send-files must not call fetch");
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("accepts a grammY Api without calling Bot API", () => {
    const api = new Api("0:test");
    const narrow: FileSendApi = api;
    expect(typeof narrow.sendVoice).toBe("function");
    expect(typeof narrow.sendAudio).toBe("function");
    expect(typeof narrow.sendPhoto).toBe("function");
    expect(typeof narrow.sendVideo).toBe("function");
    expect(typeof narrow.sendDocument).toBe("function");
    expect(typeof narrow.sendMediaGroup).toBe("function");
    expect(fetch).not.toHaveBeenCalled();
  });
});

interface SendOptionsWithKeyboard {
  disableNotification?: boolean;
  reply_markup?: { inline_keyboard: unknown[] };
}

type _AlbumHasNoKeyboard = Exclude<keyof AlbumExtra, "disable_notification"> extends never
  ? true
  : never;
type _AlbumMediaIsPhotoOrVideo = AlbumMedia["type"] extends "photo" | "video" ? true : never;

const albumContract: [_AlbumHasNoKeyboard, _AlbumMediaIsPhotoOrVideo] = [true, true];
void albumContract;
