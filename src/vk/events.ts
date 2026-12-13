/** One VK message, from a long-poll update or a `messages.getHistory` item. */
export interface Inbound {
  peerId: number;
  vkMessageId: number;
  conversationMessageId?: number;
  /** Long-poll flag 2, or `out === 1` on a history item. */
  outgoing: boolean;
  /** Long-poll bits 128 or 131072, or `deleted` on a history item. */
  deleted: boolean;
  /** `source_act` on a long-poll extra, or `action` on a history item. */
  service: boolean;
  /** Unix seconds. */
  sentAt: number;
  /** Text with `<br>` turned into newlines and VK entities decoded. */
  text: string;
  senderVkId?: number;
  randomId?: number;
  /** Raw long-poll attachments object or the history `attachments` array. */
  attachments?: unknown;
  /** Title carried on the event. Not the source of truth for the chat name. */
  titleHint?: string;
}

export interface ParseVkEventOptions {
  /** Account id. Author of an outgoing message that has no `from` / `from_id`. */
  selfId?: number;
}

const FLAG_OUTGOING = 2;
const FLAG_DELETED = 128;
const FLAG_DELETED_FOR_ALL = 131072;
const CHAT_PEER_MIN = 2_000_000_000;

/**
 * Parse one long-poll update or one `messages.getHistory` item.
 * Event 4 (official layout and the legacy 7-field row) and event 10004 of
 * length 12 or more become an Inbound. A short row or any other code is null.
 */
export function parseVkEvent(
  event: unknown,
  options?: ParseVkEventOptions,
): Inbound | null {
  const selfId = integer(options?.selfId);
  if (Array.isArray(event)) return parseUpdate(event, selfId);
  if (isRecord(event)) return parseHistoryMessage(event, selfId);
  return null;
}

function parseUpdate(update: unknown[], selfId: number | undefined): Inbound | null {
  if (update[0] === 4) return parseEvent4(update, selfId);
  if (update[0] === 10004) return parseEvent10004(update, selfId);
  return null;
}

function parseEvent4(update: unknown[], selfId: number | undefined): Inbound | null {
  const vkMessageId = integer(update[1]);
  const flags = integer(update[2]);
  const peerId = integer(update[3]);
  const sentAt = integer(update[4]);
  if (
    vkMessageId === undefined ||
    flags === undefined ||
    peerId === undefined ||
    sentAt === undefined
  ) {
    return null;
  }

  const fifth = update[5];
  const sixth = update[6];
  // Legacy 7-tuple: index 5 is the chat title and index 6 is the text.
  if (typeof fifth === "string" && typeof sixth === "string") {
    const outgoing = hasFlag(flags, FLAG_OUTGOING);
    return inbound({
      peerId,
      vkMessageId,
      outgoing,
      deleted: isDeleted(flags),
      service: false,
      sentAt,
      text: decodeVkText(sixth),
      senderVkId: senderId(undefined, peerId, outgoing, selfId),
      titleHint: titleHint(fifth),
    });
  }

  if (typeof fifth !== "string") return null;

  const extra = isRecord(sixth) ? sixth : undefined;
  const outgoing = hasFlag(flags, FLAG_OUTGOING);
  return inbound({
    peerId,
    vkMessageId,
    outgoing,
    deleted: isDeleted(flags),
    service: hasSourceAct(extra),
    sentAt,
    text: decodeVkText(fifth),
    senderVkId: senderId(extra?.from, peerId, outgoing, selfId),
    randomId: integer(update[8]),
    attachments: update.length > 7 ? update[7] : undefined,
    titleHint: titleHint(extra?.title),
  });
}

function parseEvent10004(update: unknown[], selfId: number | undefined): Inbound | null {
  if (update.length < 12) return null;

  const conversationMessageId = integer(update[1]);
  const flags = integer(update[2]);
  const peerId = integer(update[4]);
  const sentAt = integer(update[5]);
  const text = update[6];
  const vkMessageId = integer(update[10]);
  if (
    conversationMessageId === undefined ||
    flags === undefined ||
    peerId === undefined ||
    sentAt === undefined ||
    vkMessageId === undefined ||
    typeof text !== "string"
  ) {
    return null;
  }

  const additional = isRecord(update[7]) ? update[7] : undefined;
  const outgoing = hasFlag(flags, FLAG_OUTGOING);
  return inbound({
    peerId,
    vkMessageId,
    conversationMessageId,
    outgoing,
    deleted: isDeleted(flags),
    service: hasSourceAct(additional),
    sentAt,
    text: decodeVkText(text),
    senderVkId: senderId(additional?.from, peerId, outgoing, selfId),
    randomId: integer(update[9]),
    attachments: update[8],
    titleHint: titleHint(additional?.title),
  });
}

function parseHistoryMessage(
  message: Record<string, unknown>,
  selfId: number | undefined,
): Inbound | null {
  const vkMessageId = integer(message.id);
  const peerId = integer(message.peer_id);
  const sentAt = integer(message.date);
  if (vkMessageId === undefined || peerId === undefined || sentAt === undefined) {
    return null;
  }

  let text = "";
  if (message.text !== undefined && message.text !== null) {
    if (typeof message.text !== "string") return null;
    text = decodeVkText(message.text);
  }

  const outgoing = message.out === 1 || message.out === true;
  return inbound({
    peerId,
    vkMessageId,
    conversationMessageId: integer(message.conversation_message_id),
    outgoing,
    deleted: message.deleted === 1 || message.deleted === true,
    service: hasSourceAct(message) || isRecord(message.action),
    sentAt,
    text,
    senderVkId: senderId(message.from_id, peerId, outgoing, selfId),
    randomId: integer(message.random_id),
    attachments: Object.hasOwn(message, "attachments") ? message.attachments : undefined,
  });
}

function inbound(fields: Inbound): Inbound {
  const result: Inbound = {
    peerId: fields.peerId,
    vkMessageId: fields.vkMessageId,
    outgoing: fields.outgoing,
    deleted: fields.deleted,
    service: fields.service,
    sentAt: fields.sentAt,
    text: fields.text,
  };
  if (fields.conversationMessageId !== undefined) {
    result.conversationMessageId = fields.conversationMessageId;
  }
  if (fields.senderVkId !== undefined) result.senderVkId = fields.senderVkId;
  if (fields.randomId !== undefined) result.randomId = fields.randomId;
  if (fields.attachments !== undefined) result.attachments = fields.attachments;
  if (fields.titleHint !== undefined) result.titleHint = fields.titleHint;
  return result;
}

function senderId(
  from: unknown,
  peerId: number,
  outgoing: boolean,
  selfId: number | undefined,
): number | undefined {
  const fromId = vkId(from);
  if (fromId !== undefined) return fromId;
  if (outgoing) return selfId;
  if (peerId > 0 && peerId < CHAT_PEER_MIN) return peerId;
  return undefined;
}

function isDeleted(flags: number): boolean {
  return hasFlag(flags, FLAG_DELETED) || hasFlag(flags, FLAG_DELETED_FOR_ALL);
}

function hasFlag(flags: number, bit: number): boolean {
  return (flags & bit) !== 0;
}

function hasSourceAct(record: Record<string, unknown> | undefined): boolean {
  if (!record || !Object.hasOwn(record, "source_act")) return false;
  const act = record.source_act;
  return act !== null && act !== undefined && act !== "";
}

function titleHint(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function vkId(value: unknown): number | undefined {
  const asInt = integer(value);
  if (asInt !== undefined) return asInt;
  if (typeof value !== "string" || !/^-?\d+$/.test(value)) return undefined;
  return integer(Number(value));
}

function integer(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `<br>` is a newline. `&lt; &gt; &quot; &amp;` are expanded, `&amp;` last. */
function decodeVkText(text: string): string {
  return text
    .replaceAll("<br>", "\n")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&amp;", "&");
}
