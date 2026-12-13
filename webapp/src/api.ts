import type { Message, Peer, PollMedia } from "./types";

export const MESSAGE_PAGE_SIZE = 40;

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

export function messagesPath(peerId: number, before?: number): string {
  const path = `/api/peers/${peerId}/messages`;
  if (before == null) return path;
  return `${path}?before=${before}`;
}

export async function apiRequest<T>(
  initData: string,
  path: string,
  init?: { method?: string; body?: unknown; signal?: AbortSignal },
): Promise<T> {
  const headers: Record<string, string> = {
    Authorization: `tma ${initData}`,
  };
  if (init?.body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(path, {
    method: init?.method ?? "GET",
    headers,
    body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
    signal: init?.signal,
  });
  if (!response.ok) {
    throw new ApiError(response.status, await errorMessage(response));
  }
  return (await response.json()) as T;
}

export function getPeers(initData: string, signal?: AbortSignal): Promise<{ peers: Peer[] }> {
  return apiRequest(initData, "/api/peers", { signal });
}

export function getMessages(
  initData: string,
  peerId: number,
  before?: number,
  signal?: AbortSignal,
): Promise<{ messages: Message[] }> {
  return apiRequest(initData, messagesPath(peerId, before), { signal });
}

export function sendMessage(initData: string, peerId: number, text: string): Promise<Message> {
  return apiRequest(initData, messagesPath(peerId), {
    method: "POST",
    body: { text },
  });
}

export function updatePeer(
  initData: string,
  peerId: number,
  patch: { muted?: boolean; excluded?: boolean },
): Promise<Peer> {
  return apiRequest(initData, `/api/peers/${peerId}`, {
    method: "POST",
    body: patch,
  });
}

export type SummaryRequest =
  | { mode: "unread" }
  | { mode: "last"; limit: number }
  | { mode: "hours"; hours: number };

export type SummaryResult = {
  text: string;
  startMessageId: number | null;
  endMessageId: number | null;
  cached: boolean;
  truncated: boolean;
};

export function summarizePeer(initData: string, peerId: number, body: SummaryRequest): Promise<SummaryResult> {
  return apiRequest(initData, `/api/peers/${peerId}/summary`, {
    method: "POST",
    body,
  });
}

/** Fresh snapshot for one poll attachment. The path is the message row, not `ownerId`. */
export function getPoll(initData: string, messageId: number, index: number, signal?: AbortSignal): Promise<PollMedia> {
  return apiRequest(initData, `/api/polls/${messageId}/${index}`, { signal });
}

/**
 * Replace the vote on one poll. `answerIds` is every chosen option.
 * `messageId` and `index` name the row. `ownerId` is not sent.
 */
export function votePoll(
  initData: string,
  messageId: number,
  index: number,
  answerIds: readonly number[],
): Promise<PollMedia> {
  return apiRequest(initData, "/api/polls/vote", {
    method: "POST",
    body: { messageId, index, answerIds: [...answerIds] },
  });
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

async function errorMessage(response: Response): Promise<string> {
  const body = (await response.text()).trim();
  if (!body) return response.status === 502 ? "Не удалось отправить" : "Ошибка запроса";
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === "object") {
      const record = parsed as Record<string, unknown>;
      const code = record.error_code ?? record.code;
      const text = record.error_text ?? record.error_msg ?? record.text ?? record.error;
      if (typeof text === "string" && text) {
        if (typeof code === "number" || typeof code === "string") return `${code}: ${text}`;
        return text;
      }
    }
  } catch {
    // Тело — обычный текст.
  }
  return body.slice(0, 200);
}
