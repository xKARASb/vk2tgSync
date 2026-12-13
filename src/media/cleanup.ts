import { lstatSync, readdirSync, realpathSync, rmdirSync, unlinkSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type Database from "better-sqlite3";

import { isFresh, removeMediaFile } from "./store.js";

/**
 * Delete stored attachment files that are past retention or over the size cap,
 * and delete files under `DATA_DIR/media` that have no `media_files` row.
 *
 * Retention is `isFresh`: `stored_at + retentionDays * 86400` seconds, not a
 * local midnight. The cap is `maxTotalMb * 1024 * 1024` bytes of `byte_size`.
 * Oldest `stored_at` is evicted first, then the lower message id, then the
 * lower attach index. The `messages` row and its media JSON stay. Nothing
 * outside `DATA_DIR/media` is removed. This module does not read the environment.
 */

type Sqlite = Database.Database;

const MEDIA_DIR = "media";
const HOUR_MS = 60 * 60 * 1000;
const BYTES_PER_MB = 1024 * 1024;

const SELECT_OLDEST = `SELECT message_id, attach_index, byte_size, stored_at
  FROM media_files
  ORDER BY stored_at ASC, message_id ASC, attach_index ASC`;

export interface SweepOptions {
  db: Sqlite;
  /** Absolute or relative data directory. Files live in `{dataDir}/media`. */
  dataDir: string;
  /** Integer greater than zero. Passed to `isFresh`. */
  retentionDays: number;
  /** Integer greater than zero, or null when there is no size cap. */
  maxTotalMb: number | null;
  /** Unix seconds the retention window is compared against. */
  now: number;
}

export interface StartOptions {
  db: Sqlite;
  dataDir: string;
  retentionDays: number;
  maxTotalMb: number | null;
  /**
   * Unix seconds for each sweep. Called again on the hourly tick.
   * Defaults to the current time.
   */
  now?: () => number;
}

interface StoredRow {
  message_id: number;
  attach_index: number;
  byte_size: number;
  stored_at: number;
}

let timer: ReturnType<typeof setInterval> | undefined;

/**
 * Delete expired `media_files` rows and their files, then evict the oldest
 * until `byte_size` fits the cap, then delete orphan files inside `dataDir/media`.
 */
export function sweep(options: SweepOptions): void {
  assertSweepOptions(options);
  deleteExpired(options);
  deleteUntilUnderCap(options);
  deleteOrphanFiles(options.dataDir, keptRelPaths(options.db));
}

/** Run `sweep` immediately, then once an hour until `stop`. A later `start` replaces the timer. */
export function start(options: StartOptions): void {
  assertSchedule(options);
  stop();
  const run = (): void => {
    const now = options.now ? options.now() : Math.floor(Date.now() / 1000);
    sweep({
      db: options.db,
      dataDir: options.dataDir,
      retentionDays: options.retentionDays,
      maxTotalMb: options.maxTotalMb,
      now,
    });
  };
  run();
  timer = setInterval(run, HOUR_MS);
  if (typeof timer !== "number") timer.unref();
}

/** Clear the hourly timer. Idempotent. */
export function stop(): void {
  if (timer === undefined) return;
  clearInterval(timer);
  timer = undefined;
}

function assertSchedule(options: StartOptions): void {
  assertDataDir(options.dataDir);
  assertRetentionDays(options.retentionDays);
  capInBytes(options.maxTotalMb);
  if (options.now !== undefined && typeof options.now !== "function") {
    throw new TypeError("now must be a function");
  }
}

function assertSweepOptions(options: SweepOptions): void {
  assertDataDir(options.dataDir);
  assertRetentionDays(options.retentionDays);
  capInBytes(options.maxTotalMb);
  if (!Number.isSafeInteger(options.now) || options.now < 0) {
    throw new TypeError("now must be a non-negative integer");
  }
}

function assertDataDir(dataDir: string): void {
  if (typeof dataDir !== "string" || dataDir.length === 0 || dataDir.includes("\0")) {
    throw new TypeError("dataDir must be a non-empty string");
  }
}

function assertRetentionDays(retentionDays: number): void {
  if (!Number.isSafeInteger(retentionDays) || retentionDays < 1) {
    throw new TypeError("retentionDays must be a positive integer");
  }
}

function capInBytes(maxTotalMb: number | null): number | null {
  if (maxTotalMb === null) return null;
  if (!Number.isSafeInteger(maxTotalMb) || maxTotalMb < 1) {
    throw new TypeError("maxTotalMb must be a positive integer or null");
  }
  const bytes = maxTotalMb * BYTES_PER_MB;
  if (!Number.isSafeInteger(bytes)) {
    throw new RangeError("maxTotalMb is outside the safe byte range");
  }
  return bytes;
}

function deleteExpired(options: SweepOptions): void {
  for (const row of listOldest(options.db)) {
    if (!isFresh(row.stored_at, options.now, options.retentionDays)) {
      removeMediaFile(options.db, options.dataDir, row.message_id, row.attach_index);
    }
  }
}

function deleteUntilUnderCap(options: SweepOptions): void {
  const cap = capInBytes(options.maxTotalMb);
  if (cap === null) return;
  const rows = listOldest(options.db);
  let sum = 0;
  for (const row of rows) sum += row.byte_size;
  for (const row of rows) {
    if (sum <= cap) return;
    removeMediaFile(options.db, options.dataDir, row.message_id, row.attach_index);
    sum -= row.byte_size;
  }
}

function listOldest(db: Sqlite): StoredRow[] {
  return db.prepare<[], StoredRow>(SELECT_OLDEST).all();
}

function keptRelPaths(db: Sqlite): Set<string> {
  const rows = db
    .prepare<[], { message_id: number; attach_index: number }>(
      "SELECT message_id, attach_index FROM media_files",
    )
    .all();
  const kept = new Set<string>();
  for (const row of rows) {
    kept.add(`${MEDIA_DIR}/${row.message_id}/${row.attach_index}`);
  }
  return kept;
}

/**
 * Unlink files and symlinks under `dataDir/media` that are not a remaining
 * `media/{messageId}/{attachIndex}` row. Symlinks are removed, not followed.
 * A `media` directory that is itself a symlink is left alone.
 */
function deleteOrphanFiles(dataDir: string, kept: ReadonlySet<string>): void {
  const root = resolve(dataDir);
  const mediaPath = join(root, MEDIA_DIR);
  const info = statIfExists(mediaPath);
  if (!info || info.isSymbolicLink() || !info.isDirectory()) return;

  let realRoot: string;
  let realMedia: string;
  try {
    realRoot = realpathSync(root);
    realMedia = realpathSync(mediaPath);
  } catch (error) {
    if (isEnoent(error)) return;
    throw error;
  }
  if (realMedia !== join(realRoot, MEDIA_DIR)) return;
  walkMedia(mediaPath, MEDIA_DIR, realMedia, kept);
}

function walkMedia(
  dir: string,
  relPosix: string,
  realMedia: string,
  kept: ReadonlySet<string>,
): void {
  const names = readdirSync(dir);
  for (const name of names) {
    if (name === "" || name === "." || name === "..") continue;
    const absolute = join(dir, name);
    const rel = `${relPosix}/${name}`;
    const info = statIfExists(absolute);
    if (!info) continue;
    if (info.isSymbolicLink()) {
      if (!kept.has(rel)) unlinkSync(absolute);
      continue;
    }
    if (info.isDirectory()) {
      const realDir = realpathIfExists(absolute);
      if (realDir === null || !staysInside(realMedia, realDir)) continue;
      walkMedia(absolute, rel, realMedia, kept);
      removeEmptyDirectory(absolute, realMedia);
      continue;
    }
    if (!info.isFile() || kept.has(rel) || !isSafeMediaRel(rel)) continue;
    const realFile = realpathIfExists(absolute);
    if (realFile === null || !staysInside(realMedia, realFile)) continue;
    unlinkSync(absolute);
  }
}

function removeEmptyDirectory(dir: string, realMedia: string): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    if (isEnoent(error)) return;
    throw error;
  }
  if (names.length > 0) return;
  const info = statIfExists(dir);
  if (!info || info.isSymbolicLink() || !info.isDirectory()) return;
  const real = realpathIfExists(dir);
  if (real === null || !staysInside(realMedia, real)) return;
  rmdirSync(dir);
}

function isSafeMediaRel(rel: string): boolean {
  if (!rel.startsWith(`${MEDIA_DIR}/`)) return false;
  const parts = rel.split("/");
  return parts.every((part) => part !== "" && part !== "." && part !== "..");
}

function staysInside(root: string, candidate: string): boolean {
  const fromRoot = relative(root, candidate);
  return (
    fromRoot !== "" &&
    fromRoot !== ".." &&
    !fromRoot.startsWith(`..${sep}`) &&
    !isAbsolute(fromRoot)
  );
}

function statIfExists(path: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(path);
  } catch (error) {
    if (isEnoent(error)) return null;
    throw error;
  }
}

function realpathIfExists(path: string): string | null {
  try {
    return realpathSync(path);
  } catch (error) {
    if (isEnoent(error)) return null;
    throw error;
  }
}

function isEnoent(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
