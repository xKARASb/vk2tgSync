import type { Peer } from "./types";

export type PeerRequest =
  | { kind: "none" }
  | { kind: "invalid" }
  | { kind: "id"; peerId: number };

export function displayTitle(peer: Pick<Peer, "title" | "peerId">): string {
  const title = peer.title.trim();
  return title || String(peer.peerId);
}

export function titleInitial(title: string): string {
  const first = [...title.trim()][0];
  return first ? first.toLocaleUpperCase("ru") : "?";
}

export function previewText(lastText: string | null): string {
  if (!lastText) return "";
  return lastText.replaceAll(/\s+/g, " ").trim();
}

export function sortPeersNewestFirst(peers: readonly Peer[]): Peer[] {
  return [...peers].sort((a, b) => {
    const recent = (b.lastAt ?? Number.NEGATIVE_INFINITY) - (a.lastAt ?? Number.NEGATIVE_INFINITY);
    if (recent !== 0) return recent;
    return b.peerId - a.peerId;
  });
}

export function filterPeersByTitle(peers: readonly Peer[], query: string): Peer[] {
  const needle = query.trim().toLocaleLowerCase("ru");
  if (!needle) return [...peers];
  return peers.filter((peer) => displayTitle(peer).toLocaleLowerCase("ru").includes(needle));
}

export function readPeerRequest(search: string, startParam: string | undefined): PeerRequest {
  const params = new URLSearchParams(search);
  if (params.has("peer")) return parsePeerId(params.get("peer"));
  if (!startParam?.startsWith("p")) return { kind: "none" };
  return parsePeerId(startParam.slice(1));
}

function parsePeerId(value: string | null): PeerRequest {
  if (value == null || !/^-?\d+$/.test(value)) return { kind: "invalid" };
  const peerId = Number(value);
  if (!Number.isSafeInteger(peerId)) return { kind: "invalid" };
  return { kind: "id", peerId };
}
