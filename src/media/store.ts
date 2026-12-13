import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type Database from "better-sqlite3";

/**
 * One file per attachment under `{dataDir}/media/{messageId}/{attachIndex}`.
 *
 * The name is the attachment index. It is not taken from a title and it is
 * never a caller-supplied path. `media_files` stores the metadata; the bytes
 * stay on disk. `rel_path` is relative to `dataDir` and cannot leave `media/`.
 * A poll is not a file. Saving the same message and index again replaces the
 * bytes and `stored_at`. The caller passes `dataDir`.
 */

type Sqlite = Database.Database;

const MEDIA_DIR = "media";
const SECONDS_PER_DAY = 86400;

export interface SaveMediaFileInput {
  /** `messages.id`. Digits only; it is not a path. */
  messageId: number;
  /** Index in `messages.media`. Digits only; it is not a path. */
  attachIndex: number;
  bytes: Uint8Array;
  contentType: string;
  /** Unix seconds when these bytes were stored. */
  storedAt: number;
  /**
   * Attachment kind. `"poll"` is refused before any write: a poll is not a file.
   * Omit it for a file attachment.
   */
  kind?: string;
}

export interface MediaFileRecord {
  messageId: number;
  attachIndex: number;
  /** Relative to `dataDir`, always `media/{messageId}/{attachIndex}`. */
  relPath: string;
  byteSize: number;
  contentType: string;
  storedAt: number;
}

export interface StoredMediaBytes {
  bytes: Buffer;
  contentType: string;
  storedAt: number;
}

interface MediaFileRow {
  message_id: number;
  attach_index: number;
  rel_path: string;
  byte_size: number;
  content_type: string;
  stored_at: number;
}

const SELECT_MEDIA_FILE =
  "SELECT message_id, attach_index, rel_path, byte_size, content_type, stored_at FROM media_files WHERE message_id = ? AND attach_index = ?";

const UPSERT_MEDIA_FILE = `INSERT INTO media_files (
  message_id, attach_index, rel_path, byte_size, content_type, stored_at
) VALUES (?, ?, ?, ?, ?, ?)
ON CONFLICT (message_id, attach_index) DO UPDATE SET
  rel_path = excluded.rel_path,
  byte_size = excluded.byte_size,
  content_type = excluded.content_type,
  stored_at = excluded.stored_at`;

/**
 * True while `storedAt + retentionDays * 86400 > now`.
 * The window is exact seconds, not a local midnight.
 */
export function isFresh(storedAt: number, now: number, retentionDays: number): boolean {
  assertUnixSeconds(storedAt, "storedAt");
  assertUnixSeconds(now, "now");
  if (!Number.isSafeInteger(retentionDays) || retentionDays < 0) {
    throw new TypeError("retentionDays must be a non-negative integer");
  }
  const span = retentionDays * SECONDS_PER_DAY;
  const expiresAt = storedAt + span;
  if (!Number.isSafeInteger(span) || !Number.isSafeInteger(expiresAt)) {
    throw new RangeError("retention window is outside the safe integer range");
  }
  return expiresAt > now;
}

/**
 * Write the attachment and its `media_files` row.
 * The same message id and index replace the bytes, the size, the content type,
 * and `stored_at`. A poll throws and leaves any previous file untouched.
 */
export function saveMediaFile(
  db: Sqlite,
  dataDir: string,
  input: SaveMediaFileInput,
): MediaFileRecord {
  const record = validateSave(dataDir, input);
  const previous = selectRow(db, record.messageId, record.attachIndex);
  upsertRow(db, record);
  try {
    writeAttachment(dataDir, record.messageId, record.attachIndex, record.bytes);
  } catch (error) {
    if (previous) upsertRow(db, rowToRecord(previous));
    else deleteRow(db, record.messageId, record.attachIndex);
    throw error;
  }
  return {
    messageId: record.messageId,
    attachIndex: record.attachIndex,
    relPath: record.relPath,
    byteSize: record.bytes.length,
    contentType: record.contentType,
    storedAt: record.storedAt,
  };
}

/**
 * Bytes, content type, and `stored_at` for one attachment.
 * Null when the row is missing, the path would leave `media/`, or the file
 * is missing. A symlink is not followed.
 */
export function readMediaFile(
  db: Sqlite,
  dataDir: string,
  messageId: number,
  attachIndex: number,
): StoredMediaBytes | null {
  assertDataDir(dataDir);
  const key = attachmentKey(messageId, attachIndex);
  const row = selectRow(db, key.messageId, key.attachIndex);
  if (!row) return null;
  if (row.rel_path !== key.relPath) return null;
  const absolute = resolveStoredFile(dataDir, row.rel_path);
  if (!absolute) return null;
  let info;
  try {
    info = lstatSync(absolute);
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
  if (info.isSymbolicLink() || !info.isFile()) return null;
  if (!realpathStaysInMedia(dataDir, absolute)) return null;
  return {
    bytes: readFileSync(absolute),
    contentType: row.content_type,
    storedAt: row.stored_at,
  };
}

/** Delete the attachment file and its `media_files` row. Missing either is fine. */
export function removeMediaFile(
  db: Sqlite,
  dataDir: string,
  messageId: number,
  attachIndex: number,
): void {
  assertDataDir(dataDir);
  const key = attachmentKey(messageId, attachIndex);
  deleteRow(db, key.messageId, key.attachIndex);
  unlinkStored(dataDir, key.relPath);
}

interface ValidatedSave extends MediaFileRecord {
  bytes: Buffer;
}

function validateSave(dataDir: string, input: SaveMediaFileInput): ValidatedSave {
  if (typeof input !== "object" || input === null) {
    throw new TypeError("media file input must be an object");
  }
  if (input.kind !== undefined && typeof input.kind !== "string") {
    throw new TypeError("kind must be a string");
  }
  if (input.kind === "poll") throw new TypeError("polls are not stored");
  assertDataDir(dataDir);
  const messageId = assertMessageId(input.messageId);
  const attachIndex = assertAttachIndex(input.attachIndex);
  const contentType = assertContentType(input.contentType);
  const storedAt = assertUnixSeconds(input.storedAt, "storedAt");
  const bytes = copyBytes(input.bytes);
  return {
    messageId,
    attachIndex,
    relPath: mediaRelPath(messageId, attachIndex),
    byteSize: bytes.length,
    contentType,
    storedAt,
    bytes,
  };
}

function attachmentKey(
  messageId: number,
  attachIndex: number,
): { messageId: number; attachIndex: number; relPath: string } {
  const id = assertMessageId(messageId);
  const index = assertAttachIndex(attachIndex);
  return { messageId: id, attachIndex: index, relPath: mediaRelPath(id, index) };
}

function mediaRelPath(messageId: number, attachIndex: number): string {
  return `${MEDIA_DIR}/${messageId}/${attachIndex}`;
}

function selectRow(db: Sqlite, messageId: number, attachIndex: number): MediaFileRow | null {
  const row = db
    .prepare<[number, number], MediaFileRow>(SELECT_MEDIA_FILE)
    .get(messageId, attachIndex);
  return row ?? null;
}

function upsertRow(db: Sqlite, record: MediaFileRecord): void {
  db.prepare(UPSERT_MEDIA_FILE).run(
    record.messageId,
    record.attachIndex,
    record.relPath,
    record.byteSize,
    record.contentType,
    record.storedAt,
  );
}

function deleteRow(db: Sqlite, messageId: number, attachIndex: number): void {
  db.prepare("DELETE FROM media_files WHERE message_id = ? AND attach_index = ?").run(
    messageId,
    attachIndex,
  );
}

function rowToRecord(row: MediaFileRow): MediaFileRecord {
  return {
    messageId: row.message_id,
    attachIndex: row.attach_index,
    relPath: row.rel_path,
    byteSize: row.byte_size,
    contentType: row.content_type,
    storedAt: row.stored_at,
  };
}

/**
 * Create `media/{messageId}/` only when every component is a real directory
 * inside `dataDir/media`, then replace the attachment file.
 */
function writeAttachment(
  dataDir: string,
  messageId: number,
  attachIndex: number,
  bytes: Buffer,
): void {
  const mediaRoot = ensureMediaRoot(dataDir);
  const messageDir = join(mediaRoot, String(messageId));
  if (isSymlink(messageDir)) throw new Error("media path must stay inside media/");
  mkdirSync(messageDir, { recursive: true });
  const dirInfo = lstatSync(messageDir);
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
    throw new Error("media path must stay inside media/");
  }
  if (realpathSync(messageDir) !== join(mediaRoot, String(messageId))) {
    throw new Error("media path must stay inside media/");
  }

  const destination = join(messageDir, String(attachIndex));
  const temporary = join(messageDir, `.${attachIndex}.partial`);
  let replaced = false;
  try {
    writeExclusive(temporary, bytes);
    if (realpathSync(temporary) !== join(messageDir, `.${attachIndex}.partial`)) {
      throw new Error("media path must stay inside media/");
    }
    if (isSymlink(destination)) unlinkSync(destination);
    const existing = statIfExists(destination);
    if (existing && !existing.isFile()) {
      throw new Error("media path must stay inside media/");
    }
    renameSync(temporary, destination);
    replaced = true;
    const written = lstatSync(destination);
    if (written.isSymbolicLink() || !written.isFile()) {
      throw new Error("media path must stay inside media/");
    }
  } catch (error) {
    if (!replaced) unlinkQuiet(temporary);
    throw error;
  }
}

function ensureMediaRoot(dataDir: string): string {
  const root = resolve(dataDir);
  const mediaRoot = join(root, MEDIA_DIR);
  if (isSymlink(mediaRoot)) throw new Error("media path must stay inside media/");
  mkdirSync(mediaRoot, { recursive: true });
  const info = lstatSync(mediaRoot);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error("media path must stay inside media/");
  }
  const realRoot = realpathSync(root);
  const realMedia = realpathSync(mediaRoot);
  if (realMedia !== join(realRoot, MEDIA_DIR)) {
    throw new Error("media path must stay inside media/");
  }
  return realMedia;
}

function writeExclusive(path: string, bytes: Buffer): void {
  const existing = statIfExists(path);
  if (existing?.isSymbolicLink() || existing?.isFile()) unlinkSync(path);
  else if (existing) throw new Error("media path must stay inside media/");
  const fd = openSync(path, "wx", 0o644);
  try {
    let offset = 0;
    while (offset < bytes.length) {
      offset += writeSync(fd, bytes, offset);
    }
  } finally {
    closeSync(fd);
  }
}

/**
 * Absolute path of a stored `rel_path` only when it is exactly
 * `media/{messageId}/{attachIndex}` and that path stays under `dataDir/media`.
 */
function resolveStoredFile(dataDir: string, relPath: string): string | null {
  if (!isCanonicalRelPath(relPath)) return null;
  const root = resolve(dataDir);
  const parts = relPath.split("/");
  const absolute = join(root, parts[0] ?? "", parts[1] ?? "", parts[2] ?? "");
  const mediaRoot = join(root, MEDIA_DIR);
  const fromMedia = relative(mediaRoot, absolute);
  if (!isInside(fromMedia)) return null;
  return absolute;
}

function unlinkStored(dataDir: string, relPath: string): void {
  const absolute = resolveStoredFile(dataDir, relPath);
  if (!absolute) return;
  let info;
  try {
    info = lstatSync(absolute);
  } catch (error) {
    if (isNotFound(error)) return;
    throw error;
  }
  if (info.isSymbolicLink()) {
    unlinkSync(absolute);
    return;
  }
  if (!info.isFile()) return;
  if (!realpathStaysInMedia(dataDir, absolute)) return;
  unlinkSync(absolute);
}

function realpathStaysInMedia(dataDir: string, absolute: string): boolean {
  const mediaRoot = join(resolve(dataDir), MEDIA_DIR);
  let realMedia: string;
  try {
    const info = lstatSync(mediaRoot);
    if (info.isSymbolicLink() || !info.isDirectory()) return false;
    realMedia = realpathSync(mediaRoot);
    const realFile = realpathSync(absolute);
    return isInside(relative(realMedia, realFile));
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

function isCanonicalRelPath(relPath: string): boolean {
  if (typeof relPath !== "string" || relPath.includes("\0") || relPath.includes("\\")) {
    return false;
  }
  if (isAbsolute(relPath)) return false;
  const parts = relPath.split("/");
  if (parts.length !== 3 || parts[0] !== MEDIA_DIR) return false;
  return isDecimalId(parts[1] ?? "") && isDecimalIndex(parts[2] ?? "");
}

function isInside(fromMedia: string): boolean {
  return (
    fromMedia !== "" &&
    fromMedia !== ".." &&
    !fromMedia.startsWith(`..${sep}`) &&
    !isAbsolute(fromMedia)
  );
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

function statIfExists(path: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(path);
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

function unlinkQuiet(path: string): void {
  try {
    const info = lstatSync(path);
    if (info.isSymbolicLink() || info.isFile()) unlinkSync(path);
  } catch (error) {
    if (isNotFound(error)) return;
    throw error;
  }
}

function assertDataDir(dataDir: string): void {
  if (typeof dataDir !== "string" || dataDir.length === 0 || dataDir.includes("\0")) {
    throw new TypeError("dataDir must be a non-empty string");
  }
}

function assertMessageId(value: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new TypeError("messageId must be a positive integer");
  }
  return value;
}

function assertAttachIndex(value: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError("attachIndex must be a non-negative integer");
  }
  return value;
}

function isDecimalId(value: string): boolean {
  return /^[1-9][0-9]*$/.test(value);
}

function isDecimalIndex(value: string): boolean {
  return /^(0|[1-9][0-9]*)$/.test(value);
}

function assertContentType(value: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 255) {
    throw new TypeError("contentType must be a non-empty string");
  }
  if (value.includes("\0") || /[\r\n]/.test(value)) {
    throw new TypeError("contentType must be a non-empty string");
  }
  return value;
}

function assertUnixSeconds(value: number, name: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative integer`);
  }
  return value;
}

function copyBytes(value: Uint8Array): Buffer {
  if (!(value instanceof Uint8Array)) throw new TypeError("bytes must be a Uint8Array");
  return Buffer.from(value);
}

function isNotFound(error: unknown): boolean {
  return isCode(error, "ENOENT");
}

function isCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}
