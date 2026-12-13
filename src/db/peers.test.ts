import { describe, expect, it } from "vitest";
import { openDatabase } from "./open.js";
import {
  getPeer,
  listMutedOrExcludedPeers,
  listPeers,
  peerKind,
  recordPeerActivity,
  setPeerFlags,
  upsertPeer,
  type Peer,
} from "./peers.js";

type Bridge = ReturnType<typeof openDatabase>;

function withMemory(run: (db: Bridge) => void): void {
  const db = openDatabase(":memory:");
  try {
    run(db);
  } finally {
    db.close();
  }
}

describe("peerKind", () => {
  it("classifies group, user, and chat ids", () => {
    expect(peerKind(-1)).toBe("group");
    expect(peerKind(0)).toBe("user");
    expect(peerKind(1)).toBe("user");
    expect(peerKind(1_999_999_999)).toBe("user");
    expect(peerKind(2_000_000_000)).toBe("chat");
    expect(peerKind(2_000_000_001)).toBe("chat");
  });
});

describe("upsertPeer", () => {
  it("stores the decimal id until a title is known", () => {
    withMemory((db) => {
      expect(upsertPeer(db, { peerId: 42, now: 10 })).toEqual({
        peerId: 42,
        title: "42",
        kind: "user",
        muted: false,
        excluded: false,
        lastText: null,
        lastAt: null,
        updatedAt: 10,
      });
      expect(upsertPeer(db, { peerId: -7, title: "", now: 11 }).title).toBe("-7");
      expect(getPeer(db, -7)?.kind).toBe("group");
      expect(upsertPeer(db, { peerId: 2_000_000_000, now: 12 }).kind).toBe("chat");
    });
  });

  it("replaces a title and keeps flags and the preview", () => {
    withMemory((db) => {
      upsertPeer(db, { peerId: 5, title: "Ann", now: 1 });
      setPeerFlags(db, 5, { muted: true, excluded: true }, 2);
      recordPeerActivity(db, 5, "hi", 50, 3);

      const renamed = upsertPeer(db, { peerId: 5, title: "Anna", now: 4 });
      expect(renamed).toEqual({
        peerId: 5,
        title: "Anna",
        kind: "user",
        muted: true,
        excluded: true,
        lastText: "hi",
        lastAt: 50,
        updatedAt: 4,
      });

      expect(upsertPeer(db, { peerId: 5, now: 6 }).title).toBe("Anna");
      expect(upsertPeer(db, { peerId: 5, title: "", now: 7 }).title).toBe("Anna");
    });
  });

  it("rejects a peer id that is not a safe integer", () => {
    withMemory((db) => {
      expect(() => upsertPeer(db, { peerId: 1.5, now: 1 })).toThrow(TypeError);
      expect(getPeer(db, 1)).toBeNull();
    });
  });
});

describe("setPeerFlags", () => {
  it("sets mute and exclude independently and can clear them", () => {
    withMemory((db) => {
      upsertPeer(db, { peerId: 3, title: "Chat", now: 1 });

      expect(setPeerFlags(db, 3, { muted: true }, 2)).toMatchObject({
        muted: true,
        excluded: false,
        updatedAt: 2,
      });
      expect(setPeerFlags(db, 3, { excluded: true }, 3)).toMatchObject({
        muted: true,
        excluded: true,
        updatedAt: 3,
      });
      expect(setPeerFlags(db, 3, { muted: false }, 4)).toMatchObject({
        muted: false,
        excluded: true,
        updatedAt: 4,
      });
      expect(setPeerFlags(db, 3, { excluded: false }, 5)).toMatchObject({
        muted: false,
        excluded: false,
        updatedAt: 5,
      });
    });
  });

  it("returns null for a missing peer and does not write an empty patch", () => {
    withMemory((db) => {
      expect(setPeerFlags(db, 9, { muted: true }, 1)).toBeNull();
      upsertPeer(db, { peerId: 9, now: 2 });
      const same = setPeerFlags(db, 9, {}, 99);
      expect(same?.updatedAt).toBe(2);
      expect(same?.muted).toBe(false);
    });
  });
});

describe("listPeers", () => {
  it("omits excluded peers and orders the rest by newest activity", () => {
    withMemory((db) => {
      const peer = (peerId: number, title: string): Peer =>
        upsertPeer(db, { peerId, title, now: 1 });

      peer(1, "old");
      peer(2, "fresh");
      peer(4, "also fresh");
      peer(3, "quiet");
      peer(5, "hidden");
      recordPeerActivity(db, 1, "a", 10, 2);
      recordPeerActivity(db, 2, "b", 30, 2);
      recordPeerActivity(db, 4, "c", 30, 2);
      recordPeerActivity(db, 5, "d", 99, 2);
      setPeerFlags(db, 1, { muted: true }, 3);
      setPeerFlags(db, 5, { excluded: true }, 3);

      expect(listPeers(db).map((item) => item.peerId)).toEqual([4, 2, 1, 3]);
      expect(listPeers(db).map((item) => item.muted)).toEqual([false, false, true, false]);
      expect(listPeers(db).find((item) => item.peerId === 3)).toMatchObject({
        lastText: null,
        lastAt: null,
      });
    });
  });
});

describe("listMutedOrExcludedPeers", () => {
  it("returns muted and excluded peers once, by title", () => {
    withMemory((db) => {
      upsertPeer(db, { peerId: 1, title: "b muted", now: 1 });
      upsertPeer(db, { peerId: 2, title: "a excluded", now: 1 });
      upsertPeer(db, { peerId: 3, title: "c open", now: 1 });
      upsertPeer(db, { peerId: 4, title: "a both", now: 1 });
      setPeerFlags(db, 1, { muted: true }, 2);
      setPeerFlags(db, 2, { excluded: true }, 2);
      setPeerFlags(db, 4, { muted: true, excluded: true }, 2);

      expect(listMutedOrExcludedPeers(db).map((item) => item.peerId)).toEqual([4, 2, 1]);
    });
  });
});

describe("recordPeerActivity", () => {
  it("moves the preview forward and leaves an older message in place", () => {
    withMemory((db) => {
      upsertPeer(db, { peerId: 8, title: "Ann", now: 1 });
      expect(recordPeerActivity(db, 8, "first", 100, 2)).toBe(true);
      expect(getPeer(db, 8)).toMatchObject({
        lastText: "first",
        lastAt: 100,
        updatedAt: 2,
      });

      expect(recordPeerActivity(db, 8, "older", 99, 3)).toBe(false);
      expect(recordPeerActivity(db, 8, "same second", 100, 4)).toBe(false);
      expect(getPeer(db, 8)).toMatchObject({
        lastText: "first",
        lastAt: 100,
        updatedAt: 2,
      });

      expect(recordPeerActivity(db, 8, "", 101, 5)).toBe(true);
      expect(getPeer(db, 8)?.lastText).toBe("");
      expect(recordPeerActivity(db, 404, "x", 1, 6)).toBe(false);
    });
  });
});
