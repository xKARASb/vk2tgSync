import type Database from "better-sqlite3";

/**
 * Peer rows for the chat list, mute, and exclude.
 * A later title upsert keeps flags and the activity preview.
 */

type Sqlite = Database.Database;

/** Chats start at this id. Smaller positive ids are personal dialogs. */
const CHAT_PEER_MIN = 2_000_000_000;

export type PeerKind = "user" | "chat" | "group";

export interface Peer {
  peerId: number;
  title: string;
  kind: PeerKind;
  muted: boolean;
  excluded: boolean;
  lastText: string | null;
  lastAt: number | null;
  updatedAt: number;
}

export interface UpsertPeerInput {
  peerId: number;
  /**
   * Empty or omitted on insert stores the decimal peer id.
   * Empty on a later upsert keeps the title already stored.
   */
  title?: string;
  /** Unix seconds for updated_at. Defaults to the current time. */
  now?: number;
}

export interface PeerFlagPatch {
  muted?: boolean;
  excluded?: boolean;
}

interface PeerRow {
  peer_id: number;
  title: string;
  kind: string;
  muted: number;
  excluded: number;
  last_text: string | null;
  last_at: number | null;
  updated_at: number;
}

const SELECT_PEER =
  "SELECT peer_id, title, kind, muted, excluded, last_text, last_at, updated_at FROM peers";

/** `group` below 0, `chat` from 2e9, otherwise `user` (including 0). */
export function peerKind(peerId: number): PeerKind {
  assertSafeInteger(peerId, "peerId");
  if (peerId < 0) return "group";
  if (peerId >= CHAT_PEER_MIN) return "chat";
  return "user";
}

/**
 * Insert a peer or refresh its title.
 * Mute, exclude, last_text, and last_at stay as they are.
 */
export function upsertPeer(db: Sqlite, input: UpsertPeerInput): Peer {
  assertSafeInteger(input.peerId, "peerId");
  const now = input.now ?? unixSeconds();
  assertSafeInteger(now, "now");
  const rawTitle = input.title ?? "";
  const titleProvided = rawTitle !== "";
  const title = titleProvided ? rawTitle : String(input.peerId);

  db.prepare(
    `INSERT INTO peers (peer_id, title, kind, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (peer_id) DO UPDATE SET
       title = CASE WHEN ? THEN ? ELSE peers.title END,
       kind = excluded.kind,
       updated_at = ?`,
  ).run(
    input.peerId,
    title,
    peerKind(input.peerId),
    now,
    titleProvided ? 1 : 0,
    title,
    now,
  );

  return mustGetPeer(db, input.peerId);
}

export function getPeer(db: Sqlite, peerId: number): Peer | null {
  assertSafeInteger(peerId, "peerId");
  const row = db.prepare<[number], PeerRow>(`${SELECT_PEER} WHERE peer_id = ?`).get(peerId);
  return row ? mapPeer(row) : null;
}

/**
 * Set mute and/or exclude. An omitted flag is left unchanged.
 * Returns null when the peer does not exist. An empty patch does not write.
 */
export function setPeerFlags(
  db: Sqlite,
  peerId: number,
  flags: PeerFlagPatch,
  now?: number,
): Peer | null {
  assertSafeInteger(peerId, "peerId");
  const current = getPeer(db, peerId);
  if (!current) return null;
  if (flags.muted === undefined && flags.excluded === undefined) return current;

  const stamp = now ?? unixSeconds();
  assertSafeInteger(stamp, "now");
  const muted = flags.muted ?? current.muted;
  const excluded = flags.excluded ?? current.excluded;
  db.prepare(
    "UPDATE peers SET muted = ?, excluded = ?, updated_at = ? WHERE peer_id = ?",
  ).run(muted ? 1 : 0, excluded ? 1 : 0, stamp, peerId);
  return mustGetPeer(db, peerId);
}

/**
 * Peers for the Mini App list: excluded chats are omitted, muted chats stay.
 * Newest last_at first. A peer with no messages (null last_at) goes last.
 */
export function listPeers(db: Sqlite): Peer[] {
  return db
    .prepare<[], PeerRow>(
      `${SELECT_PEER}
       WHERE excluded = 0
       ORDER BY last_at IS NULL, last_at DESC, peer_id DESC`,
    )
    .all()
    .map(mapPeer);
}

/** Muted or excluded peers, for the owner's /list command. Ordered by title. */
export function listMutedOrExcludedPeers(db: Sqlite): Peer[] {
  return db
    .prepare<[], PeerRow>(
      `${SELECT_PEER}
       WHERE muted = 1 OR excluded = 1
       ORDER BY title, peer_id`,
    )
    .all()
    .map(mapPeer);
}

/**
 * Point last_text and last_at at this message when it is strictly newer.
 * A history backfill can insert in either order without rewinding the preview.
 * The same timestamp does not replace the text already stored.
 * Returns false when the peer is missing or the preview stays put.
 */
export function recordPeerActivity(
  db: Sqlite,
  peerId: number,
  lastText: string,
  lastAt: number,
  now?: number,
): boolean {
  assertSafeInteger(peerId, "peerId");
  assertSafeInteger(lastAt, "lastAt");
  if (typeof lastText !== "string") throw new TypeError("lastText must be a string");
  const stamp = now ?? unixSeconds();
  assertSafeInteger(stamp, "now");
  const result = db
    .prepare(
      `UPDATE peers
       SET last_text = ?, last_at = ?, updated_at = ?
       WHERE peer_id = ?
         AND (last_at IS NULL OR last_at < ?)`,
    )
    .run(lastText, lastAt, stamp, peerId, lastAt);
  return result.changes === 1;
}

function mustGetPeer(db: Sqlite, peerId: number): Peer {
  const peer = getPeer(db, peerId);
  if (!peer) throw new Error(`peer ${peerId} is missing`);
  return peer;
}

function mapPeer(row: PeerRow): Peer {
  return {
    peerId: row.peer_id,
    title: row.title,
    kind: asKind(row.kind),
    muted: row.muted !== 0,
    excluded: row.excluded !== 0,
    lastText: row.last_text,
    lastAt: row.last_at,
    updatedAt: row.updated_at,
  };
}

function asKind(value: string): PeerKind {
  if (value === "user" || value === "chat" || value === "group") return value;
  throw new Error(`unknown peer kind ${value}`);
}

function unixSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function assertSafeInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value)) {
    throw new TypeError(`${name} must be a safe integer`);
  }
}
