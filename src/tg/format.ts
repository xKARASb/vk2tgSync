const BODY_CHAR_LIMIT = 3500;
const MESSAGE_CHAR_LIMIT = 4000;

const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
};

/** Escapes `&`, `<` and `>` for Telegram HTML. */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>]/g, (char) => HTML_ESCAPES[char] ?? char);
}

export interface FormatMessageInput {
  peerId: number;
  title: string;
  senderName: string;
  text: string;
  /**
   * Ready HTML fragments, one per attachment.
   * They are not escaped again. A fragment is kept whole or left out.
   */
  attachments?: readonly string[];
}

export interface FormattedMessage {
  text: string;
  parse_mode: "HTML";
}

/**
 * One VK message as a Telegram HTML post.
 *
 * Title is a bold line, the sender is a plain line, then the body, attachment
 * fragments, and a link to `https://web.vk.me/convo/{peerId}`. The body is cut
 * to 3500 characters before escaping. Fragments are appended only while the
 * whole post stays within 4000 characters, and a cut never lands inside a tag.
 */
export function formatMessage(input: FormatMessageInput): FormattedMessage {
  const link = originalLink(input.peerId);
  const attachments = (input.attachments ?? []).filter((fragment) => fragment.length > 0);
  const body = input.text.slice(0, BODY_CHAR_LIMIT);

  const full = render(input.title, input.senderName, body, attachments, link);
  if (full.length <= MESSAGE_CHAR_LIMIT) {
    return html(full);
  }

  const kept = fittingAttachments(input.title, input.senderName, body, attachments, link);
  const withAttachments = render(input.title, input.senderName, body, kept, link);
  if (withAttachments.length <= MESSAGE_CHAR_LIMIT) {
    return html(withAttachments);
  }

  const fittedBody = longestPrefix(body, (prefix) => {
    return render(input.title, input.senderName, prefix, [], link).length <= MESSAGE_CHAR_LIMIT;
  });
  const withBody = render(input.title, input.senderName, fittedBody, [], link);
  if (withBody.length <= MESSAGE_CHAR_LIMIT) {
    return html(withBody);
  }

  const fittedSender = longestPrefix(input.senderName, (prefix) => {
    return render(input.title, prefix, "", [], link).length <= MESSAGE_CHAR_LIMIT;
  });
  const withSender = render(input.title, fittedSender, "", [], link);
  if (withSender.length <= MESSAGE_CHAR_LIMIT) {
    return html(withSender);
  }

  const fittedTitle = longestPrefix(input.title, (prefix) => {
    return render(prefix, "", "", [], link).length <= MESSAGE_CHAR_LIMIT;
  });
  return html(render(fittedTitle, "", "", [], link));
}

function html(text: string): FormattedMessage {
  return { text, parse_mode: "HTML" };
}

function originalLink(peerId: number): string {
  return `<a href="https://web.vk.me/convo/${peerId}">оригинал</a>`;
}

function render(
  title: string,
  senderName: string,
  rawBody: string,
  attachments: readonly string[],
  link: string,
): string {
  const lines = [`<b>${escapeHtml(title)}</b>`, `${escapeHtml(senderName)}:`];
  if (rawBody.length > 0) {
    lines.push(escapeHtml(rawBody));
  }
  lines.push("");
  for (const fragment of attachments) {
    lines.push(fragment);
  }
  lines.push(link);
  return lines.join("\n");
}

/** Keeps a prefix of whole fragments. The first fragment that would overflow ends the prefix. */
function fittingAttachments(
  title: string,
  senderName: string,
  rawBody: string,
  attachments: readonly string[],
  link: string,
): string[] {
  const kept: string[] = [];
  for (const fragment of attachments) {
    const next = [...kept, fragment];
    if (render(title, senderName, rawBody, next, link).length > MESSAGE_CHAR_LIMIT) {
      break;
    }
    kept.push(fragment);
  }
  return kept;
}

function longestPrefix(value: string, fits: (prefix: string) => boolean): string {
  if (!fits("")) {
    return "";
  }
  let low = 0;
  let high = value.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(value.slice(0, mid))) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return value.slice(0, low);
}
