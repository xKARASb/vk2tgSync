import { describe, expect, it } from "vitest";
import { filterPeersByTitle, readPeerRequest, sortPeersNewestFirst } from "./peers";
import type { Peer } from "./types";

function peer(overrides: Partial<Peer> = {}): Peer {
  return {
    peerId: 1,
    title: "Алиса",
    kind: "user",
    muted: false,
    excluded: false,
    lastText: "Привет",
    lastAt: 100,
    ...overrides,
  };
}

describe("filterPeersByTitle", () => {
  const peers = [
    peer({ peerId: 1, title: "Алиса" }),
    peer({ peerId: 2, title: "Борис", lastText: "Алиса писала" }),
  ];

  it("returns every chat when the query is empty", () => {
    expect(filterPeersByTitle(peers, "  ").map((item) => item.peerId)).toEqual([1, 2]);
  });

  it("matches the title without case and ignores the last message", () => {
    expect(filterPeersByTitle(peers, " бор ").map((item) => item.title)).toEqual(["Борис"]);
    expect(filterPeersByTitle(peers, "алиса").map((item) => item.title)).toEqual(["Алиса"]);
  });
});

describe("sortPeersNewestFirst", () => {
  it("puts the latest activity first and peers without it last", () => {
    const sorted = sortPeersNewestFirst([
      peer({ peerId: 1, lastAt: 10 }),
      peer({ peerId: 2, lastAt: null }),
      peer({ peerId: 3, lastAt: 30 }),
    ]);
    expect(sorted.map((item) => item.peerId)).toEqual([3, 1, 2]);
  });
});

describe("readPeerRequest", () => {
  it("reads peer from the query and prefers it over start_param", () => {
    expect(readPeerRequest("?peer=12", "p9")).toEqual({ kind: "id", peerId: 12 });
    expect(readPeerRequest("", "p2000000001")).toEqual({ kind: "id", peerId: 2000000001 });
    expect(readPeerRequest("", "p-5")).toEqual({ kind: "id", peerId: -5 });
  });

  it("ignores a missing link and rejects a broken id", () => {
    expect(readPeerRequest("", undefined)).toEqual({ kind: "none" });
    expect(readPeerRequest("", "chat")).toEqual({ kind: "none" });
    expect(readPeerRequest("?peer=abc", "p4")).toEqual({ kind: "invalid" });
  });
});
