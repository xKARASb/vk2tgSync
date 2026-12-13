/**
 * Fill download URLs and poll objects that a first parse left out.
 *
 * `parseMedia` reads the event. When every file attachment already has a
 * download URL and every poll already has its object, `getById` is not
 * called. Otherwise `getById` runs once for this `vkMessageId` and the
 * loaded message is parsed again. One call covers the whole message, not
 * each attachment. A rejection is not thrown: the first parse is returned.
 *
 * File attachments are voice, photo, video (a circle is `shape:
 * "video_message"`), sticker, graffiti, and doc. A poll needs `question`
 * (possibly empty) and has no file URL. Nothing is downloaded and nothing
 * is written to disk.
 */

import { parseMedia, type ParsedMedia } from "./media.js";

export interface ResolveMediaInput {
  /** Attachments array from history, or a long-poll attachments object. */
  attachments: unknown;
  /** VK message id. Not an attachment id and not a peer id. */
  vkMessageId: number;
  /**
   * `messages.getById` for one message. Resolves to the raw message object
   * (`VkMethods.getMessageById` does). Called at most once.
   */
  getById: (vkMessageId: number) => Promise<unknown>;
}

/**
 * Parse `attachments`, and when a file URL or a poll object is missing,
 * load the message once and parse that instead.
 */
export async function resolveMedia(input: ResolveMediaInput): Promise<ParsedMedia[]> {
  const parsed = parseMedia(input.attachments);
  if (!needsGetById(parsed)) return parsed;

  let loaded: unknown;
  try {
    loaded = await input.getById(input.vkMessageId);
  } catch {
    return parsed;
  }
  return parseMedia(loaded);
}

function needsGetById(items: readonly ParsedMedia[]): boolean {
  return items.some(missingData);
}

/**
 * A poll object is present when `question` is a string, including `""`.
 * An id-only poll has no `question`. Every other stored kind is a file and
 * needs `downloadUrl`. `video_message` is `kind: "video"`.
 */
function missingData(item: ParsedMedia): boolean {
  switch (item.model.kind) {
    case "poll":
      return typeof item.model.question !== "string";
    case "voice":
    case "photo":
    case "video":
    case "sticker":
    case "graffiti":
    case "doc":
      return item.downloadUrl === undefined || item.downloadUrl.length === 0;
    default: {
      const unexpected: never = item.model;
      return unexpected;
    }
  }
}
