/**
 * HTML fragment of one VK poll for a Telegram message.
 *
 * The question, each answer with its vote count, and the poll total.
 * Question and answer text are escaped for Telegram HTML. The fragment
 * has no vote control. An empty question does not throw.
 */

import { escapeHtml } from "./format.js";

export interface PollCaptionAnswer {
  /** Option text shown to the reader. */
  text: string;
  /** Votes cast for this option. */
  votes: number;
}

export interface PollCaptionInput {
  /** Poll question. An empty string is allowed. */
  question: string;
  /**
   * Total from the poll's `votes` field.
   * This is not recomputed from the options: a multiple-choice poll can
   * have more option votes than voters.
   */
  votes: number;
  answers: readonly PollCaptionAnswer[];
}

/**
 * Build the poll fragment. Ready for `formatMessage` attachments:
 * the formatter does not escape it again.
 */
export function pollCaption(input: PollCaptionInput): string {
  const lines = [`Опрос: ${escapeHtml(input.question)}`];
  for (const answer of input.answers) {
    lines.push(`• ${escapeHtml(answer.text)} — ${answer.votes}`);
  }
  lines.push(`Голосов: ${input.votes}`);
  return lines.join("\n");
}
