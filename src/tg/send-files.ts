import { InputFile } from "grammy";

/**
 * Uploads bytes the caller already has. A later step reads them from disk;
 * this module does not read `DATA_DIR` and does not fetch a URL.
 * grammY `Api` satisfies `FileSendApi`. Tests pass a stub and never call Bot API.
 *
 * Each upload is an `InputFile`, so grammY sends multipart form data.
 * A voice message is that file, never a URL string. An album is 2 to 10
 * photos and videos sent with `sendMediaGroup`. Documents, audio, and voice
 * are refused in an album. A caption is cut to 1024 characters. A photo
 * larger than 10 MB is refused. Any other upload larger than 50 MB is refused.
 * `sendMediaGroup` is called without `reply_markup`.
 */

/** `sendPhoto` limit. Telegram's photo cap is 10 MiB. */
export const PHOTO_MAX_BYTES = 10 * 1024 * 1024;

/** `sendVoice`, `sendAudio`, `sendVideo`, `sendDocument`, and a video in an album. */
export const UPLOAD_MAX_BYTES = 50 * 1024 * 1024;

/** Telegram caption cap, counted in UTF-16 code units. */
export const CAPTION_MAX_LENGTH = 1024;

export const ALBUM_MIN_ITEMS = 2;
export const ALBUM_MAX_ITEMS = 10;

export type FileKind = "voice" | "audio" | "photo" | "video" | "document";

export interface OutboundBytes {
  kind: FileKind;
  /** Raw file contents. A string or a URL is rejected. */
  bytes: Uint8Array;
  /**
   * Name stored on the multipart part. Directory segments are dropped.
   * When omitted, a fixed name for `kind` is used (`voice.ogg`, `audio.mp3`,
   * `photo.jpg`, `video.mp4`, `file.bin`). Pass `voice.mp3` for an mp3 voice.
   */
  filename?: string;
  /** Plain text. Cut to {@link CAPTION_MAX_LENGTH} characters. */
  caption?: string;
  /** Seconds. Sent for voice, audio, and video. */
  duration?: number;
}

export interface SendOptions {
  /** Maps to `disable_notification`. Omitted when unset. */
  disableNotification?: boolean;
}

export interface SentFile {
  message_id: number;
  chat: { id: number };
}

/** Fields this module may pass besides the file. There is no `reply_markup`. */
export interface FileExtra {
  caption?: string;
  duration?: number;
  disable_notification?: boolean;
}

/** `sendMediaGroup` options. Telegram does not accept a keyboard here. */
export interface AlbumExtra {
  disable_notification?: boolean;
}

/** One photo in an album. `media` is an uploaded file, not a URL. */
export interface AlbumPhoto {
  type: "photo";
  media: InputFile;
  caption?: string;
}

/** One video in an album. `media` is an uploaded file, not a URL. */
export interface AlbumVideo {
  type: "video";
  media: InputFile;
  caption?: string;
  duration?: number;
}

export interface FileSendApi {
  sendVoice(chatId: number, voice: InputFile, extra?: FileExtra): Promise<SentFile>;
  sendAudio(chatId: number, audio: InputFile, extra?: FileExtra): Promise<SentFile>;
  sendPhoto(chatId: number, photo: InputFile, extra?: FileExtra): Promise<SentFile>;
  sendVideo(chatId: number, video: InputFile, extra?: FileExtra): Promise<SentFile>;
  sendDocument(chatId: number, document: InputFile, extra?: FileExtra): Promise<SentFile>;
  sendMediaGroup(
    chatId: number,
    media: readonly (AlbumPhoto | AlbumVideo)[],
    extra?: AlbumExtra,
  ): Promise<SentFile[]>;
}

const KINDS = new Set<string>(["voice", "audio", "photo", "video", "document"]);

const DEFAULT_FILENAME: Record<FileKind, string> = {
  voice: "voice.ogg",
  audio: "audio.mp3",
  photo: "photo.jpg",
  video: "video.mp4",
  document: "file.bin",
};

/**
 * Send one file with the method that matches `file.kind`.
 * The upload is an `InputFile` built from `file.bytes`.
 */
export async function sendFile(
  api: FileSendApi,
  chatId: number,
  file: OutboundBytes,
  options?: SendOptions,
): Promise<SentFile> {
  assertSafeInteger(chatId, "chatId");
  const kind = assertKind(file.kind);
  const input = inputFile(kind, file);
  const extra = fileExtra(kind, file, options);
  switch (kind) {
    case "voice":
      return api.sendVoice(chatId, input, extra);
    case "audio":
      return api.sendAudio(chatId, input, extra);
    case "photo":
      return api.sendPhoto(chatId, input, extra);
    case "video":
      return api.sendVideo(chatId, input, extra);
    case "document":
      return api.sendDocument(chatId, input, extra);
  }
}

/**
 * Send one album with `sendMediaGroup`.
 * Requires 2 to 10 items, each a photo or a video. The third argument has no keyboard.
 */
export async function sendAlbum(
  api: FileSendApi,
  chatId: number,
  items: readonly OutboundBytes[],
  options?: SendOptions,
): Promise<SentFile[]> {
  assertSafeInteger(chatId, "chatId");
  if (!Array.isArray(items)) {
    throw new TypeError("album items must be an array");
  }
  if (items.length < ALBUM_MIN_ITEMS || items.length > ALBUM_MAX_ITEMS) {
    throw new RangeError(
      `album must contain ${ALBUM_MIN_ITEMS} to ${ALBUM_MAX_ITEMS} photos or videos`,
    );
  }
  const media = items.map((item) => albumItem(item));
  return api.sendMediaGroup(chatId, media, albumExtra(options));
}

function albumItem(item: OutboundBytes): AlbumPhoto | AlbumVideo {
  if (item.kind !== "photo" && item.kind !== "video") {
    throw new TypeError(`album cannot include ${item.kind}`);
  }
  const input = inputFile(item.kind, item);
  const caption = clipCaption(item.caption);
  if (item.kind === "photo") {
    const photo: AlbumPhoto = { type: "photo", media: input };
    if (caption !== undefined) photo.caption = caption;
    return photo;
  }
  const video: AlbumVideo = { type: "video", media: input };
  if (caption !== undefined) video.caption = caption;
  const duration = readDuration(item.duration);
  if (duration !== undefined) video.duration = duration;
  return video;
}

function inputFile(kind: FileKind, file: OutboundBytes): InputFile {
  const bytes = readBytes(file.bytes);
  assertWithinLimit(kind, bytes);
  // The first argument is the buffer. A URL string would not be multipart.
  return new InputFile(bytes, fileName(kind, file.filename));
}

function fileExtra(kind: FileKind, file: OutboundBytes, options: SendOptions | undefined): FileExtra {
  const extra: FileExtra = {};
  const caption = clipCaption(file.caption);
  if (caption !== undefined) extra.caption = caption;
  if (kind === "voice" || kind === "audio" || kind === "video") {
    const duration = readDuration(file.duration);
    if (duration !== undefined) extra.duration = duration;
  }
  if (options?.disableNotification !== undefined) {
    extra.disable_notification = options.disableNotification;
  }
  return extra;
}

function albumExtra(options: SendOptions | undefined): AlbumExtra {
  const extra: AlbumExtra = {};
  if (options?.disableNotification !== undefined) {
    extra.disable_notification = options.disableNotification;
  }
  return extra;
}

function readBytes(bytes: unknown): Uint8Array {
  if (typeof bytes === "string" || bytes instanceof URL) {
    throw new TypeError("file bytes must be a byte buffer, not a URL");
  }
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError("file bytes must be a byte buffer");
  }
  return bytes;
}

function assertWithinLimit(kind: FileKind, bytes: Uint8Array): void {
  const limit = kind === "photo" ? PHOTO_MAX_BYTES : UPLOAD_MAX_BYTES;
  if (bytes.byteLength > limit) {
    throw new RangeError(`${kind} exceeds ${kind === "photo" ? "10 MB" : "50 MB"}`);
  }
}

function clipCaption(caption: string | undefined): string | undefined {
  if (caption === undefined) return undefined;
  if (typeof caption !== "string") {
    throw new TypeError("caption must be a string");
  }
  if (caption.length === 0) return undefined;
  if (caption.length <= CAPTION_MAX_LENGTH) return caption;
  let end = CAPTION_MAX_LENGTH;
  const last = caption.charCodeAt(end - 1);
  // Drop a dangling high surrogate so the cut stays valid UTF-16.
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return caption.slice(0, end);
}

function readDuration(duration: number | undefined): number | undefined {
  if (duration === undefined) return undefined;
  if (typeof duration !== "number" || !Number.isSafeInteger(duration) || duration < 0) {
    throw new TypeError("duration must be a non-negative safe integer");
  }
  return duration;
}

function fileName(kind: FileKind, filename: string | undefined): string {
  const fallback = DEFAULT_FILENAME[kind];
  if (filename === undefined) return fallback;
  if (typeof filename !== "string") {
    throw new TypeError("filename must be a string");
  }
  const segment = filename.split(/[/\\]/).pop()?.trim() ?? "";
  if (segment.length === 0 || segment === "." || segment === "..") return fallback;
  return segment;
}

function assertKind(kind: string): FileKind {
  if (!KINDS.has(kind)) {
    throw new TypeError("kind must be voice, audio, photo, video, or document");
  }
  return kind as FileKind;
}

function assertSafeInteger(value: number, name: string): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new TypeError(`${name} must be a safe integer`);
  }
}
