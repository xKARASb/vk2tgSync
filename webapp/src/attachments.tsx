import { useEffect, useState, type ReactNode } from "react";
import { Poll } from "./poll";
import { readInitData } from "./telegram";
import type { DocMedia, MediaItem } from "./types";

/**
 * Renders `messages.media` for one chat row.
 *
 * A file address comes from POST `/api/media/ticket`, which sends the `tma`
 * header. The returned path is used as `src` or `href`, so that request does
 * not send the header. A poll receives the row id and attachment index and
 * loads its own snapshot.
 */

const FILE_KINDS = new Set<MediaItem["kind"]>(["voice", "photo", "video", "sticker", "graffiti", "doc"]);

const EXTRA_LABEL: Record<MediaItem["kind"], string> = {
  voice: "голос",
  photo: "фото",
  video: "видео",
  sticker: "стикер",
  graffiti: "граффити",
  doc: "файл",
  poll: "опрос",
};

const IMAGE_ALT: Record<"photo" | "sticker" | "graffiti", string> = {
  photo: "фото",
  sticker: "стикер",
  graffiti: "граффити",
};

/**
 * Drops extra lines whose kind is already shown from `media`.
 * Clip, audio, link, and any other kind stay. An empty list keeps every line.
 * The caller still runs `sanitizeExtra` on what remains.
 */
export function extraBesideMedia(extra: string, media: readonly MediaItem[]): string {
  const hidden = new Set<string>();
  for (const item of media) {
    const label = EXTRA_LABEL[item.kind];
    if (label) hidden.add(label);
  }
  if (hidden.size === 0) return extra;
  return extra
    .split(/\r?\n|<br\s*\/?>/i)
    .filter((line) => {
      const label = lineLabel(line);
      return label === null || !hidden.has(label);
    })
    .join("\n")
    .trim();
}

export function Attachments({ messageId, media }: { messageId: number; media: readonly MediaItem[] }) {
  if (media.length === 0) return null;
  return (
    <div className="attachments">
      {media.map((item, index) => (
        <Attachment key={`${messageId}:${index}`} messageId={messageId} index={index} item={item} />
      ))}
    </div>
  );
}

function Attachment({ messageId, index, item }: { messageId: number; index: number; item: MediaItem }) {
  if (item.kind === "poll") return <Poll poll={item} messageId={messageId} index={index} />;
  if (!FILE_KINDS.has(item.kind)) return null;
  return (
    <TicketSrc messageId={messageId} index={index}>
      {(url) => fileElement(item, url)}
    </TicketSrc>
  );
}

function TicketSrc({
  messageId,
  index,
  children,
}: {
  messageId: number;
  index: number;
  children: (url: string) => ReactNode;
}) {
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    void (async () => {
      const next = await loadTicket(messageId, index, controller.signal);
      if (!cancelled) setUrl(next);
    })();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [messageId, index]);

  if (!url) return null;
  return children(url);
}

function fileElement(item: MediaItem, url: string): ReactNode {
  switch (item.kind) {
    case "photo":
    case "sticker":
    case "graffiti":
      return <img className="attachment-image" src={url} alt={IMAGE_ALT[item.kind]} />;
    case "voice":
      return <audio className="attachment-audio" src={url} controls preload="none" />;
    case "video":
      return (
        <video
          className={item.shape === "video_message" ? "attachment-video round" : "attachment-video"}
          src={url}
          controls
          playsInline
          preload="none"
        />
      );
    case "doc": {
      const name = downloadName(item);
      return (
        <a className="attachment-file" href={url} download={name}>
          {name}
        </a>
      );
    }
    default:
      return null;
  }
}

async function loadTicket(messageId: number, index: number, signal: AbortSignal): Promise<string | null> {
  try {
    const response = await fetch("/api/media/ticket", {
      method: "POST",
      headers: {
        Authorization: `tma ${readInitData()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ messageId, index }),
      signal,
    });
    if (!response.ok) return null;
    const payload: unknown = await response.json();
    if (!payload || typeof payload !== "object") return null;
    const url = (payload as { url?: unknown }).url;
    return typeof url === "string" && isTicketPath(url) ? url : null;
  } catch {
    return null;
  }
}

function isTicketPath(url: string): boolean {
  if (!url.startsWith("/media/") || url.startsWith("//")) return false;
  let parsed: URL;
  try {
    parsed = new URL(url, "https://ticket.local");
  } catch {
    return false;
  }
  if (parsed.origin !== "https://ticket.local") return false;
  if (!/^\/media\/\d+\/\d+$/.test(parsed.pathname)) return false;
  const ticket = parsed.searchParams.get("ticket");
  return typeof ticket === "string" && ticket.length > 0 && parsed.hash.length === 0;
}

function downloadName(item: DocMedia): string {
  const title = typeof item.title === "string" ? item.title.replace(/[/\\]/g, " ").replace(/\s+/g, " ").trim() : "";
  if (title) return title;
  const ext = typeof item.ext === "string" ? item.ext.trim().replace(/^\./, "") : "";
  if (/^[A-Za-z0-9]{1,8}$/.test(ext)) return `file.${ext}`;
  return "файл";
}

function lineLabel(line: string): string | null {
  const text = line
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .trim();
  if (!text) return null;
  const head = text.split(":")[0]?.trim().toLowerCase() ?? "";
  return head.length > 0 ? head : null;
}
