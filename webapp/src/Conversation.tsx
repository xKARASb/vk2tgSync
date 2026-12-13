import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import { getMessages, isAbortError, MESSAGE_PAGE_SIZE, summarizePeer, updatePeer, type SummaryRequest } from "./api";
import { Attachments, extraBesideMedia } from "./attachments";
import { Composer } from "./Composer";
import { sanitizeExtra } from "./extra";
import { formatTimestamp, timestampDateTime } from "./format";
import { mergeMessages } from "./messages";
import { displayTitle } from "./peers";
import { readInitData, readWebApp } from "./telegram";
import type { Message, Peer } from "./types";

type ConversationProps = {
  peer: Peer;
  onBack: () => void;
  onPeer: (peer: Peer) => void;
  onActivity: (message: Message) => void;
};

export function Conversation({ peer, onBack, onPeer, onActivity }: ConversationProps) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<"mute" | "exclude" | null>(null);
  const [summaryText, setSummaryText] = useState<string | null>(null);
  const [summaryPending, setSummaryPending] = useState(false);
  const summaryPendingRef = useRef(false);
  const peerIdRef = useRef(peer.peerId);
  peerIdRef.current = peer.peerId;
  const threadRef = useRef<HTMLDivElement>(null);
  const scrollMode = useRef<"bottom" | "keep">("bottom");
  const scrollAnchor = useRef(0);
  const loadingOlderRef = useRef(false);
  const focusMessageId = useRef<number | null>(readFocusMessageId(window.location.search));

  useEffect(() => {
    const controller = new AbortController();
    focusMessageId.current = readFocusMessageId(window.location.search);
    setLoading(true);
    setError(null);
    setMessages([]);
    setHasMore(false);
    summaryPendingRef.current = false;
    setSummaryPending(false);
    setSummaryText(null);
    scrollMode.current = "bottom";
    void (async () => {
      try {
        const page = await getMessages(readInitData(), peer.peerId, undefined, controller.signal);
        if (controller.signal.aborted) return;
        const items = Array.isArray(page.messages) ? page.messages : [];
        setMessages(mergeMessages([], items));
        setHasMore(items.length >= MESSAGE_PAGE_SIZE);
      } catch (caught) {
        if (controller.signal.aborted || isAbortError(caught)) return;
        setError("Не удалось загрузить сообщения");
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    })();
    return () => controller.abort();
  }, [peer.peerId]);

  useLayoutEffect(() => {
    const thread = threadRef.current;
    if (!thread) return;
    if (scrollMode.current === "bottom") {
      const focusId = focusMessageId.current;
      const row = focusId == null ? null : thread.querySelector(`[data-message-id="${focusId}"]`);
      if (row instanceof HTMLElement && typeof row.scrollIntoView === "function") {
        row.scrollIntoView({ block: "center" });
        return;
      }
      thread.scrollTop = thread.scrollHeight;
      return;
    }
    thread.scrollTop = thread.scrollHeight - scrollAnchor.current;
  }, [messages]);

  async function loadOlder() {
    const oldest = messages[0];
    if (!oldest || !hasMore || loadingOlderRef.current) return;
    loadingOlderRef.current = true;
    setLoadingOlder(true);
    setError(null);
    const thread = threadRef.current;
    scrollAnchor.current = thread ? thread.scrollHeight - thread.scrollTop : 0;
    scrollMode.current = "keep";
    try {
      const page = await getMessages(readInitData(), peer.peerId, oldest.id);
      const items = Array.isArray(page.messages) ? page.messages : [];
      const merged = mergeMessages(messages, items);
      setMessages(merged);
      setHasMore(merged.length > messages.length && items.length >= MESSAGE_PAGE_SIZE);
    } catch {
      scrollMode.current = "bottom";
      setError("Не удалось загрузить сообщения");
    } finally {
      loadingOlderRef.current = false;
      setLoadingOlder(false);
    }
  }

  async function changePeer(patch: { muted?: boolean; excluded?: boolean }, action: "mute" | "exclude") {
    if (pendingAction) return;
    setPendingAction(action);
    setActionError(null);
    try {
      const updated = await updatePeer(readInitData(), peer.peerId, patch);
      onPeer(updated);
    } catch (caught) {
      setActionError(caught instanceof Error && caught.message ? caught.message : "Не удалось изменить чат");
    } finally {
      setPendingAction(null);
    }
  }

  async function requestSummary(body: SummaryRequest) {
    if (summaryPendingRef.current) return;
    const peerId = peer.peerId;
    summaryPendingRef.current = true;
    setSummaryPending(true);
    setActionError(null);
    try {
      const result = await summarizePeer(readInitData(), peerId, body);
      if (peerIdRef.current !== peerId) return;
      setSummaryText(result.text);
    } catch (caught) {
      if (peerIdRef.current !== peerId) return;
      setActionError(caught instanceof Error && caught.message ? caught.message : "Не удалось получить сводку");
    } finally {
      if (peerIdRef.current === peerId) {
        summaryPendingRef.current = false;
        setSummaryPending(false);
      }
    }
  }

  function onExtraClick(event: MouseEvent<HTMLDivElement>) {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const anchor = target.closest("a");
    const href = anchor?.getAttribute("href");
    const openLink = readWebApp()?.openLink;
    if (!href || !openLink) return;
    event.preventDefault();
    openLink(href);
  }

  const title = displayTitle(peer);

  return (
    <div className="app">
      <header className="header conversation-header">
        <div className="header-row">
          <button type="button" className="back" aria-label="Назад" onClick={onBack}>
            <span aria-hidden="true">←</span>
          </button>
          <h1>{title}</h1>
        </div>
        <div className="header-actions">
          <button
            type="button"
            className="action"
            disabled={pendingAction != null}
            onClick={() => void changePeer({ muted: !peer.muted }, "mute")}
          >
            {peer.muted ? "Со звуком" : "Без звука"}
          </button>
          <button
            type="button"
            className="action danger"
            disabled={pendingAction != null}
            onClick={() => void changePeer({ excluded: true }, "exclude")}
          >
            Исключить
          </button>
          <button
            type="button"
            className="action"
            disabled={summaryPending}
            onClick={() => void requestSummary({ mode: "unread" })}
          >
            Непрочитанные
          </button>
          <button
            type="button"
            className="action"
            disabled={summaryPending}
            onClick={() => void requestSummary({ mode: "last", limit: 50 })}
          >
            Последние 50
          </button>
          <button
            type="button"
            className="action"
            disabled={summaryPending}
            onClick={() => void requestSummary({ mode: "hours", hours: 24 })}
          >
            За сутки
          </button>
        </div>
      </header>
      {summaryText != null ? <p className="summary">{summaryText}</p> : null}
      <div className="thread" ref={threadRef}>
        {hasMore ? (
          <button type="button" className="earlier" disabled={loadingOlder} onClick={() => void loadOlder()}>
            {loadingOlder ? "Загрузка…" : "Раньше"}
          </button>
        ) : null}
        {loading ? <p className="status">Загрузка…</p> : null}
        {error ? (
          <p className="notice" role="alert">
            {error}
          </p>
        ) : null}
        {actionError ? (
          <p className="notice" role="alert">
            {actionError}
          </p>
        ) : null}
        {!loading && messages.length === 0 && !error ? <p className="status">Пока нет сообщений</p> : null}
        {messages.map((message) => {
          const media = Array.isArray(message.media) ? message.media : [];
          const rawExtra = message.extra ? extraBesideMedia(message.extra, media) : "";
          const extra = rawExtra ? sanitizeExtra(rawExtra) : "";
          return (
            <article
              key={message.id}
              className={`bubble ${message.direction === "out" ? "out" : "in"}`}
              data-direction={message.direction}
              data-message-id={message.id}
            >
              {message.direction === "in" && message.senderName ? (
                <span className="sender">{message.senderName}</span>
              ) : null}
              {message.body ? <p className="body">{message.body}</p> : null}
              {media.length > 0 ? <Attachments messageId={message.id} media={media} /> : null}
              {extra ? (
                <div className="extra" onClick={onExtraClick} dangerouslySetInnerHTML={{ __html: extra }} />
              ) : null}
              <time dateTime={timestampDateTime(message.createdAt)}>{formatTimestamp(message.createdAt)}</time>
            </article>
          );
        })}
      </div>
      <Composer
        peerId={peer.peerId}
        onSent={(message) => {
          focusMessageId.current = null;
          scrollMode.current = "bottom";
          setMessages((current) => mergeMessages(current, [message]));
          onActivity(message);
        }}
      />
    </div>
  );
}

/** Row id from `?msg=`. The Telegram poll button opens `/?peer=&msg=`. */
function readFocusMessageId(search: string): number | null {
  const raw = new URLSearchParams(search).get("msg");
  if (raw == null || !/^[1-9]\d*$/.test(raw)) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) ? id : null;
}
