import type { PollMedia } from "./types";

/**
 * Shows a stored poll: the question, each option, and the counts.
 * Does not fetch `/api/polls` and does not offer a vote.
 */
export function Poll({ poll }: { poll: PollMedia }) {
  const question = typeof poll.question === "string" ? poll.question : "";
  const answers = Array.isArray(poll.answers) ? poll.answers : [];
  const total = typeof poll.votes === "number" && Number.isFinite(poll.votes) ? poll.votes : null;

  return (
    <div className="poll">
      {question ? <p className="poll-question">{question}</p> : null}
      {answers.length > 0 ? (
        <ul className="poll-options">
          {answers.map((answer, index) => (
            <li className="poll-option" key={`${answer.id}:${index}`}>
              <span className="poll-option-text">{answer.text}</span>
              <span className="poll-votes">{answer.votes}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {total != null ? <p className="poll-total">Голосов: {total}</p> : null}
    </div>
  );
}
