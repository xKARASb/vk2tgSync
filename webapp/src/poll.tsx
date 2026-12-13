import { useEffect, useRef, useState } from "react";
import { getPoll, isAbortError, votePoll } from "./api";
import { readInitData } from "./telegram";
import type { PollMedia } from "./types";

/**
 * Shows a poll and votes through the Mini App session.
 * Opening the row calls GET `/api/polls/:messageId/:index`.
 * An option calls POST `/api/polls/vote` and this view swaps in that response.
 * Buttons stay off while either request is in flight.
 * A closed poll, or one with `canVote` not true, has no buttons.
 */
export function Poll({ poll, messageId, index }: { poll: PollMedia; messageId: number; index: number }) {
  const [snapshot, setSnapshot] = useState(poll);
  const [pending, setPending] = useState(true);
  const snapshotRef = useRef(snapshot);
  const pendingRef = useRef(true);
  const mountedRef = useRef(true);
  snapshotRef.current = snapshot;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let alive = true;
    pendingRef.current = true;
    setPending(true);
    void (async () => {
      try {
        const fresh = await getPoll(readInitData(), messageId, index, controller.signal);
        if (alive && isPollSnapshot(fresh)) setSnapshot(fresh);
      } catch (caught) {
        if (!alive || isAbortError(caught)) return;
      } finally {
        if (alive) {
          pendingRef.current = false;
          setPending(false);
        }
      }
    })();
    return () => {
      alive = false;
      controller.abort();
    };
  }, [messageId, index]);

  async function choose(answerId: number) {
    if (pendingRef.current) return;
    const next = nextAnswerIds(snapshotRef.current, answerId);
    if (next == null) return;
    pendingRef.current = true;
    setPending(true);
    try {
      const fresh = await votePoll(readInitData(), messageId, index, next);
      if (!mountedRef.current) return;
      if (isPollSnapshot(fresh)) setSnapshot(fresh);
    } catch {
      // Keep the last snapshot. The buttons enable again for another try.
    } finally {
      if (mountedRef.current) {
        pendingRef.current = false;
        setPending(false);
      }
    }
  }

  const question = typeof snapshot.question === "string" ? snapshot.question : "";
  const answers = Array.isArray(snapshot.answers) ? snapshot.answers : [];
  const total = typeof snapshot.votes === "number" && Number.isFinite(snapshot.votes) ? snapshot.votes : null;
  const voting = snapshot.canVote === true && snapshot.closed !== true;
  const chosen = new Set((snapshot.answerIds ?? []).filter((id) => Number.isSafeInteger(id)));

  return (
    <div className="poll">
      {question ? <p className="poll-question">{question}</p> : null}
      {answers.length > 0 ? (
        <ul className="poll-options">
          {answers.map((answer, answerIndex) => {
            const text = typeof answer.text === "string" ? answer.text : "";
            const votes = answer.votes;
            const id = answer.id;
            const pressed = chosen.has(id);
            return (
              <li className="poll-option" key={`${id}:${answerIndex}`}>
                {voting && Number.isSafeInteger(id) ? (
                  <button
                    type="button"
                    className="poll-choice"
                    aria-pressed={pressed}
                    disabled={pending}
                    onClick={() => void choose(id)}
                  >
                    <span className="poll-option-text">{text}</span>
                    <span className="poll-votes">{votes}</span>
                  </button>
                ) : (
                  <>
                    <span className="poll-option-text">{text}</span>
                    <span className="poll-votes">{votes}</span>
                  </>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
      {total != null ? <p className="poll-total">Голосов: {total}</p> : null}
    </div>
  );
}

function nextAnswerIds(poll: PollMedia, answerId: number): number[] | null {
  if (!Number.isSafeInteger(answerId) || answerId <= 0) return null;
  const current = (poll.answerIds ?? []).filter((id) => Number.isSafeInteger(id) && id > 0);
  if (poll.multiple === true) {
    const next = current.includes(answerId) ? current.filter((id) => id !== answerId) : [...current, answerId];
    if (next.length === 0 && poll.disableUnvote === true) return null;
    return next;
  }
  if (current.length === 1 && current[0] === answerId) {
    if (poll.disableUnvote === true) return null;
    return [];
  }
  return [answerId];
}

function isPollSnapshot(value: unknown): value is PollMedia {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return record.kind === "poll" && typeof record.ownerId === "number" && typeof record.pollId === "number";
}
