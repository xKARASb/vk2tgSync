/**
 * Short HTML fragments for the attachments of one VK message.
 *
 * Accepts a long-poll attachments object (`attach1_type`, and the nested
 * `attachments` JSON when the event carries it) or a `messages.getHistory`
 * attachments array. Ready URLs become links. An id with no URL becomes the
 * Russian word for that type. Bytes are never downloaded.
 *
 * `fragments` holds at most 10 media lines. `original` is the conversation
 * link and is not one of those lines: the Telegram formatter appends the same
 * link itself.
 */

const MAX_FRAGMENTS = 10;

/** Fallback when a photo size has no width and height. `base` is not here. */
const PHOTO_TYPE_ORDER = ["w", "z", "y", "x", "r", "q", "p", "o", "m", "s"] as const;

const TYPE_WORD: Record<string, string> = {
  photo: "фото",
  sticker: "стикер",
  doc: "файл",
  video: "видео",
  video_message: "видео",
  clip: "клип",
  audio: "аудио",
  audio_message: "голос",
  poll: "опрос",
  link: "ссылка",
  wall: "запись",
  wall_reply: "комментарий",
  gift: "подарок",
  graffiti: "граффити",
  market: "товар",
  market_album: "товар",
  story: "история",
  narrative: "история",
  call: "звонок",
  group_call: "звонок",
  podcast: "подкаст",
  article: "статья",
  audio_playlist: "плейлист",
  album: "альбом",
};

export interface AttachmentSummary {
  /** One HTML line per attachment, at most 10. Not escaped again by the formatter. */
  fragments: string[];
  /** Always the last line of the post: `https://web.vk.me/convo/{peerId}`. */
  original: string;
}

/**
 * Build HTML fragments for `attachments` and the link to `peerId`.
 * Does not throw on unknown attachment or photo size types.
 */
export function summarizeAttachments(attachments: unknown, peerId: number): AttachmentSummary {
  const id = Number.isSafeInteger(peerId) ? peerId : 0;
  return {
    fragments: collect(attachments).slice(0, MAX_FRAGMENTS),
    original: `<a href="https://web.vk.me/convo/${id}">оригинал</a>`,
  };
}

function collect(raw: unknown): string[] {
  if (typeof raw === "string") {
    const parsed = parseJson(raw);
    return parsed === undefined ? [] : collect(parsed);
  }
  if (Array.isArray(raw)) return fromApiList(raw);
  if (!isRecord(raw)) return [];
  if (isLongPoll(raw)) {
    const fromPoll = fromLongPoll(raw);
    if (fromPoll.length > 0) return fromPoll;
  }
  if (typeof raw.type === "string") {
    const one = fragmentFromApi(raw);
    return one === undefined ? [] : [one];
  }
  return [];
}

function isLongPoll(record: Record<string, unknown>): boolean {
  if (Object.hasOwn(record, "attachments")) return true;
  for (let index = 1; index <= MAX_FRAGMENTS; index += 1) {
    if (Object.hasOwn(record, `attach${index}_type`)) return true;
  }
  return false;
}

function fromLongPoll(record: Record<string, unknown>): string[] {
  if (Object.hasOwn(record, "attachments")) {
    const nested = unwrapList(record.attachments);
    if (nested && nested.length > 0) {
      const fragments = fromApiList(nested);
      if (fragments.length > 0) return fragments;
    }
  }

  const fragments: string[] = [];
  for (let index = 1; index <= MAX_FRAGMENTS; index += 1) {
    const type = record[`attach${index}_type`];
    if (typeof type !== "string" || type.length === 0) continue;
    fragments.push(wordFor(type, record[`attach${index}_kind`]));
  }
  return fragments;
}

function fromApiList(items: readonly unknown[]): string[] {
  const fragments: string[] = [];
  for (const item of items) {
    const fragment = fragmentFromApi(item);
    if (fragment === undefined) continue;
    fragments.push(fragment);
    if (fragments.length === MAX_FRAGMENTS) break;
  }
  return fragments;
}

function fragmentFromApi(item: unknown): string | undefined {
  if (!isRecord(item) || typeof item.type !== "string" || item.type.length === 0) {
    return undefined;
  }
  if (item.type === "photo") return photoFragment(item.photo);
  if (item.type === "sticker") return stickerFragment(item.sticker);
  if (item.type === "doc") return docFragment(item.doc);
  return wordFor(item.type, undefined);
}

function photoFragment(photo: unknown): string {
  const url = isRecord(photo) ? largestPhotoUrl(photo.sizes) : undefined;
  if (!url) return "фото";
  return linkLine("фото", url, "фото");
}

/**
 * Largest size by width * height when those fields exist.
 * Otherwise the first type in `w z y x r q p o m s` that has a url.
 * `base` and any other type are kept: the first remaining url is used.
 */
function largestPhotoUrl(sizes: unknown): string | undefined {
  if (!Array.isArray(sizes)) return undefined;

  const withUrl: { type: unknown; url: string; area?: number }[] = [];
  for (const size of sizes) {
    if (!isRecord(size)) continue;
    const url = httpUrl(size.url);
    if (!url) continue;
    const area = areaOf(size);
    withUrl.push(area === undefined ? { type: size.type, url } : { type: size.type, url, area });
  }
  if (withUrl.length === 0) return undefined;

  let best: { url: string; area: number } | undefined;
  for (const size of withUrl) {
    if (size.area === undefined) continue;
    if (!best || size.area > best.area) best = { url: size.url, area: size.area };
  }
  if (best) return best.url;

  for (const letter of PHOTO_TYPE_ORDER) {
    const found = withUrl.find((size) => size.type === letter);
    if (found) return found.url;
  }
  return withUrl[0]?.url;
}

function stickerFragment(sticker: unknown): string {
  if (!isRecord(sticker)) return "стикер";
  const url = largestImageUrl(sticker.images, sticker.images_with_background);
  if (!url) return "стикер";
  return linkLine("стикер", url, "стикер");
}

/**
 * Largest url across `images` and `images_with_background`.
 * When nothing has width and height, the last url in `images` is used,
 * then the last url in `images_with_background`. A sticker id is never turned into a URL.
 */
function largestImageUrl(images: unknown, withBackground: unknown): string | undefined {
  const sized: { url: string; area: number }[] = [];
  const imageFallback = collectStickerUrls(images, sized);
  const backgroundFallback = collectStickerUrls(withBackground, sized);

  let best: { url: string; area: number } | undefined;
  for (const image of sized) {
    if (!best || image.area > best.area) best = image;
  }
  if (best) return best.url;
  return imageFallback ?? backgroundFallback;
}

function collectStickerUrls(
  list: unknown,
  sized: { url: string; area: number }[],
): string | undefined {
  if (!Array.isArray(list)) return undefined;
  let lastPlain: string | undefined;
  for (const image of list) {
    if (!isRecord(image)) continue;
    const url = httpUrl(image.url);
    if (!url) continue;
    const area = areaOf(image);
    if (area === undefined) lastPlain = url;
    else sized.push({ url, area });
  }
  return lastPlain;
}

function docFragment(doc: unknown): string {
  if (!isRecord(doc)) return "файл";
  const title = oneLine(doc.title);
  const url = httpUrl(doc.url);
  if (url && title) return linkLine("файл", url, title);
  if (url) return linkLine("файл", url, "файл");
  if (title) return `файл: ${escapeHtml(title)}`;
  return "файл";
}

function wordFor(type: string, kind: unknown): string {
  if (kind === "audiomsg") return "голос";
  return TYPE_WORD[type] ?? "вложение";
}

function linkLine(label: string, url: string, text: string): string {
  return `${label}: <a href="${escapeAttr(url)}">${escapeHtml(text)}</a>`;
}

function areaOf(record: Record<string, unknown>): number | undefined {
  const { width, height } = record;
  if (typeof width !== "number" || typeof height !== "number") return undefined;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return undefined;
  }
  const area = width * height;
  if (!Number.isFinite(area) || area <= 0) return undefined;
  return area;
}

function oneLine(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const collapsed = value.replace(/\s+/g, " ").trim();
  return collapsed.length > 0 ? collapsed : undefined;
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

function escapeHtml(value: string): string {
  return value.replace(/[&<>]/g, (char) => {
    if (char === "&") return "&amp;";
    if (char === "<") return "&lt;";
    if (char === ">") return "&gt;";
    return char;
  });
}

function escapeAttr(value: string): string {
  return escapeHtml(value).replaceAll('"', "&quot;");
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
