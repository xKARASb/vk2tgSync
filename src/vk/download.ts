/**
 * Download one HTTPS file through an injected fetch.
 *
 * The request sends no Cookie and no access token. Redirects are followed
 * here, with the same bare headers, so a hop cannot carry a cookie this
 * module never set. Content-Length or Content-Range is read before the body;
 * a size above the caller's limit aborts the response. Bytes kept from the
 * body are never longer than that limit. An HTML login page is refused.
 *
 * The bytes are returned to the caller. Nothing is written to DATA_DIR.
 */

const MAX_REDIRECTS = 5;

const HTML_DOCUMENT = /^(?:\uFEFF)?[ \t\r\n]*<(?:!doctype\s+html\b|html\b)/iu;
const LOGIN_MARKER =
  /login\.vk\.(?:ru|com)|id\.vk\.ru|oauth\.vk\.(?:ru|com)|act=login|\bvkid\b|авторизац|войти|\blogin\b|\blog\s*in\b|\bsign\s*in\b/iu;

export type DownloadBytesReason = "url" | "limit" | "too-large" | "html" | "status" | "redirect";

export class DownloadBytesError extends Error {
  readonly reason: DownloadBytesReason;
  readonly status: number | null;

  constructor(reason: DownloadBytesReason, message: string, status: number | null = null) {
    super(message);
    this.name = "DownloadBytesError";
    this.reason = reason;
    this.status = status;
  }
}

export type DownloadBytesOptions = {
  /** Caller-supplied fetch. Tests pass a substitute; this module does not call the network itself. */
  fetch: typeof fetch;
  /** Maximum accepted size in bytes. A larger declared size or body is aborted. */
  limit: number;
};

export interface DownloadBytesResult {
  /** File bytes. `byteLength` is never greater than `limit`. */
  bytes: Uint8Array;
  /** Media type without parameters, for example `audio/ogg`. */
  contentType: string;
}

interface ContentRange {
  start: number | null;
  end: number | null;
  total: number | null;
}

export async function downloadBytes(url: string, options: DownloadBytesOptions): Promise<DownloadBytesResult> {
  const fetchImpl = requireFetch(options.fetch);
  const limit = requireLimit(options.limit);
  let current = requireHttpsUrl(url);

  for (let redirects = 0; ; redirects += 1) {
    const pending = await request(fetchImpl, current);
    if (!isRedirect(pending.response.status)) {
      return finish(pending, limit);
    }
    const location = pending.response.headers.get("location");
    const html = isHtmlType(pending.response.headers.get("content-type"));
    await pending.discard();
    if (redirects >= MAX_REDIRECTS) {
      throw new DownloadBytesError("redirect", "VK download redirect limit reached", pending.response.status);
    }
    if (!location || !location.trim()) {
      if (html) {
        throw new DownloadBytesError("html", "VK download is an HTML login page", pending.response.status);
      }
      throw new DownloadBytesError("redirect", "VK download redirect is invalid", pending.response.status);
    }
    current = redirectTarget(current, location);
  }
}

function requireFetch(fetchImpl: typeof fetch): typeof fetch {
  if (typeof fetchImpl !== "function") {
    throw new DownloadBytesError("url", "VK download fetch is missing");
  }
  return fetchImpl;
}

function requireLimit(limit: number): number {
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new DownloadBytesError("limit", "VK download limit is invalid");
  }
  return limit;
}

function requireHttpsUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new DownloadBytesError("url", "VK download URL is invalid");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.searchParams.has("access_token")) {
    throw new DownloadBytesError("url", "VK download URL is invalid");
  }
  return url.href;
}

function redirectTarget(current: string, location: string): string {
  let next: URL;
  try {
    next = new URL(location.trim(), current);
  } catch {
    throw new DownloadBytesError("redirect", "VK download redirect is invalid");
  }
  try {
    return requireHttpsUrl(next.href);
  } catch (error) {
    if (error instanceof DownloadBytesError && error.reason === "url") {
      throw new DownloadBytesError("redirect", "VK download redirect is invalid");
    }
    throw error;
  }
}

interface PendingResponse {
  response: Response;
  /** Abort the request signal and drop the body. */
  discard: () => Promise<void>;
}

async function request(fetchImpl: typeof fetch, url: string): Promise<PendingResponse> {
  const controller = new AbortController();
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      redirect: "manual",
      credentials: "omit",
      headers: { accept: "*/*" },
      signal: controller.signal,
    });
    return {
      response,
      discard: () => discard(controller, response),
    };
  } catch (error) {
    controller.abort();
    const message = error instanceof Error ? error.message : "VK download failed";
    throw new DownloadBytesError("status", scrub(message, url), null);
  }
}

async function finish(pending: PendingResponse, limit: number): Promise<DownloadBytesResult> {
  const response = pending.response;
  const status = response.status;
  if (status !== 200 && status !== 206) {
    const html = isHtmlType(response.headers.get("content-type"));
    await pending.discard();
    if (html) {
      throw new DownloadBytesError("html", "VK download is an HTML login page", status);
    }
    throw new DownloadBytesError("status", `VK download HTTP ${status}`, status);
  }

  if (isHtmlType(response.headers.get("content-type"))) {
    await pending.discard();
    throw new DownloadBytesError("html", "VK download is an HTML login page", status);
  }

  const length = parseByteCount(response.headers.get("content-length"));
  const range = parseContentRange(response.headers.get("content-range"));
  const total = range?.total ?? null;
  if (overLimit(length, limit) || overLimit(total, limit)) {
    await pending.discard();
    throw new DownloadBytesError("too-large", "VK download is larger than the limit", status);
  }
  if (status === 206 && !isWholeFile(range)) {
    await pending.discard();
    throw new DownloadBytesError("status", "VK download response is incomplete", status);
  }

  const bytes = await readLimited(response, limit, status, pending.discard);
  if (isHtmlLogin(bytes)) {
    throw new DownloadBytesError("html", "VK download is an HTML login page", status);
  }
  if (length !== null && bytes.byteLength !== length) {
    throw new DownloadBytesError("status", "VK download length does not match", status);
  }
  if (total !== null && total !== Number.POSITIVE_INFINITY && bytes.byteLength !== total) {
    throw new DownloadBytesError("status", "VK download length does not match", status);
  }
  return {
    bytes,
    contentType: mediaType(response.headers.get("content-type")),
  };
}

async function readLimited(
  response: Response,
  limit: number,
  status: number,
  discardBody: () => Promise<void>,
): Promise<Uint8Array> {
  const body = response.body;
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let error: unknown;
  try {
    while (true) {
      const step = await reader.read();
      if (step.done) break;
      const value = step.value;
      if (value.byteLength === 0) continue;
      if (total + value.byteLength > limit) {
        throw new DownloadBytesError("too-large", "VK download is larger than the limit", status);
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } catch (caught) {
    error = caught;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  if (error) {
    await discardBody();
    if (error instanceof DownloadBytesError) throw error;
    throw new DownloadBytesError("status", "VK download failed", status);
  }
  return concat(chunks, total);
}

async function discard(controller: AbortController, response: Response): Promise<void> {
  controller.abort();
  try {
    await response.body?.cancel();
  } catch {
    // The body may already be closed or cancelled.
  }
}

function concat(chunks: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function isRedirect(status: number): boolean {
  return status >= 300 && status < 400;
}

function overLimit(size: number | null, limit: number): boolean {
  return size !== null && size > limit;
}

function isWholeFile(range: ContentRange | null): boolean {
  if (!range || range.start === null || range.end === null || range.total === null) return false;
  if (!Number.isSafeInteger(range.total) || !Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end)) {
    return false;
  }
  return range.start === 0 && range.end === range.total - 1;
}

function isHtmlType(header: string | null): boolean {
  const type = header?.split(";")[0]?.trim().toLowerCase();
  return type === "text/html" || type === "application/xhtml+xml";
}

function isHtmlLogin(bytes: Uint8Array): boolean {
  const size = Math.min(bytes.byteLength, 20_000);
  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, size));
  return HTML_DOCUMENT.test(text) && LOGIN_MARKER.test(text);
}

function mediaType(header: string | null): string {
  const type = header?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!type || !/^[\w!#$&^_.+-]+\/[\w!#$&^_.+-]+$/.test(type)) {
    return "application/octet-stream";
  }
  return type;
}

function parseByteCount(value: string | null): number | null {
  if (value === null) return null;
  const text = value.trim();
  if (!/^\d+$/.test(text)) return null;
  const parsed = Number(text);
  if (!Number.isSafeInteger(parsed)) return Number.POSITIVE_INFINITY;
  return parsed;
}

function parseContentRange(value: string | null): ContentRange | null {
  if (value === null) return null;
  const text = value.trim();
  const ranged = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(text);
  if (ranged) {
    const start = parseByteCount(ranged[1] ?? null);
    const end = parseByteCount(ranged[2] ?? null);
    const total = ranged[3] === "*" ? null : parseByteCount(ranged[3] ?? null);
    if (start === null || end === null || end < start) return null;
    if (total !== null && Number.isSafeInteger(total) && end >= total) return null;
    return { start, end, total };
  }
  const totalOnly = /^bytes\s+\*\/(\d+)$/i.exec(text);
  if (!totalOnly) return null;
  const total = parseByteCount(totalOnly[1] ?? null);
  if (total === null) return null;
  return { start: null, end: null, total };
}

function scrub(message: string, url: string): string {
  if (!url || !message.includes(url)) return message || "VK download failed";
  return message.split(url).join("[url]");
}
