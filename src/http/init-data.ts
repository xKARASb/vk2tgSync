import { createHmac, timingSafeEqual } from "node:crypto";

/** Seconds. initData stays valid while the Mini App is open, so the default is a day. */
export const DEFAULT_INIT_DATA_MAX_AGE_SECONDS = 86400;

const WEB_APP_DATA_KEY = "WebAppData";

export type InitDataFailureReason = "bad-signature" | "expired" | "wrong-user" | "malformed";

/** Every `ok: false` is a refusal. HTTP routes map it to 401. */
export type InitDataVerification =
  | { ok: true; userId: number; authDate: number }
  | { ok: false; reason: InitDataFailureReason };

export type VerifyInitDataOptions = {
  botToken: string;
  ownerId: number;
  /** Defaults to {@link DEFAULT_INIT_DATA_MAX_AGE_SECONDS}. */
  maxAgeSeconds?: number;
  /** Unix seconds. Defaults to the current time. Tests pass this in. */
  nowSeconds?: number;
};

/**
 * Verifies Telegram Mini App initData.
 *
 * The signature is checked before auth_date. A hash of a different length is a
 * refusal and does not throw. Token, owner id, and max age come in as arguments.
 */
export function verifyInitData(initData: string, options: VerifyInitDataOptions): InitDataVerification {
  const parsed = parseInitData(initData);
  if (parsed === null || !signatureMatches(parsed, options.botToken)) {
    return { ok: false, reason: "bad-signature" };
  }

  const authDate = parseAuthDate(parsed.fields.get("auth_date"));
  if (authDate === null) {
    return { ok: false, reason: "malformed" };
  }

  const maxAgeSeconds = options.maxAgeSeconds ?? DEFAULT_INIT_DATA_MAX_AGE_SECONDS;
  const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (nowSeconds - authDate > maxAgeSeconds) {
    return { ok: false, reason: "expired" };
  }

  const userId = parseUserId(parsed.fields.get("user"));
  if (userId === null) {
    return { ok: false, reason: "malformed" };
  }
  if (userId !== options.ownerId) {
    return { ok: false, reason: "wrong-user" };
  }

  return { ok: true, userId, authDate };
}

type ParsedInitData = {
  hash: string;
  fields: Map<string, string>;
};

function parseInitData(initData: string): ParsedInitData | null {
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(initData);
  } catch {
    return null;
  }

  const hash = params.get("hash");
  if (hash === null || hash.length === 0) return null;

  const fields = new Map<string, string>();
  for (const [key, value] of params.entries()) {
    if (key !== "hash") fields.set(key, value);
  }
  return { hash, fields };
}

function signatureMatches(parsed: ParsedInitData, botToken: string): boolean {
  const secret = createHmac("sha256", WEB_APP_DATA_KEY).update(botToken, "utf8").digest();
  const digestHex = createHmac("sha256", secret).update(dataCheckString(parsed.fields), "utf8").digest("hex");
  return hexEqual(digestHex, parsed.hash);
}

function dataCheckString(fields: ReadonlyMap<string, string>): string {
  const lines: string[] = [];
  for (const key of [...fields.keys()].sort(compareKeys)) {
    const value = fields.get(key);
    if (value === undefined) continue;
    lines.push(`${key}=${value}`);
  }
  return lines.join("\n");
}

function compareKeys(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/** `timingSafeEqual` throws when the byte lengths differ. A short or long hash is a refusal. */
function hexEqual(digestHex: string, hash: string): boolean {
  const expected = Buffer.from(digestHex, "utf8");
  const received = Buffer.from(hash, "utf8");
  if (expected.length !== received.length) return false;
  return timingSafeEqual(expected, received);
}

function parseAuthDate(value: string | undefined): number | null {
  if (value === undefined || !/^[0-9]+$/.test(value)) return null;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || String(parsed) !== value) return null;
  return parsed;
}

function parseUserId(value: string | undefined): number | null {
  if (value === undefined) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const id = parsed.id;
  if (typeof id !== "number" || !Number.isSafeInteger(id)) return null;
  return id;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
