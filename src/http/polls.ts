/**
 * Mini App poll snapshot and vote.
 *
 * Register with `registerPollRoutes`. Startup calls it later; this module
 * does not edit the other `/api` routes. Every request needs
 * `Authorization: tma <initData>`, checked the same way as those routes.
 * The module does not read the environment and does not touch the network.
 *
 * `GET /api/polls/:messageId/:index` calls `polls.getById` (`getPollById`),
 * stores that snapshot with `updateMessageMedia`, and returns it.
 * `POST /api/polls/vote` reads `messageId`, `index`, and `answerIds`.
 * `ownerId`, `pollId`, and `isBoard` come from the message row. A different
 * choice when `answerIds` are already stored calls `deleteVote`, then
 * `addVote`. An empty list calls only `deleteVote`, unless `disableUnvote`
 * is set. `closed` or `canVote: false` is 409 and does not vote. After a
 * successful vote, `getPollById` runs again and the row is updated.
 *
 * Friends, `users`, and `embed_hash` from VK are not copied into the
 * response or the row.
 */

import type Database from "better-sqlite3";
import type { FastifyInstance, FastifyReply } from "fastify";

import { updateMessageMedia } from "../db/messages.js";
import { VkApiError } from "../vk/errors.js";
import { parseMedia, type PollAnswer, type PollModel } from "../vk/media.js";
import type { GetPollByIdInput, VkMethods } from "../vk/methods.js";
import { verifyInitData } from "./init-data.js";

type Sqlite = Database.Database;

/** `VkMethods` satisfies this. Tests pass a stub and never call the network. */
export type PollMethods = Pick<VkMethods, "getPollById" | "addVote" | "deleteVote">;

export interface PollRoutesOptions {
  db: Sqlite;
  botToken: string;
  ownerId: number;
  /** Passed to initData verification. Defaults to one day. */
  maxAgeSeconds?: number;
  /** Unix seconds. Defaults to the current time. Tests pass this in. */
  nowSeconds?: () => number;
  /** `polls.getById`, `polls.addVote`, and `polls.deleteVote`. */
  polls: PollMethods;
}

const TEXT_UNAUTHORIZED = "Нет доступа";
const TEXT_BAD_REQUEST = "Некорректный запрос";
const TEXT_MISSING = "Опрос не найден";
const TEXT_UNAVAILABLE = "Голос недоступен";
const TEXT_LOAD_FAILED = "Не удалось загрузить опрос";
const TEXT_VOTE_FAILED = "Не удалось проголосовать";

/** Same ceiling as `polls.addVote` / `polls.deleteVote`. A longer list is a bad request. */
const MAX_ANSWER_IDS = 100;

interface StoredPoll {
  ownerId: number;
  pollId: number;
  isBoard: boolean;
  closed: boolean;
  /** Missing when the row has not stored the flag. Only `false` blocks a vote. */
  canVote: boolean | undefined;
  /** Only `true` blocks `deleteVote`. */
  disableUnvote: boolean;
  answerIds: number[];
}

interface LoadedPoll {
  messageId: number;
  index: number;
  items: unknown[];
  poll: StoredPoll;
}

interface VoteRequest {
  messageId: number;
  index: number;
  answerIds: number[];
}

type VoteAction =
  | { kind: "conflict" }
  | { kind: "refresh" }
  | { kind: "add"; next: number[] }
  | { kind: "delete"; previous: number[] }
  | { kind: "replace"; previous: number[]; next: number[] };

/**
 * Mount `/api/polls/:messageId/:index` and `/api/polls/vote`.
 * The promise settles after the plugin is ready.
 */
export async function registerPollRoutes(
  app: FastifyInstance,
  options: PollRoutesOptions,
): Promise<void> {
  const settings = checkOptions(options);
  await app.register(
    async (api) => {
      api.addHook("onRequest", async (request, reply) => {
        if (!authorized(request.headers.authorization, settings)) {
          return reply.code(401).send({ error: TEXT_UNAUTHORIZED });
        }
      });

      api.get<{ Params: { messageId: string; index: string } }>(
        "/polls/:messageId/:index",
        async (request, reply) => {
          const messageId = parsePositiveId(request.params.messageId);
          const index = parseIndex(request.params.index);
          if (messageId === null || index === null) {
            return reply.code(400).send({ error: TEXT_BAD_REQUEST });
          }
          const loaded = loadPoll(settings.db, messageId, index);
          if (!loaded) return reply.code(404).send({ error: TEXT_MISSING });
          return replyWithSnapshot(settings, loaded, reply, TEXT_LOAD_FAILED);
        },
      );

      api.post("/polls/vote", async (request, reply) => {
        const vote = readVote(request.body);
        if (!vote) return reply.code(400).send({ error: TEXT_BAD_REQUEST });
        const loaded = loadPoll(settings.db, vote.messageId, vote.index);
        if (!loaded) return reply.code(404).send({ error: TEXT_MISSING });

        const action = planVote(loaded.poll, vote.answerIds);
        if (action.kind === "conflict") {
          return reply.code(409).send({ error: TEXT_UNAVAILABLE });
        }

        try {
          await applyVote(settings.polls, loaded.poll, action);
        } catch (error) {
          return reply.code(502).send(vkFailure(error, TEXT_VOTE_FAILED));
        }
        return replyWithSnapshot(settings, loaded, reply, TEXT_VOTE_FAILED);
      });
    },
    { prefix: "/api" },
  );
}

function checkOptions(options: PollRoutesOptions): PollRoutesOptions {
  if (typeof options.botToken !== "string" || options.botToken.length === 0) {
    throw new TypeError("botToken must be a non-empty string");
  }
  if (!Number.isSafeInteger(options.ownerId)) {
    throw new TypeError("ownerId must be a safe integer");
  }
  if (options.maxAgeSeconds !== undefined) {
    if (!Number.isSafeInteger(options.maxAgeSeconds) || options.maxAgeSeconds < 0) {
      throw new TypeError("maxAgeSeconds must be a non-negative integer");
    }
  }
  if (options.nowSeconds !== undefined && typeof options.nowSeconds !== "function") {
    throw new TypeError("nowSeconds must be a function");
  }
  const polls = options.polls;
  if (
    !polls ||
    typeof polls.getPollById !== "function" ||
    typeof polls.addVote !== "function" ||
    typeof polls.deleteVote !== "function"
  ) {
    throw new TypeError("polls methods are required");
  }
  return options;
}

function authorized(header: string | string[] | undefined, options: PollRoutesOptions): boolean {
  const initData = readTmaHeader(header);
  if (initData === null) return false;
  const verdict = verifyInitData(initData, {
    botToken: options.botToken,
    ownerId: options.ownerId,
    ...(options.maxAgeSeconds === undefined ? {} : { maxAgeSeconds: options.maxAgeSeconds }),
    ...(options.nowSeconds === undefined ? {} : { nowSeconds: options.nowSeconds() }),
  });
  return verdict.ok;
}

/** `Authorization: tma <initData>`. The scheme is case-insensitive. The payload is not trimmed. */
function readTmaHeader(header: string | string[] | undefined): string | null {
  if (typeof header !== "string") return null;
  const match = /^tma ([\s\S]+)$/i.exec(header);
  if (!match) return null;
  return match[1] ?? null;
}

/**
 * `deleteVote` finishes before `addVote` starts. An empty selection does not
 * call `addVote`. A closed poll never reaches this function.
 */
async function applyVote(polls: PollMethods, poll: StoredPoll, action: VoteAction): Promise<void> {
  const coords = coordinates(poll);
  if (action.kind === "delete" || action.kind === "replace") {
    await polls.deleteVote({ ...coords, answerIds: [...action.previous] });
  }
  if (action.kind === "add" || action.kind === "replace") {
    await polls.addVote({ ...coords, answerIds: [...action.next] });
  }
}

async function replyWithSnapshot(
  settings: PollRoutesOptions,
  loaded: LoadedPoll,
  reply: FastifyReply,
  fallback: string,
): Promise<unknown> {
  let raw: unknown;
  try {
    raw = await settings.polls.getPollById(coordinates(loaded.poll));
  } catch (error) {
    return reply.code(502).send(vkFailure(error, fallback));
  }

  const model = pollModelFromVk(raw, loaded.poll);
  if (!model) return reply.code(502).send({ error_text: fallback });

  const published = publishPoll(model);
  const next = loaded.items.slice();
  next[loaded.index] = published;
  const updated = updateMessageMedia(settings.db, loaded.messageId, JSON.stringify(next));
  if (!updated) return reply.code(404).send({ error: TEXT_MISSING });
  return published;
}

function coordinates(poll: StoredPoll): GetPollByIdInput {
  return { ownerId: poll.ownerId, pollId: poll.pollId, isBoard: poll.isBoard };
}

/**
 * Closed and `canVote: false` refuse before any vote call. Unvote and a
 * changed selection need `deleteVote`, which `disableUnvote` forbids.
 * The same answer ids are not a new vote.
 */
function planVote(poll: StoredPoll, answerIds: readonly number[]): VoteAction {
  if (poll.closed || poll.canVote === false) return { kind: "conflict" };
  const previous = poll.answerIds;
  if (answerIds.length === 0) {
    if (poll.disableUnvote) return { kind: "conflict" };
    if (previous.length === 0) return { kind: "refresh" };
    return { kind: "delete", previous };
  }
  if (previous.length === 0) return { kind: "add", next: [...answerIds] };
  if (sameIds(previous, answerIds)) return { kind: "refresh" };
  if (poll.disableUnvote) return { kind: "conflict" };
  return { kind: "replace", previous, next: [...answerIds] };
}

function sameIds(left: readonly number[], right: readonly number[]): boolean {
  if (left.length !== right.length) return false;
  const a = [...left].sort((x, y) => x - y);
  const b = [...right].sort((x, y) => x - y);
  return a.every((id, index) => id === b[index]);
}

function loadPoll(db: Sqlite, messageId: number, index: number): LoadedPoll | null {
  const row = db
    .prepare<[number], { media: string | null }>("SELECT media FROM messages WHERE id = ?")
    .get(messageId);
  if (!row?.media) return null;
  const items = parseMediaColumn(row.media);
  if (!items || index >= items.length) return null;
  const poll = readStoredPoll(items[index]);
  if (!poll) return null;
  return { messageId, index, items, poll };
}

function parseMediaColumn(media: string): unknown[] | null {
  try {
    const parsed: unknown = JSON.parse(media);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function readStoredPoll(item: unknown): StoredPoll | null {
  if (!isRecord(item) || item.kind !== "poll") return null;
  const ownerId = readInt(item.ownerId);
  const pollId = readInt(item.pollId);
  if (ownerId === undefined || ownerId === 0 || pollId === undefined || pollId <= 0) return null;
  return {
    ownerId,
    pollId,
    isBoard: item.isBoard === true,
    closed: item.closed === true,
    canVote: item.canVote === true ? true : item.canVote === false ? false : undefined,
    disableUnvote: item.disableUnvote === true,
    answerIds: readStoredAnswerIds(item.answerIds),
  };
}

/**
 * The stable poll model. Coordinates that disagree with the row are refused
 * so a different poll cannot replace this attachment. Fields VK adds for
 * friends, users, and `embed_hash` never leave `parseMedia`.
 */
function pollModelFromVk(raw: unknown, poll: StoredPoll): PollModel | null {
  if (!isRecord(raw)) return null;
  const ownerId = readInt(raw.owner_id);
  const pollId = readInt(raw.id);
  if (ownerId !== undefined && ownerId !== poll.ownerId) return null;
  if (pollId !== undefined && pollId !== poll.pollId) return null;
  const parsed = parseMedia([
    {
      type: "poll",
      poll: { ...raw, owner_id: poll.ownerId, id: poll.pollId },
    },
  ]);
  const model = parsed[0]?.model;
  if (model?.kind !== "poll") return null;
  if (model.ownerId !== poll.ownerId || model.pollId !== poll.pollId) return null;
  return model;
}

/** Copy only the stored poll fields, including each answer. */
function publishPoll(model: PollModel): PollModel {
  const poll: PollModel = { kind: "poll", ownerId: model.ownerId, pollId: model.pollId };
  if (model.question !== undefined) poll.question = model.question;
  if (model.anonymous !== undefined) poll.anonymous = model.anonymous;
  if (model.multiple !== undefined) poll.multiple = model.multiple;
  if (model.closed !== undefined) poll.closed = model.closed;
  if (model.canVote !== undefined) poll.canVote = model.canVote;
  if (model.disableUnvote !== undefined) poll.disableUnvote = model.disableUnvote;
  if (model.isBoard !== undefined) poll.isBoard = model.isBoard;
  if (model.votes !== undefined) poll.votes = model.votes;
  if (model.answerIds !== undefined) poll.answerIds = [...model.answerIds];
  if (model.answers !== undefined) poll.answers = model.answers.map(publishAnswer);
  return poll;
}

function publishAnswer(answer: PollAnswer): PollAnswer {
  return { id: answer.id, text: answer.text, votes: answer.votes, rate: answer.rate };
}

function readVote(body: unknown): VoteRequest | null {
  if (!isRecord(body)) return null;
  const messageId = readBodyId(body.messageId);
  const index = readBodyIndex(body.index);
  const answerIds = readRequestAnswerIds(body.answerIds);
  if (messageId === null || index === null || answerIds === null) return null;
  return { messageId, index, answerIds };
}

function readRequestAnswerIds(value: unknown): number[] | null {
  if (!Array.isArray(value) || value.length > MAX_ANSWER_IDS) return null;
  const ids: number[] = [];
  for (const item of value) {
    if (typeof item !== "number" || !Number.isSafeInteger(item) || item <= 0) return null;
    if (ids.includes(item)) return null;
    ids.push(item);
  }
  return ids;
}

function readStoredAnswerIds(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  const ids: number[] = [];
  for (const item of value) {
    if (typeof item === "number" && Number.isSafeInteger(item) && item > 0) ids.push(item);
  }
  return ids;
}

function parsePositiveId(value: string): number | null {
  if (!/^[1-9]\d*$/.test(value)) return null;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) return null;
  return parsed;
}

function parseIndex(value: string): number | null {
  if (!/^(?:0|[1-9]\d*)$/.test(value)) return null;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) return null;
  return parsed;
}

function readBodyId(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) return null;
  return value;
}

function readBodyIndex(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
  return value;
}

function readInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
}

function vkFailure(error: unknown, fallback: string): { error_code?: number; error_text: string } {
  if (error instanceof VkApiError) {
    return { error_code: error.code, error_text: vkErrorText(error) };
  }
  return { error_text: fallback };
}

function vkErrorText(error: VkApiError): string {
  const prefixed = `VK API ${error.code}: `;
  if (error.message.startsWith(prefixed)) {
    const text = error.message.slice(prefixed.length).trim();
    if (text.length > 0) return text;
  }
  const fallback = error.message.trim();
  return fallback.length > 0 ? fallback : "Ошибка ВК";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
