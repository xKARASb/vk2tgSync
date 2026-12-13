/**
 * Stable media model for one VK message.
 *
 * Accepts the `attachments` array from `messages.getHistory` or a long-poll
 * attachments object (`attachN_type`, `attachN` as `{ownerId}_{id}`, and the
 * nested `attachments` JSON when the event carries it). Unknown types,
 * including `audio` and `clip`, are skipped.
 *
 * Each result is the record stored in `messages.media` plus a download URL
 * that is not part of that record. The model has no file URL, `access_key`,
 * `embed_hash`, CDN signature, or disk path. A poll has no download URL.
 * Nothing is downloaded and nothing is written to disk.
 *
 * A long-poll id with no nested object still returns identifiers. Fields the
 * id does not carry are left off, so a later read can tell the payload was
 * not in the event. Nested JSON wins over those ids when it yields an item.
 */

/** Fallback when a photo size has no width and height. `base` is not here. */
const PHOTO_TYPE_ORDER = ["w", "z", "y", "x", "r", "q", "p", "o", "m", "s"] as const;

const MP4_KEY = /^mp4_(\d+)$/;

export interface VoiceModel {
  kind: "voice";
  ownerId: number;
  id: number;
  /** Seconds. Absent when the event only carried an id. */
  duration?: number;
  /** Set only when `transcript_state` is `done`. */
  transcript?: string;
}

export interface PhotoModel {
  kind: "photo";
  ownerId: number;
  id: number;
  /** Pixels of the size chosen for download. Absent on an id-only event. */
  width?: number;
  height?: number;
}

export interface VideoModel {
  kind: "video";
  ownerId: number;
  id: number;
  /** `video_message` is a circle. The stored kind stays `video`. */
  shape: "video" | "video_message";
  duration?: number;
  width?: number;
  height?: number;
  title?: string;
  /** `vk.ru` or `vkvideo.ru` page. Not an m3u8 and not the mp4. */
  playerUrl?: string;
}

export interface StickerModel {
  kind: "sticker";
  stickerId: number;
  productId?: number;
}

export interface GraffitiModel {
  kind: "graffiti";
  ownerId: number;
  id: number;
  width?: number;
  height?: number;
}

export interface DocModel {
  kind: "doc";
  ownerId: number;
  id: number;
  title?: string;
  /** Bytes. */
  size?: number;
  ext?: string;
}

export interface PollAnswer {
  id: number;
  text: string;
  votes: number;
  rate: number;
}

export interface PollModel {
  kind: "poll";
  ownerId: number;
  pollId: number;
  /** Absent on an id-only event. Present, possibly empty, for a poll object. */
  question?: string;
  anonymous?: boolean;
  multiple?: boolean;
  closed?: boolean;
  canVote?: boolean;
  disableUnvote?: boolean;
  isBoard?: boolean;
  votes?: number;
  answerIds?: number[];
  answers?: PollAnswer[];
}

export type MediaModel =
  | VoiceModel
  | PhotoModel
  | VideoModel
  | StickerModel
  | GraffitiModel
  | DocModel
  | PollModel;

export interface ParsedMedia {
  /** One element of the JSON stored in `messages.media`. */
  model: MediaModel;
  /**
   * File URL for a later download. Omitted for a poll and when the event
   * had no file URL. Never copied onto `model`.
   */
  downloadUrl?: string;
}

/**
 * Parse one message's attachments into models and download URLs.
 * Does not throw on unknown types, broken JSON, or odd sizes.
 */
export function parseMedia(attachments: unknown): ParsedMedia[] {
  return collect(attachments);
}

function collect(raw: unknown): ParsedMedia[] {
  if (typeof raw === "string") {
    const parsed = parseJson(raw);
    return parsed === undefined ? [] : collect(parsed);
  }
  if (Array.isArray(raw)) return fromApiList(raw);
  if (!isRecord(raw)) return [];
  if (isLongPoll(raw)) return fromLongPoll(raw);
  if (typeof raw.type === "string") {
    const one = fromApiItem(raw);
    return one === undefined ? [] : [one];
  }
  return [];
}

function isLongPoll(record: Record<string, unknown>): boolean {
  if (Object.hasOwn(record, "attachments")) return true;
  for (const key of Object.keys(record)) {
    if (/^attach\d+_type$/.test(key)) return true;
  }
  return false;
}

function fromLongPoll(record: Record<string, unknown>): ParsedMedia[] {
  if (Object.hasOwn(record, "attachments")) {
    const nested = unwrapList(record.attachments);
    if (nested) {
      const parsed = fromApiList(nested);
      if (parsed.length > 0) return parsed;
    }
  }
  return fromAttachKeys(record);
}

function fromAttachKeys(record: Record<string, unknown>): ParsedMedia[] {
  const indexes: number[] = [];
  for (const key of Object.keys(record)) {
    const match = /^attach(\d+)_type$/.exec(key);
    if (!match) continue;
    const index = Number(match[1]);
    if (Number.isSafeInteger(index) && index > 0) indexes.push(index);
  }
  indexes.sort((left, right) => left - right);

  const parsed: ParsedMedia[] = [];
  for (const index of indexes) {
    const type = record[`attach${index}_type`];
    if (typeof type !== "string" || type.length === 0) continue;
    const item = fromAttachId(
      type,
      record[`attach${index}`],
      record[`attach${index}_kind`],
      record[`attach${index}_product_id`],
    );
    if (item) parsed.push(item);
  }
  return parsed;
}

function fromAttachId(
  type: string,
  raw: unknown,
  kind: unknown,
  productRaw: unknown,
): ParsedMedia | undefined {
  if (type === "doc" && kind === "audiomsg") return idOnly(voiceId, raw);
  if (type === "doc" && kind === "graffiti") return idOnly(graffitiId, raw);
  if (type === "audio_message") return idOnly(voiceId, raw);
  if (type === "photo") return idOnly(photoId, raw);
  if (type === "video") return idOnly((ids) => videoId(ids, "video"), raw);
  if (type === "video_message") return idOnly((ids) => videoId(ids, "video_message"), raw);
  if (type === "sticker") return stickerIdOnly(raw, productRaw);
  if (type === "graffiti") return idOnly(graffitiId, raw);
  if (type === "doc") return idOnly(docId, raw);
  if (type === "poll") return idOnly(pollId, raw);
  return undefined;
}

function idOnly(
  build: (ids: OwnerAndId) => ParsedMedia,
  raw: unknown,
): ParsedMedia | undefined {
  const ids = ownerAndId(attachString(raw));
  return ids === undefined ? undefined : build(ids);
}

interface OwnerAndId {
  ownerId: number;
  id: number;
}

function voiceId(ids: OwnerAndId): ParsedMedia {
  return { model: { kind: "voice", ownerId: ids.ownerId, id: ids.id } };
}

function photoId(ids: OwnerAndId): ParsedMedia {
  return { model: { kind: "photo", ownerId: ids.ownerId, id: ids.id } };
}

function videoId(ids: OwnerAndId, shape: VideoModel["shape"]): ParsedMedia {
  return { model: { kind: "video", ownerId: ids.ownerId, id: ids.id, shape } };
}

function graffitiId(ids: OwnerAndId): ParsedMedia {
  return { model: { kind: "graffiti", ownerId: ids.ownerId, id: ids.id } };
}

function docId(ids: OwnerAndId): ParsedMedia {
  return { model: { kind: "doc", ownerId: ids.ownerId, id: ids.id } };
}

function pollId(ids: OwnerAndId): ParsedMedia {
  return { model: { kind: "poll", ownerId: ids.ownerId, pollId: ids.id } };
}

/**
 * A sticker id has no owner. `images` are absent on this path, so the
 * download URL is the PNG template. The id string may be `{productId}_{stickerId}`.
 */
function stickerIdOnly(raw: unknown, productRaw: unknown): ParsedMedia | undefined {
  const value = attachString(raw);
  if (value === undefined) return undefined;

  let stickerId: number | undefined;
  let productId = productIdOf(productRaw);
  if (/^\d+$/.test(value)) {
    stickerId = safeInteger(Number(value));
  } else {
    const parts = value.split("_");
    if (parts.length >= 2 && /^\d+$/.test(parts[0] ?? "") && /^\d+$/.test(parts[1] ?? "")) {
      const product = safeInteger(Number(parts[0]));
      const sticker = safeInteger(Number(parts[1]));
      if (product === undefined || sticker === undefined) return undefined;
      if (productId === undefined) productId = product;
      stickerId = sticker;
    }
  }
  if (stickerId === undefined) return undefined;

  const model: StickerModel = { kind: "sticker", stickerId };
  if (productId !== undefined) model.productId = productId;
  return { model, downloadUrl: stickerFallback(stickerId) };
}

function fromApiList(items: readonly unknown[]): ParsedMedia[] {
  const parsed: ParsedMedia[] = [];
  for (const item of items) {
    const one = fromApiItem(item);
    if (one) parsed.push(one);
  }
  return parsed;
}

function fromApiItem(item: unknown): ParsedMedia | undefined {
  if (!isRecord(item) || typeof item.type !== "string" || item.type.length === 0) {
    return undefined;
  }
  switch (item.type) {
    case "audio_message":
      return fromVoice(item.audio_message);
    case "photo":
      return fromPhoto(item.photo);
    case "video":
      return fromVideo(item.video, videoShape(item.video));
    case "video_message":
      return fromVideo(recordOr(item.video_message, item.video), "video_message");
    case "sticker":
      return fromSticker(item.sticker);
    case "graffiti":
      return fromGraffiti(item.graffiti);
    case "doc":
      return fromDoc(item.doc);
    case "poll":
      return fromPoll(item.poll);
    default:
      return undefined;
  }
}

function fromVoice(raw: unknown): ParsedMedia | undefined {
  if (!isRecord(raw)) return undefined;
  const ownerId = integer(raw.owner_id);
  const id = integer(raw.id);
  if (ownerId === undefined || id === undefined) return undefined;

  const model: VoiceModel = { kind: "voice", ownerId, id };
  const duration = nonNegativeInt(raw.duration);
  if (duration !== undefined) model.duration = duration;
  if (raw.transcript_state === "done") {
    const transcript = text(raw.transcript);
    if (transcript !== undefined) model.transcript = transcript;
  }

  const downloadUrl = fileUrl(raw.link_ogg) ?? fileUrl(raw.link_mp3);
  return downloadUrl === undefined ? { model } : { model, downloadUrl };
}

function fromPhoto(raw: unknown): ParsedMedia | undefined {
  if (!isRecord(raw)) return undefined;
  const ownerId = integer(raw.owner_id);
  const id = integer(raw.id);
  if (ownerId === undefined || id === undefined) return undefined;

  const chosen = largestPhoto(raw);
  const model: PhotoModel = { kind: "photo", ownerId, id };
  assignSize(model, chosen.width, chosen.height);
  return withDownload({ model }, chosen.url);
}

function fromVideo(raw: unknown, shape: VideoModel["shape"]): ParsedMedia | undefined {
  if (!isRecord(raw)) return undefined;
  const ownerId = integer(raw.owner_id);
  const id = integer(raw.id);
  if (ownerId === undefined || id === undefined) return undefined;

  const duration = nonNegativeInt(raw.duration);
  const width = positiveInt(raw.width);
  const height = positiveInt(raw.height);
  const title = text(raw.title);
  const playerUrl = playerPage(raw.player) ?? playerPage(raw.direct_url);
  const model: VideoModel = {
    kind: "video",
    ownerId,
    id,
    ...(duration !== undefined ? { duration } : {}),
    ...(width !== undefined && height !== undefined ? { width, height } : {}),
    shape,
    ...(title !== undefined ? { title } : {}),
    ...(playerUrl !== undefined ? { playerUrl } : {}),
  };

  return withDownload({ model }, bestMp4(raw.files));
}

function fromSticker(raw: unknown): ParsedMedia | undefined {
  if (!isRecord(raw)) return undefined;
  const stickerId = integer(raw.sticker_id);
  if (stickerId === undefined) return undefined;

  const model: StickerModel = { kind: "sticker", stickerId };
  const productId = integer(raw.product_id);
  if (productId !== undefined) model.productId = productId;

  const image = largestImageUrl(raw.images, raw.images_with_background);
  return { model, downloadUrl: image ?? stickerFallback(stickerId) };
}

function fromGraffiti(raw: unknown): ParsedMedia | undefined {
  if (!isRecord(raw)) return undefined;
  const ownerId = integer(raw.owner_id);
  const id = integer(raw.id);
  if (ownerId === undefined || id === undefined) return undefined;

  const model: GraffitiModel = { kind: "graffiti", ownerId, id };
  assignSize(model, positiveInt(raw.width), positiveInt(raw.height));
  return withDownload({ model }, fileUrl(raw.url));
}

function fromDoc(raw: unknown): ParsedMedia | undefined {
  if (!isRecord(raw)) return undefined;
  const ownerId = integer(raw.owner_id);
  const id = integer(raw.id);
  if (ownerId === undefined || id === undefined) return undefined;

  const model: DocModel = { kind: "doc", ownerId, id };
  if (typeof raw.title === "string") model.title = raw.title.trim();
  const size = nonNegativeInt(raw.size);
  if (size !== undefined) model.size = size;
  if (typeof raw.ext === "string") model.ext = raw.ext.trim().replace(/^\./, "");
  return withDownload({ model }, fileUrl(raw.url));
}

function fromPoll(raw: unknown): ParsedMedia | undefined {
  if (!isRecord(raw)) return undefined;
  const ownerId = integer(raw.owner_id);
  const pollId = integer(raw.id);
  if (ownerId === undefined || pollId === undefined) return undefined;

  const model: PollModel = {
    kind: "poll",
    ownerId,
    pollId,
    question: typeof raw.question === "string" ? raw.question.trim() : "",
    anonymous: flag(raw.anonymous),
    multiple: flag(raw.multiple),
    closed: flag(raw.closed),
    canVote: flag(raw.can_vote),
    disableUnvote: flag(raw.disable_unvote),
    isBoard: flag(raw.is_board),
    votes: nonNegativeInt(raw.votes) ?? 0,
    answerIds: integerList(raw.answer_ids),
    answers: pollAnswers(raw.answers),
  };
  return { model };
}

function pollAnswers(raw: unknown): PollAnswer[] {
  if (!Array.isArray(raw)) return [];
  const answers: PollAnswer[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const id = integer(item.id);
    if (id === undefined) continue;
    answers.push({
      id,
      text: typeof item.text === "string" ? item.text.trim() : "",
      votes: nonNegativeInt(item.votes) ?? 0,
      rate: finite(item.rate) ?? 0,
    });
  }
  return answers;
}

function videoShape(raw: unknown): VideoModel["shape"] {
  return isRecord(raw) && raw.type === "video_message" ? "video_message" : "video";
}

function recordOr(primary: unknown, fallback: unknown): unknown {
  return isRecord(primary) ? primary : fallback;
}

interface SizeChoice {
  url?: string;
  width?: number;
  height?: number;
}

function largestPhoto(photo: Record<string, unknown>): SizeChoice {
  const candidates: SizedUrl[] = [];
  if (Array.isArray(photo.sizes)) {
    for (const size of photo.sizes) {
      if (!isRecord(size)) continue;
      const sized = sizedUrl(size);
      if (sized) candidates.push(sized);
    }
  }
  if (isRecord(photo.orig_photo)) {
    const sized = sizedUrl(photo.orig_photo);
    if (sized) candidates.push(sized);
  }

  const best = pickPhoto(candidates);
  return {
    url: best?.url,
    width: best?.width ?? positiveInt(photo.width),
    height: best?.height ?? positiveInt(photo.height),
  };
}

/**
 * Largest area wins, and `orig_photo` competes with `sizes`.
 * Without dimensions, the first `w z y x r q p o m s` url is used.
 * `base` is kept for that last step, so an orig base url still works.
 */
function pickPhoto(candidates: readonly SizedUrl[]): SizedUrl | undefined {
  if (candidates.length === 0) return undefined;
  let best: SizedUrl | undefined;
  let bestArea = 0;
  for (const candidate of candidates) {
    const area = candidate.area;
    if (area === undefined) continue;
    if (!best || area > bestArea) {
      best = candidate;
      bestArea = area;
    }
  }
  if (best) return best;
  for (const letter of PHOTO_TYPE_ORDER) {
    const found = candidates.find((candidate) => candidate.type === letter);
    if (found) return found;
  }
  return candidates[0];
}

/**
 * Highest `mp4_{height}` that is a file URL. `hls`, `dash`, and `dash_sep`
 * are not candidates: the key has to be `mp4_` plus digits.
 */
function bestMp4(files: unknown): string | undefined {
  if (!isRecord(files)) return undefined;
  let best: { height: number; url: string } | undefined;
  for (const [key, value] of Object.entries(files)) {
    const match = MP4_KEY.exec(key);
    if (!match) continue;
    const url = fileUrl(value);
    if (!url) continue;
    const height = Number(match[1]);
    if (!Number.isSafeInteger(height)) continue;
    if (!best || height > best.height) best = { height, url };
  }
  return best?.url;
}

/**
 * Largest url across `images` and `images_with_background`.
 * `animation_url` is JSON and is not read here.
 * When nothing has width and height, the last url in `images` is used,
 * then the last url in `images_with_background`.
 */
function largestImageUrl(images: unknown, withBackground: unknown): string | undefined {
  const sized: { url: string; area: number }[] = [];
  const imageFallback = collectImageUrls(images, sized);
  const backgroundFallback = collectImageUrls(withBackground, sized);
  let best: { url: string; area: number } | undefined;
  for (const image of sized) {
    if (!best || image.area > best.area) best = image;
  }
  if (best) return best.url;
  return imageFallback ?? backgroundFallback;
}

function collectImageUrls(
  list: unknown,
  sized: { url: string; area: number }[],
): string | undefined {
  if (!Array.isArray(list)) return undefined;
  let lastPlain: string | undefined;
  for (const image of list) {
    if (!isRecord(image)) continue;
    const url = fileUrl(image.url);
    if (!url) continue;
    const area = areaOf(image);
    if (area === undefined) lastPlain = url;
    else sized.push({ url, area });
  }
  return lastPlain;
}

function stickerFallback(stickerId: number): string {
  return `https://vk.ru/sticker/1-${stickerId}-512b`;
}

/** A watch page. File hosts and playlists stay out of `playerUrl`. */
function playerPage(value: unknown): string | undefined {
  const url = httpUrl(value);
  if (!url) return undefined;
  if (isPlaylist(url)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (!isPlayerHost(parsed.hostname)) return undefined;
  const path = parsed.pathname.toLowerCase();
  if (path.endsWith(".mp4") || path.endsWith(".webm") || path.endsWith(".mpd")) return undefined;
  return url;
}

function isPlayerHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === "vk.ru" ||
    host.endsWith(".vk.ru") ||
    host === "vkvideo.ru" ||
    host.endsWith(".vkvideo.ru")
  );
}

interface SizedUrl {
  type: unknown;
  url: string;
  width?: number;
  height?: number;
  area?: number;
}

function sizedUrl(record: Record<string, unknown>): SizedUrl | undefined {
  const url = fileUrl(record.url);
  if (!url) return undefined;
  const width = positiveInt(record.width);
  const height = positiveInt(record.height);
  const sized: SizedUrl = { type: record.type, url };
  if (width !== undefined && height !== undefined) {
    const area = width * height;
    if (Number.isFinite(area) && area > 0) {
      sized.width = width;
      sized.height = height;
      sized.area = area;
    }
  }
  return sized;
}

function assignSize(
  model: { width?: number; height?: number },
  width: number | undefined,
  height: number | undefined,
): void {
  if (width === undefined || height === undefined) return;
  model.width = width;
  model.height = height;
}

function withDownload(parsed: ParsedMedia, downloadUrl: string | undefined): ParsedMedia {
  return downloadUrl === undefined ? parsed : { ...parsed, downloadUrl };
}

function areaOf(record: Record<string, unknown>): number | undefined {
  const width = positiveInt(record.width);
  const height = positiveInt(record.height);
  if (width === undefined || height === undefined) return undefined;
  const area = width * height;
  if (!Number.isFinite(area) || area <= 0) return undefined;
  return area;
}

/**
 * `{ownerId}_{id}`. Anything after the id, such as an access key, is ignored
 * and is not returned.
 */
function ownerAndId(value: string | undefined): OwnerAndId | undefined {
  if (value === undefined) return undefined;
  const parts = value.split("_");
  if (parts.length < 2) return undefined;
  if (!/^-?\d+$/.test(parts[0] ?? "") || !/^\d+$/.test(parts[1] ?? "")) return undefined;
  const ownerId = safeInteger(Number(parts[0]));
  const id = safeInteger(Number(parts[1]));
  if (ownerId === undefined || id === undefined) return undefined;
  return { ownerId, id };
}

function attachString(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  return undefined;
}

function productIdOf(value: unknown): number | undefined {
  const numeric = integer(value);
  if (numeric !== undefined) return numeric;
  if (typeof value !== "string" || !/^-?\d+$/.test(value.trim())) return undefined;
  return safeInteger(Number(value.trim()));
}

function integerList(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  const ids: number[] = [];
  for (const item of value) {
    const id = integer(item);
    if (id !== undefined) ids.push(id);
  }
  return ids;
}

function flag(value: unknown): boolean {
  return value === true || value === 1 || value === "1";
}

function text(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function integer(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
}

function safeInteger(value: number): number | undefined {
  return Number.isSafeInteger(value) ? value : undefined;
}

function nonNegativeInt(value: unknown): number | undefined {
  const parsed = integer(value);
  return parsed !== undefined && parsed >= 0 ? parsed : undefined;
}

function positiveInt(value: unknown): number | undefined {
  const parsed = integer(value);
  return parsed !== undefined && parsed > 0 ? parsed : undefined;
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function fileUrl(value: unknown): string | undefined {
  const url = httpUrl(value);
  if (!url || isPlaylist(url)) return undefined;
  return url;
}

function isPlaylist(url: string): boolean {
  const lower = url.toLowerCase();
  return lower.includes(".m3u8") || lower.includes(".mpd");
}

function httpUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!/^https?:\/\/\S+$/i.test(trimmed)) return undefined;
  if (trimmed.includes("<") || trimmed.includes(">") || trimmed.includes('"')) return undefined;
  for (let index = 0; index < trimmed.length; index += 1) {
    if (trimmed.charCodeAt(index) < 32) return undefined;
  }
  return trimmed;
}

function unwrapList(value: unknown): unknown[] | undefined {
  const parsed = typeof value === "string" ? parseJson(value) : value;
  return Array.isArray(parsed) ? parsed : undefined;
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
