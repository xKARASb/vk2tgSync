/**
 * Contract for a chat-summary language model.
 * Implementations live elsewhere. This module does no I/O and reads no environment.
 */

/** Roles a summary sends. The model is stateless, so every call includes the full text. */
export type LlmRole = "system" | "user";

export type LlmMessage = {
  role: LlmRole;
  content: string;
};

export type LlmCompleteOptions = {
  maxTokens?: number;
  temperature?: number;
};

export type LlmCompletion = {
  text: string;
  finishReason?: string;
  promptTokens?: number;
  completionTokens?: number;
};

/**
 * One completion call. `messages` is the whole prompt for this call.
 * Options are optional hints; an implementation may apply its own defaults.
 */
export type LlmProvider = {
  complete(
    messages: readonly LlmMessage[],
    options?: LlmCompleteOptions,
  ): Promise<LlmCompletion>;
};

/**
 * Why a completion failed. Callers map this to one owner-facing phrase
 * and do not retry on their own.
 */
export type LlmErrorKind = "auth" | "quota" | "rate" | "context" | "refused" | "unavailable";

/**
 * Typed failure from an LLM provider. `kind` is the only field callers branch on.
 *
 * - auth: HTTP 401 from token exchange or from the API after one refresh, or HTTP 403 (a missing User-Agent is one cause)
 * - quota: HTTP 402, the model's token balance is spent
 * - rate: HTTP 429 after one pause
 * - context: HTTP 413 or HTTP 422 that splitting could not fix
 * - refused: HTTP 200 with finish_reason blacklist
 * - unavailable: network, timeout, HTTP 400, HTTP 404, HTTP 500 after one try, or empty content
 */
export class LlmProviderError extends Error {
  readonly kind: LlmErrorKind;

  constructor(kind: LlmErrorKind, message: string) {
    super(message);
    this.name = "LlmProviderError";
    this.kind = kind;
  }
}
