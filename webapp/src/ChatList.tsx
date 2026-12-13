import { displayTitle, filterPeersByTitle, previewText, titleInitial } from "./peers";
import { formatTimestamp, timestampDateTime } from "./format";
import type { Peer } from "./types";

export type ChatListProps = {
  peers: readonly Peer[];
  query: string;
  loading: boolean;
  notice: string | null;
  onQuery: (value: string) => void;
  onOpen: (peerId: number) => void;
};

export function ChatList({ peers, query, loading, notice, onQuery, onOpen }: ChatListProps) {
  const filtered = filterPeersByTitle(peers, query);
  const emptyLabel = peers.length === 0 ? "Пока нет чатов" : "Ничего не найдено";
  const showEmpty = !loading && filtered.length === 0 && (peers.length > 0 || !notice);

  return (
    <div className="app">
      <header className="header">
        <h1>Чаты</h1>
      </header>
      <label className="search">
        <span className="sr-only">Поиск по названию</span>
        <input
          type="search"
          placeholder="Поиск"
          enterKeyHint="search"
          autoComplete="off"
          value={query}
          onChange={(event) => onQuery(event.target.value)}
        />
      </label>
      {notice ? (
        <p className="notice" role="alert">
          {notice}
        </p>
      ) : null}
      {loading ? <p className="status">Загрузка…</p> : null}
      {showEmpty ? <p className="status">{emptyLabel}</p> : null}
      {filtered.length > 0 ? (
        <ul className="chats">
          {filtered.map((peer) => {
            const title = displayTitle(peer);
            const preview = previewText(peer.lastText);
            return (
              <li key={peer.peerId}>
                <button type="button" className="chat" onClick={() => onOpen(peer.peerId)}>
                  <span className="avatar" aria-hidden="true">
                    {titleInitial(title)}
                  </span>
                  <span className="title-line">
                    <span className="title">{title}</span>
                    {peer.muted ? <span className="badge">без звука</span> : null}
                  </span>
                  <time dateTime={timestampDateTime(peer.lastAt)}>{formatTimestamp(peer.lastAt)}</time>
                  <span className="preview">{preview || "Нет сообщений"}</span>
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
