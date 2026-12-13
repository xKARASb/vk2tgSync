/**
 * Summarize one peer's already loaded window.
 *
 * Uses the summary store for rows, the read cursor, and the cache, and the
 * chunk helper for transcript text. Calls an `LlmProvider` sequentially.
 * Does not import the GigaChat client, open the network, or read `process.env`.
 * `now` is the caller's clock in Unix seconds.
 *
 * Empty windows and cache hits do not call the provider. A cache hit also
 * leaves the read cursor where it is. The same peer, model, and boundary ids
 * share one in-flight promise; a settled promise is dropped so a failure can
 * be retried. The cursor moves only after a successful unread summary.
 */

import type Database from "better-sqlite3";
import type { Message } from "../db/messages.js";
import {
  loadHoursWindow,
  loadLastWindow,
  loadSinceWindow,
  loadUnreadWindow,
  readSummary,
  setPeerRead,
  writeSummary,
  type SummaryCacheKey,
} from "../db/summaries.js";
import {
  MAX_TRANSCRIPT_CHUNKS,
  SUMMARY_SYSTEM_PROMPT,
  buildMergePrompt,
  chunkTranscript,
  type TranscriptMessage,
} from "./chunk.js";
import { LlmProviderError, type LlmErrorKind, type LlmProvider } from "./provider.js";

type Sqlite = Database.Database;

const COMPLETE_OPTIONS = { temperature: 0.2, maxTokens: 900 } as const;

const EMPTY_WINDOW_TEXT = "В этом окне нет сообщений";

/** Owner-facing prefix when the store or the chunker dropped older rows. */
const NOT_ALL_PREFIX = "Показаны не все сообщения окна.";

/** Owner-facing note when unread had no cursor and fell back to the last day. */
const NO_READ_MARK = "Отметки прочтения ещё не было. Показаны последние сутки.";

const FAILURE_TEXT: Record<LlmErrorKind, string> = {
  auth: "Токен GigaChat не принят. Обновите GIGACHAT_TOKEN.",
  quota: "Закончились токены GigaChat для этой модели.",
  rate: "GigaChat занят. Повторите через минуту.",
  context: "Окно слишком большое даже по частям.",
  refused: "Модель отказалась суммировать этот фрагмент.",
  unavailable: "GigaChat сейчас не ответил.",
};

/** How the caller chooses rows. Invalid `last` limits throw `InvalidSummaryLimitError`. */
export type SummaryWindowRequest =
  | { mode: "since"; messageId: number }
  | { mode: "last"; limit: number }
  | { mode: "hours"; hours: number }
  | { mode: "unread" };

export interface SummaryResult {
  text: string;
  startMessageId: number | null;
  endMessageId: number | null;
  cached: boolean;
  truncated: boolean;
}

interface LoadedWindow {
  messages: Message[];
  truncated: boolean;
  startMessageId: number | null;
  endMessageId: number | null;
  cursorMissing: boolean;
}

/**
 * In-flight summaries keyed by peer, model, and boundary ids.
 * Mode is not part of the key. Empty windows have no key.
 */
const inflight = new Map<string, Promise<SummaryResult>>();

/** One owner-facing phrase for a provider failure. Callers show this and do not retry here. */
export function summaryFailureText(kind: LlmErrorKind): string {
  return FAILURE_TEXT[kind];
}

/**
 * Summarize `window` for one peer.
 * `InvalidSummaryLimitError` from a bad `last` limit is thrown synchronously.
 * Provider failures reject with the same `LlmProviderError` and write nothing.
 */
export function summarize(
  db: Sqlite,
  provider: LlmProvider,
  model: string,
  now: number,
  peerId: number,
  window: SummaryWindowRequest,
): Promise<SummaryResult> {
  const loaded = loadWindow(db, peerId, now, window);
  if (loaded.messages.length === 0 || loaded.startMessageId === null || loaded.endMessageId === null) {
    return Promise.resolve({
      text: EMPTY_WINDOW_TEXT,
      startMessageId: null,
      endMessageId: null,
      cached: false,
      truncated: false,
    });
  }

  const cacheKey: SummaryCacheKey = {
    peerId,
    model,
    startMessageId: loaded.startMessageId,
    endMessageId: loaded.endMessageId,
  };
  const stored = readSummary(db, cacheKey);
  if (stored !== null) {
    return Promise.resolve({
      text: stored,
      startMessageId: cacheKey.startMessageId,
      endMessageId: cacheKey.endMessageId,
      cached: true,
      truncated: stored.startsWith(NOT_ALL_PREFIX),
    });
  }

  const flightKey = JSON.stringify([
    cacheKey.peerId,
    cacheKey.model,
    cacheKey.startMessageId,
    cacheKey.endMessageId,
  ]);
  let shared = inflight.get(flightKey);
  if (!shared) {
    shared = generate(db, provider, cacheKey, now, loaded).finally(() => {
      inflight.delete(flightKey);
    });
    inflight.set(flightKey, shared);
  }
  return applyUnreadCursor(db, peerId, now, window, shared);
}

function loadWindow(
  db: Sqlite,
  peerId: number,
  now: number,
  window: SummaryWindowRequest,
): LoadedWindow {
  switch (window.mode) {
    case "since":
      return { ...loadSinceWindow(db, peerId, window.messageId), cursorMissing: false };
    case "last":
      return { ...loadLastWindow(db, peerId, window.limit), cursorMissing: false };
    case "hours":
      return { ...loadHoursWindow(db, peerId, window.hours, now), cursorMissing: false };
    case "unread":
      return loadUnreadWindow(db, peerId, now);
    default: {
      const unknown: never = window;
      throw new TypeError(`unknown summary window ${String(unknown)}`);
    }
  }
}

/**
 * Unread moves the cursor only after the shared summary succeeds.
 * A joined caller uses its own mode: a `last` request that shared the run
 * does not move the cursor, and a failed run moves it for nobody.
 * Cache hits never reach this step.
 */
function applyUnreadCursor(
  db: Sqlite,
  peerId: number,
  now: number,
  window: SummaryWindowRequest,
  shared: Promise<SummaryResult>,
): Promise<SummaryResult> {
  if (window.mode !== "unread") return shared;
  return shared.then((result) => {
    if (result.endMessageId !== null) {
      setPeerRead(db, peerId, result.endMessageId, now);
    }
    return result;
  });
}

async function generate(
  db: Sqlite,
  provider: LlmProvider,
  cacheKey: SummaryCacheKey,
  now: number,
  loaded: LoadedWindow,
): Promise<SummaryResult> {
  const transcript = toTranscript(loaded.messages);
  const plan = planChunks(transcript);
  const truncated = loaded.truncated || plan.truncated;
  const partials: string[] = [];
  for (const group of plan.groups) {
    const parts = await summarizeGroup(provider, group);
    partials.push(...parts);
  }
  const summary = await mergePartials(provider, partials);
  const text = ownerText(summary, truncated, loaded.cursorMissing);
  writeSummary(db, cacheKey, text, now);
  return {
    text,
    startMessageId: cacheKey.startMessageId,
    endMessageId: cacheKey.endMessageId,
    cached: false,
    truncated,
  };
}

/**
 * One provider call per chunk, in order.
 * A context error splits that chunk's messages in half a single time and
 * summarizes the two halves. One message stays one chunk: the chunker already
 * shortened it, and a second split is not attempted.
 */
async function summarizeGroup(
  provider: LlmProvider,
  messages: readonly TranscriptMessage[],
): Promise<string[]> {
  try {
    return [await completeText(provider, chunkText(messages))];
  } catch (error) {
    if (!(error instanceof LlmProviderError) || error.kind !== "context" || messages.length < 2) {
      throw error;
    }
  }
  const mid = Math.floor(messages.length / 2);
  const left = await completeText(provider, chunkText(messages.slice(0, mid)));
  const right = await completeText(provider, chunkText(messages.slice(mid)));
  return [left, right];
}

/** One partial is the summary. Several are merged without sending the raw chat again. */
async function mergePartials(provider: LlmProvider, partials: readonly string[]): Promise<string> {
  if (partials.length === 0) throw new Error("summary produced no partials");
  const only = partials[0];
  if (partials.length === 1 && only !== undefined) return only;
  return completeText(provider, buildMergePrompt(partials));
}

function completeText(provider: LlmProvider, content: string): Promise<string> {
  return provider
    .complete(
      [
        { role: "system", content: SUMMARY_SYSTEM_PROMPT },
        { role: "user", content },
      ],
      COMPLETE_OPTIONS,
    )
    .then((completion) => completion.text);
}

function ownerText(summary: string, truncated: boolean, cursorMissing: boolean): string {
  const head: string[] = [];
  if (truncated) head.push(NOT_ALL_PREFIX);
  if (cursorMissing) head.push(NO_READ_MARK);
  if (head.length === 0) return summary;
  return `${head.join("\n")}\n${summary}`;
}

/**
 * Messages the chunker would put in each chunk, oldest chunk first.
 * `chunkTranscript` does not report membership, so walk the chronological
 * list and take the longest remaining prefix that is still one chunk.
 * Past eight chunks, the older groups are dropped, matching the chunker.
 */
function planChunks(messages: readonly TranscriptMessage[]): {
  groups: TranscriptMessage[][];
  truncated: boolean;
} {
  const groups: TranscriptMessage[][] = [];
  let offset = 0;
  while (offset < messages.length) {
    const size = longestOneChunkPrefix(messages, offset);
    groups.push(messages.slice(offset, offset + size));
    offset += size;
  }
  if (groups.length <= MAX_TRANSCRIPT_CHUNKS) return { groups, truncated: false };
  return { groups: groups.slice(groups.length - MAX_TRANSCRIPT_CHUNKS), truncated: true };
}

function longestOneChunkPrefix(messages: readonly TranscriptMessage[], offset: number): number {
  let low = 1;
  let high = messages.length - offset;
  let best = 1;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const result = chunkTranscript(messages.slice(offset, offset + mid));
    if (result.chunks.length === 1 && !result.truncated) {
      best = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

function chunkText(messages: readonly TranscriptMessage[]): string {
  const result = chunkTranscript(messages);
  const text = result.chunks[0];
  if (result.chunks.length !== 1 || result.truncated || text === undefined) {
    throw new Error("summary chunk did not stay one piece");
  }
  return text;
}

function toTranscript(messages: readonly Message[]): TranscriptMessage[] {
  return messages
    .map((message) => ({
      id: message.id,
      direction: message.direction,
      senderName: message.senderName,
      body: message.body,
      extra: message.extra,
      createdAt: message.createdAt,
    }))
    .sort((left, right) => {
      if (left.createdAt !== right.createdAt) return left.createdAt - right.createdAt;
      return left.id - right.id;
    });
}
