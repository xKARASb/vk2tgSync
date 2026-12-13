import { useEffect, useState } from "react";
import { getPeers, isAbortError } from "./api";
import { ChatList } from "./ChatList";
import { Conversation } from "./Conversation";
import { readPeerRequest, sortPeersNewestFirst } from "./peers";
import { readInitData, readStartParam, readWebApp } from "./telegram";
import { applyTheme } from "./theme";
import type { Message, Peer } from "./types";

export function App() {
  const [peers, setPeers] = useState<Peer[]>([]);
  const [openedId, setOpenedId] = useState<number | null>(null);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    const webApp = readWebApp();
    webApp?.ready();
    webApp?.expand();
    paintTheme();
    if (!webApp?.onEvent) return;
    const onTheme = () => paintTheme();
    webApp.onEvent("themeChanged", onTheme);
    return () => webApp.offEvent?.("themeChanged", onTheme);
  }, []);

  useEffect(() => {
    const back = readWebApp()?.BackButton;
    if (!back) return;
    if (openedId == null) {
      back.hide();
      return;
    }
    const close = () => setOpenedId(null);
    back.onClick(close);
    back.show();
    return () => {
      back.offClick(close);
      back.hide();
    };
  }, [openedId]);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const data = await getPeers(readInitData(), controller.signal);
        if (controller.signal.aborted) return;
        const visible = (Array.isArray(data.peers) ? data.peers : []).filter((peer) => !peer.excluded);
        setPeers(visible);
        const request = readPeerRequest(window.location.search, readStartParam());
        if (request.kind === "invalid") {
          setNotice("Чат не найден");
          return;
        }
        if (request.kind === "id") {
          if (visible.some((peer) => peer.peerId === request.peerId)) setOpenedId(request.peerId);
          else setNotice("Чат не найден");
        }
      } catch (caught) {
        if (controller.signal.aborted || isAbortError(caught)) return;
        setNotice("Не удалось загрузить чаты");
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    })();
    return () => controller.abort();
  }, []);

  function onPeer(updated: Peer) {
    if (updated.excluded) {
      setPeers((current) => current.filter((peer) => peer.peerId !== updated.peerId));
      setOpenedId(null);
      return;
    }
    setPeers((current) => current.map((peer) => (peer.peerId === updated.peerId ? updated : peer)));
  }

  function onActivity(message: Message) {
    const lastText = message.body || (message.extra ? "вложение" : "");
    setPeers((current) =>
      current.map((peer) =>
        peer.peerId === message.peerId ? { ...peer, lastText, lastAt: message.createdAt } : peer,
      ),
    );
  }

  const opened = peers.find((peer) => peer.peerId === openedId);
  if (opened) {
    return <Conversation peer={opened} onBack={() => setOpenedId(null)} onPeer={onPeer} onActivity={onActivity} />;
  }

  return (
    <ChatList
      peers={sortPeersNewestFirst(peers)}
      query={query}
      loading={loading}
      notice={notice}
      onQuery={setQuery}
      onOpen={setOpenedId}
    />
  );
}

function paintTheme() {
  const webApp = readWebApp();
  applyTheme(webApp?.themeParams);
  const header = webApp?.themeParams.header_bg_color;
  const background = webApp?.themeParams.bg_color;
  if (header) webApp?.setHeaderColor?.(header);
  if (background) webApp?.setBackgroundColor?.(background);
}
