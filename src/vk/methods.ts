/**
 * VK API methods for the bridge.
 *
 * The access token comes from auth. Each call goes through the HTTP client,
 * which keeps the 3 rps queue. Host and client id follow the token's app:
 * 8202606 goes to api.vk.me, 6287487 goes to web.api.vk.ru.
 * Error 5 forces one reissue and one retry. A second 5, captcha (14),
 * code 17, and a dead-cookie method body raise one incident and stop.
 * Peer titles and sender names share one process-lifetime cache.
 * `messages.getById`, `polls.getById`, `polls.addVote`, and `polls.deleteVote`
 * use that same host and queue.
 */

import {
  VK_ERROR_AUTH,
  DeadCookiesError,
  VkApiError,
} from "./errors.js";
import {
  VKME_API_HOST,
  VKME_APP_ID,
  VK_WEB_API_HOST,
  VK_WEB_APP_ID,
  type VkAccessToken,
  type VkAuth,
} from "./auth.js";
import type { VkHttp, VkMethodParams } from "./http.js";

/** Documented user long-poll version. Callers pass another after `failed` 4. */
const DEFAULT_LP_VERSION = 21;

const HISTORY_MSGS_LIMIT = 200;
const HISTORY_FIELDS = "first_name,last_name";
const USER_FIELDS = "first_name,last_name,screen_name";
const CHAT_PEER_MIN = 2_000_000_000;
const MAX_ID_LIST = 100;
const HISTORY_COUNT_MAX = 200;
const INT32_MAX = 2_147_483_647;
const CURSOR_DIGITS = 40;

/** Same shapes `alerts.notify` accepts, so boot can pass that callback. */
export type VkMethodIncident =
  | { type: "captcha"; redirectUri?: string }
  | { type: "dead-cookies" };

export class VkMethodShapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VkMethodShapeError";
  }
}

export interface CreateVkMethodsOptions {
  auth: VkAuth;
  http: VkHttp;
  /**
   * Captcha, code 17, a dead-cookie method body, and a second error 5
   * after a forced reissue. A dead mint is reported by auth itself.
   */
  onIncident?: (incident: VkMethodIncident) => unknown;
}

export interface GetLongPollServerInput {
  /** Long-poll version sent as `lp_version`. Defaults to 21. */
  lpVersion?: number;
}

export interface LongPollServer {
  /** Host and path, without a scheme. */
  server: string;
  key: string;
  /** Cursor, kept as a decimal string. */
  ts: string;
  /** Cursor, kept as a decimal string. */
  pts: string;
}

export interface GetLongPollHistoryInput {
  /** Saved `pts` cursor. Passed through as a string. */
  pts: string;
}

export interface LongPollHistory {
  /** `new_pts` as a decimal string. */
  newPts: string;
  more: boolean;
  /** Every `messages.items` entry, not only the last. */
  messages: unknown[];
  /** Shortened long-poll rows from `history`, when VK sent them. */
  history: unknown[];
  conversations: unknown[];
  profiles: unknown[];
  groups: unknown[];
}

export interface GetHistoryInput {
  peerId: number;
  /** 1–200. The Mini App backfill asks for 50. */
  count: number;
  offset?: number;
}

export interface HistoryPage {
  count: number;
  /** VK order. `rev` is not sent, so the newest item is first. */
  items: unknown[];
}

export interface ConversationsById {
  count: number;
  items: unknown[];
  profiles: unknown[];
  groups: unknown[];
}

export interface SendMessageInput {
  peerId: number;
  message: string;
  /** Non-zero int32. Zero would turn off VK dedup. */
  randomId: number;
  /** `vk_message_id` of the message being answered. */
  replyTo?: number;
}

/** Coordinates of one poll. `ownerId` is negative for a community. */
export interface GetPollByIdInput {
  ownerId: number;
  pollId: number;
  isBoard: boolean;
}

/** Same coordinates as `getPollById`, plus the answers to vote or remove. */
export interface PollVoteInput extends GetPollByIdInput {
  /** Positive answer ids. Sent as comma-separated `answer_ids`. */
  answerIds: readonly number[];
}

export interface VkUser {
  id: number;
  firstName: string;
  lastName: string;
  screenName: string;
}

export interface VkGroup {
  id: number;
  name: string;
  screenName: string;
}

export interface VkMethods {
  /** `messages.getLongPollServer` with `need_pts=1` and `group_id=0`. */
  getLongPollServer(input?: GetLongPollServerInput): Promise<LongPollServer>;
  /**
   * One `messages.getLongPollHistory` page: `extended=1`, name fields,
   * `msgs_limit=200`. The caller follows `more`.
   */
  getLongPollHistory(input: GetLongPollHistoryInput): Promise<LongPollHistory>;
  /** `messages.getHistory` for one dialog. */
  getHistory(input: GetHistoryInput): Promise<HistoryPage>;
  /**
   * `messages.getConversationsById` with `extended=1`.
   * At most 100 ids. An empty list does not call VK.
   */
  getConversationsById(peerIds: readonly number[]): Promise<ConversationsById>;
  /** `messages.send`. Returns the new VK message id. */
  send(input: SendMessageInput): Promise<number>;
  /**
   * `messages.getById` for one message id.
   * Returns the first `items` entry, the raw VK message object.
   */
  getMessageById(messageId: number): Promise<unknown>;
  /** `polls.getById`. Returns the raw poll object VK sent. */
  getPollById(input: GetPollByIdInput): Promise<unknown>;
  /**
   * `polls.addVote`. `answerIds` is a non-empty list of positive integers.
   * Returns VK's 0 or 1.
   */
  addVote(input: PollVoteInput): Promise<number>;
  /**
   * `polls.deleteVote`. Same coordinates and `answerIds` as `addVote`.
   * Returns VK's 0 or 1.
   */
  deleteVote(input: PollVoteInput): Promise<number>;
  /**
   * `users.get` with first name, last name, and screen name.
   * At most 100 ids. An empty list does not call VK.
   */
  usersGet(userIds: readonly number[]): Promise<VkUser[]>;
  /**
   * `groups.getById` with positive community ids (`group_ids`).
   * At most 100 ids. An empty list does not call VK.
   */
  groupsGetById(groupIds: readonly number[]): Promise<VkGroup[]>;
  /**
   * Chat title, profile name, or community name. Cached for the process.
   * A second call for the same id does not touch the network.
   * When the answer has no name, the decimal peer id is cached and returned.
   */
  resolvePeerTitle(peerId: number): Promise<string>;
  /**
   * Display name of a message author. Shares the `resolvePeerTitle` cache.
   * A positive id is a user. A negative id is a community.
   */
  resolveSenderName(senderVkId: number): Promise<string>;
}

interface Endpoint {
  host: string;
  clientId: number;
}

export function createVkMethods(options: CreateVkMethodsOptions): VkMethods {
  const auth = options.auth;
  const http = options.http;
  const onIncident = options.onIncident;
  const names = new Map<number, string>();
  const inflight = new Map<number, Promise<string>>();

  return {
    getLongPollServer,
    getLongPollHistory,
    getHistory,
    getConversationsById,
    send,
    getMessageById,
    getPollById,
    addVote,
    deleteVote,
    usersGet,
    groupsGetById,
    resolvePeerTitle,
    resolveSenderName,
  };

  async function getLongPollServer(input?: GetLongPollServerInput): Promise<LongPollServer> {
    const lpVersion = input?.lpVersion === undefined ? DEFAULT_LP_VERSION : requireLpVersion(input.lpVersion);
    const body = await invoke("messages.getLongPollServer", {
      need_pts: 1,
      lp_version: lpVersion,
      group_id: 0,
    });
    return readLongPollServer(body);
  }

  async function getLongPollHistory(input: GetLongPollHistoryInput): Promise<LongPollHistory> {
    const pts = requireCursor(input.pts, "pts");
    const body = await invoke("messages.getLongPollHistory", {
      pts,
      extended: 1,
      fields: HISTORY_FIELDS,
      msgs_limit: HISTORY_MSGS_LIMIT,
    });
    return readLongPollHistory(body);
  }

  async function getHistory(input: GetHistoryInput): Promise<HistoryPage> {
    const peerId = requirePeerId(input.peerId);
    const count = requireHistoryCount(input.count);
    const params: VkMethodParams = { peer_id: peerId, count };
    if (input.offset !== undefined) params.offset = requireOffset(input.offset);
    const body = await invoke("messages.getHistory", params);
    return readHistoryPage(body);
  }

  async function getConversationsById(peerIds: readonly number[]): Promise<ConversationsById> {
    const ids = requireIdList(peerIds, "peer");
    if (ids.length === 0) return { count: 0, items: [], profiles: [], groups: [] };
    const body = await invoke("messages.getConversationsById", {
      peer_ids: ids.join(","),
      extended: 1,
      fields: HISTORY_FIELDS,
    });
    return readConversations(body);
  }

  async function send(input: SendMessageInput): Promise<number> {
    const params: VkMethodParams = {
      peer_id: requirePeerId(input.peerId),
      random_id: requireRandomId(input.randomId),
      message: requireMessage(input.message),
    };
    if (input.replyTo !== undefined) params.reply_to = requireMessageId(input.replyTo);
    const body = await invoke("messages.send", params);
    return readMessageId(body);
  }

  async function getMessageById(messageId: number): Promise<unknown> {
    const id = requireVkMessageId(messageId);
    const body = await invoke("messages.getById", { message_ids: String(id) });
    return readMessageObject(body);
  }

  async function getPollById(input: GetPollByIdInput): Promise<unknown> {
    const body = await invoke("polls.getById", pollParams(input));
    return readPollObject(body);
  }

  async function addVote(input: PollVoteInput): Promise<number> {
    const body = await invoke("polls.addVote", voteParams(input));
    return readVoteResult(body, "polls.addVote");
  }

  async function deleteVote(input: PollVoteInput): Promise<number> {
    const body = await invoke("polls.deleteVote", voteParams(input));
    return readVoteResult(body, "polls.deleteVote");
  }

  async function usersGet(userIds: readonly number[]): Promise<VkUser[]> {
    const ids = requirePositiveIds(userIds, "user");
    if (ids.length === 0) return [];
    const body = await invoke("users.get", {
      user_ids: ids.join(","),
      fields: USER_FIELDS,
    });
    return readUsers(body);
  }

  async function groupsGetById(groupIds: readonly number[]): Promise<VkGroup[]> {
    const ids = requirePositiveIds(groupIds, "group");
    if (ids.length === 0) return [];
    const body = await invoke("groups.getById", {
      group_ids: ids.join(","),
    });
    return readGroups(body);
  }

  function resolvePeerTitle(peerId: number): Promise<string> {
    const id = requirePeerId(peerId);
    const cached = names.get(id);
    if (cached !== undefined) return Promise.resolve(cached);
    const pending = inflight.get(id);
    if (pending) return pending;

    const task = lookupTitle(id)
      .then((title) => {
        names.set(id, title);
        return title;
      })
      .finally(() => {
        inflight.delete(id);
      });
    inflight.set(id, task);
    return task;
  }

  function resolveSenderName(senderVkId: number): Promise<string> {
    return resolvePeerTitle(senderVkId);
  }

  async function lookupTitle(peerId: number): Promise<string> {
    if (peerId >= CHAT_PEER_MIN) {
      const page = await getConversationsById([peerId]);
      return conversationTitle(page.items, peerId) ?? String(peerId);
    }
    if (peerId < 0) {
      const groups = await groupsGetById([-peerId]);
      const group = groups.find((item) => item.id === -peerId);
      return groupTitle(group) ?? String(peerId);
    }
    const users = await usersGet([peerId]);
    const user = users.find((item) => item.id === peerId);
    return user ? userTitle(user) : String(peerId);
  }

  async function invoke(method: string, params: VkMethodParams): Promise<unknown> {
    const first = await auth.getToken();
    try {
      return await dispatch(first, method, params);
    } catch (error) {
      if (!isAuthRetry(error)) {
        await report(error, first.accessToken, false);
        throw error;
      }
    }

    const fresh = await auth.getToken({ force: true });
    try {
      return await dispatch(fresh, method, params);
    } catch (error) {
      await report(error, fresh.accessToken, true);
      throw error;
    }
  }

  function dispatch(
    token: VkAccessToken,
    method: string,
    params: VkMethodParams,
  ): Promise<unknown> {
    const target = endpoint(token);
    return http.call({
      method,
      accessToken: token.accessToken,
      host: target.host,
      clientId: target.clientId,
      params,
    });
  }

  async function report(error: unknown, accessToken: string, retriedAuth: boolean): Promise<void> {
    if (retriedAuth && error instanceof VkApiError && error.code === VK_ERROR_AUTH) {
      await emit({ type: "dead-cookies" });
      return;
    }
    if (error instanceof VkApiError && error.incident === "captcha") {
      await emit(captchaIncident(error, accessToken));
      return;
    }
    if (error instanceof VkApiError && error.incident === "dead-cookies") {
      await emit({ type: "dead-cookies" });
      return;
    }
    if (error instanceof DeadCookiesError) {
      await emit({ type: "dead-cookies" });
    }
  }

  async function emit(incident: VkMethodIncident): Promise<void> {
    try {
      await onIncident?.(incident);
    } catch {
      // A failing alert must not hide the VK error.
    }
  }
}

function endpoint(token: VkAccessToken): Endpoint {
  if (token.clientId === VKME_APP_ID) {
    return { host: VKME_API_HOST, clientId: VKME_APP_ID };
  }
  if (token.clientId === VK_WEB_APP_ID) {
    return { host: VK_WEB_API_HOST, clientId: VK_WEB_APP_ID };
  }
  throw new VkMethodShapeError("VK token app is not a web client");
}

function isAuthRetry(error: unknown): error is VkApiError {
  return error instanceof VkApiError && error.code === VK_ERROR_AUTH && error.refreshAndRetry;
}

function captchaIncident(error: VkApiError, accessToken: string): VkMethodIncident {
  const uri = scrub(error.redirectUri, accessToken);
  if (!uri) return { type: "captcha" };
  return { type: "captcha", redirectUri: uri };
}

function scrub(text: string | undefined, secret: string): string | undefined {
  if (!text) return undefined;
  if (secret.length < 8 || !text.includes(secret)) return text;
  const redacted = text.split(secret).join("[redacted]");
  return redacted.trim().length > 0 ? redacted : undefined;
}

function readLongPollServer(body: unknown): LongPollServer {
  if (!isRecord(body)) {
    throw new VkMethodShapeError("VK messages.getLongPollServer response is invalid");
  }
  const server = readNonEmpty(body.server);
  const key = readNonEmpty(body.key);
  const ts = readCursor(body.ts);
  const pts = readCursor(body.pts);
  if (!server || !key || ts === null || pts === null) {
    throw new VkMethodShapeError("VK messages.getLongPollServer response is invalid");
  }
  return { server, key, ts, pts };
}

function readLongPollHistory(body: unknown): LongPollHistory {
  if (!isRecord(body)) {
    throw new VkMethodShapeError("VK messages.getLongPollHistory response is invalid");
  }
  const newPts = readCursor(body.new_pts);
  if (newPts === null) {
    throw new VkMethodShapeError("VK messages.getLongPollHistory response is invalid");
  }
  return {
    newPts,
    more: body.more === true || body.more === 1,
    messages: readList(body.messages, "VK messages.getLongPollHistory response is invalid"),
    history: readOptionalList(body.history),
    conversations: readOptionalList(body.conversations),
    profiles: readOptionalList(body.profiles),
    groups: readOptionalList(body.groups),
  };
}

function readHistoryPage(body: unknown): HistoryPage {
  if (!isRecord(body) || !Array.isArray(body.items)) {
    throw new VkMethodShapeError("VK messages.getHistory response is invalid");
  }
  const items = body.items.slice();
  return { count: readCount(body.count) ?? items.length, items };
}

function readConversations(body: unknown): ConversationsById {
  if (!isRecord(body)) {
    throw new VkMethodShapeError("VK messages.getConversationsById response is invalid");
  }
  const items = Array.isArray(body.items) ? body.items.slice() : [];
  return {
    count: readCount(body.count) ?? items.length,
    items,
    profiles: readOptionalList(body.profiles),
    groups: readOptionalList(body.groups),
  };
}

function readUsers(body: unknown): VkUser[] {
  const list = readEntityList(body, "VK users.get response is invalid");
  const users: VkUser[] = [];
  for (const item of list) {
    const user = parseUser(item);
    if (user) users.push(user);
  }
  return users;
}

function readGroups(body: unknown): VkGroup[] {
  let list: unknown[];
  if (Array.isArray(body)) {
    list = body;
  } else if (isRecord(body) && Array.isArray(body.groups)) {
    list = body.groups;
  } else {
    throw new VkMethodShapeError("VK groups.getById response is invalid");
  }
  const groups: VkGroup[] = [];
  for (const item of list) {
    const group = parseGroup(item);
    if (group) groups.push(group);
  }
  return groups;
}

function readMessageId(body: unknown): number {
  const id = readSafeInt(body);
  if (id === null || id <= 0) {
    throw new VkMethodShapeError("VK messages.send response is invalid");
  }
  return id;
}

function readMessageObject(body: unknown): unknown {
  if (!isRecord(body) || !Array.isArray(body.items) || body.items.length === 0) {
    throw new VkMethodShapeError("VK messages.getById response is invalid");
  }
  const message = body.items[0];
  if (!isRecord(message)) {
    throw new VkMethodShapeError("VK messages.getById response is invalid");
  }
  return message;
}

function readPollObject(body: unknown): unknown {
  if (!isRecord(body)) {
    throw new VkMethodShapeError("VK polls.getById response is invalid");
  }
  return body;
}

function readVoteResult(body: unknown, method: string): number {
  const value = readSafeInt(body);
  if (value !== 0 && value !== 1) {
    throw new VkMethodShapeError(`VK ${method} response is invalid`);
  }
  return value;
}

function pollParams(input: GetPollByIdInput): VkMethodParams {
  return {
    owner_id: requireOwnerId(input.ownerId),
    poll_id: requirePollId(input.pollId),
    is_board: requireBoard(input.isBoard),
  };
}

function voteParams(input: PollVoteInput): VkMethodParams {
  return {
    ...pollParams(input),
    answer_ids: requireAnswerIds(input.answerIds).join(","),
  };
}

function parseUser(value: unknown): VkUser | null {
  if (!isRecord(value)) return null;
  const id = readSafeInt(value.id);
  if (id === null || id <= 0) return null;
  return {
    id,
    firstName: readName(value.first_name) ?? "",
    lastName: readName(value.last_name) ?? "",
    screenName: readName(value.screen_name) ?? "",
  };
}

function parseGroup(value: unknown): VkGroup | null {
  if (!isRecord(value)) return null;
  const id = readSafeInt(value.id);
  if (id === null || id <= 0) return null;
  return {
    id,
    name: readName(value.name) ?? "",
    screenName: readName(value.screen_name) ?? "",
  };
}

function conversationTitle(items: readonly unknown[], peerId: number): string | null {
  for (const item of items) {
    if (!isRecord(item) || conversationPeerId(item) !== peerId) continue;
    const settings = isRecord(item.chat_settings) ? item.chat_settings : null;
    return settings ? readName(settings.title) : null;
  }
  return null;
}

function conversationPeerId(item: Record<string, unknown>): number | null {
  if (isRecord(item.peer)) {
    const nested = readSafeInt(item.peer.id);
    if (nested !== null) return nested;
  }
  return readSafeInt(item.peer_id);
}

function userTitle(user: VkUser): string {
  const full = `${user.firstName} ${user.lastName}`.trim();
  if (full) return full;
  if (user.screenName) return user.screenName;
  return String(user.id);
}

function groupTitle(group: VkGroup | undefined): string | null {
  if (!group) return null;
  if (group.name) return group.name;
  if (group.screenName) return group.screenName;
  return null;
}

function readList(value: unknown, invalidMessage: string): unknown[] {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) return value.slice();
  if (isRecord(value) && Array.isArray(value.items)) return value.items.slice();
  throw new VkMethodShapeError(invalidMessage);
}

function readOptionalList(value: unknown): unknown[] {
  if (Array.isArray(value)) return value.slice();
  return [];
}

function readEntityList(body: unknown, invalidMessage: string): unknown[] {
  if (Array.isArray(body)) return body;
  if (isRecord(body) && Array.isArray(body.items)) return body.items;
  throw new VkMethodShapeError(invalidMessage);
}

function readCount(value: unknown): number | null {
  const count = readSafeInt(value);
  if (count === null || count < 0) return null;
  return count;
}

function readCursor(value: unknown): string | null {
  if (typeof value === "string") {
    const text = value.trim();
    if (!/^\d+$/.test(text) || text.length > CURSOR_DIGITS) return null;
    return text;
  }
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return String(value);
  }
  return null;
}

function readNonEmpty(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.trim().length === 0) return null;
  return value;
}

function readName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text.length > 0 ? text : null;
}

function readSafeInt(value: unknown): number | null {
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

function requirePeerId(value: number): number {
  if (!Number.isSafeInteger(value)) {
    throw new VkMethodShapeError("VK peer id is invalid");
  }
  return value;
}

function requireLpVersion(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new VkMethodShapeError("VK long poll version is invalid");
  }
  return value;
}

function requireCursor(value: string, label: string): string {
  const cursor = readCursor(value);
  if (cursor === null) throw new VkMethodShapeError(`VK ${label} is invalid`);
  return cursor;
}

function requireHistoryCount(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > HISTORY_COUNT_MAX) {
    throw new VkMethodShapeError("VK history count is invalid");
  }
  return value;
}

function requireOffset(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new VkMethodShapeError("VK history offset is invalid");
  }
  return value;
}

function requireRandomId(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > INT32_MAX) {
    throw new VkMethodShapeError("VK random_id is invalid");
  }
  return value;
}

function requireMessage(value: string): string {
  if (typeof value !== "string") {
    throw new VkMethodShapeError("VK message text is invalid");
  }
  return value;
}

function requireMessageId(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new VkMethodShapeError("VK reply_to is invalid");
  }
  return value;
}

function requireVkMessageId(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new VkMethodShapeError("VK message id is invalid");
  }
  return value;
}

function requireOwnerId(value: number): number {
  if (!Number.isSafeInteger(value) || value === 0) {
    throw new VkMethodShapeError("VK owner id is invalid");
  }
  return value;
}

function requirePollId(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new VkMethodShapeError("VK poll id is invalid");
  }
  return value;
}

function requireBoard(value: boolean): 0 | 1 {
  if (typeof value !== "boolean") {
    throw new VkMethodShapeError("VK is_board is invalid");
  }
  return value ? 1 : 0;
}

function requireAnswerIds(values: readonly number[]): number[] {
  if (!Array.isArray(values)) {
    throw new VkMethodShapeError("VK answer id list is invalid");
  }
  if (values.length === 0) {
    throw new VkMethodShapeError("VK answer id list is empty");
  }
  if (values.length > MAX_ID_LIST) {
    throw new VkMethodShapeError("VK answer id list is too long");
  }
  return values.map((value) => {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new VkMethodShapeError("VK answer id is invalid");
    }
    return value;
  });
}

function requireIdList(values: readonly number[], label: string): number[] {
  if (values.length > MAX_ID_LIST) {
    throw new VkMethodShapeError(`VK ${label} id list is too long`);
  }
  return values.map((value) => {
    if (!Number.isSafeInteger(value)) {
      throw new VkMethodShapeError(`VK ${label} id is invalid`);
    }
    return value;
  });
}

function requirePositiveIds(values: readonly number[], label: string): number[] {
  const ids = requireIdList(values, label);
  for (const id of ids) {
    if (id <= 0) throw new VkMethodShapeError(`VK ${label} id is invalid`);
  }
  return ids;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
