import { describe, expect, it } from "vitest";

import { DownloadBytesError, downloadBytes } from "./download.js";

const OGG_URL = "https://psv4.vkuserphoto.ru/voice.ogg";
const JPEG_URL = "https://sun9-1.userapi.com/photo.jpg?as=1&quality=96";
const DOC_URL = "https://vk.ru/doc123_456?dl=1&hash=abc";
const PDF_URL = "https://psv4.vkuserphoto.ru/c/doc.pdf";

const OGG = Uint8Array.from([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
const JPEG = Uint8Array.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9,
]);
const PDF = new TextEncoder().encode("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n");

describe("downloadBytes", () => {
  it("downloads an ogg voice using Content-Length", async () => {
    const seen = installFetch(() =>
      fileResponse(OGG, 200, {
        "content-type": "audio/ogg",
        "content-length": String(OGG.byteLength),
      }),
    );

    const result = await downloadBytes(OGG_URL, { fetch: seen.fetchImpl, limit: OGG.byteLength });

    expect(result.contentType).toBe("audio/ogg");
    expect(result.bytes).toEqual(OGG);
    expect(result.bytes.subarray(0, 4)).toEqual(Uint8Array.from([0x4f, 0x67, 0x67, 0x53]));
    expect(seen.calls).toHaveLength(1);
    assertBareRequest(seen.calls[0], OGG_URL);
  });

  it("downloads a jpeg photo using Content-Range", async () => {
    const last = JPEG.byteLength - 1;
    const seen = installFetch(() =>
      fileResponse(JPEG, 206, {
        "content-type": "image/jpeg",
        "content-range": `bytes 0-${last}/${JPEG.byteLength}`,
      }),
    );

    const result = await downloadBytes(JPEG_URL, { fetch: seen.fetchImpl, limit: 10 * 1024 * 1024 });

    expect(result.contentType).toBe("image/jpeg");
    expect(result.bytes).toEqual(JPEG);
    expect(result.bytes[0]).toBe(0xff);
    expect(result.bytes[1]).toBe(0xd8);
    expect(seen.calls).toHaveLength(1);
    assertBareRequest(seen.calls[0], JPEG_URL);
  });

  it("downloads a pdf after a redirect and does not send a cookie or a token", async () => {
    const seen = installFetch(
      () =>
        new Response("<html>redirect</html>", {
          status: 302,
          headers: {
            location: PDF_URL,
            "content-type": "text/html; charset=windows-1251",
            "set-cookie": "remixsid=do-not-forward; Path=/",
          },
        }),
      () =>
        fileResponse(PDF, 200, {
          "content-type": "application/pdf",
          "content-length": String(PDF.byteLength),
        }),
    );

    const result = await downloadBytes(DOC_URL, { fetch: seen.fetchImpl, limit: 50 * 1024 * 1024 });

    expect(result.contentType).toBe("application/pdf");
    expect(result.bytes).toEqual(PDF);
    expect(new TextDecoder().decode(result.bytes.subarray(0, 5))).toBe("%PDF-");
    expect(seen.calls).toHaveLength(2);
    assertBareRequest(seen.calls[0], DOC_URL);
    assertBareRequest(seen.calls[1], PDF_URL);
    const forwarded = seen.calls.map((call) => headerText(call.headers) + call.url).join("\n");
    expect(forwarded).not.toContain("do-not-forward");
    expect(forwarded).not.toContain("remixsid");
  });

  it("aborts when Content-Length or Content-Range is above the limit", async () => {
    const lengthBody = guardedStream();
    const lengthFetch = installFetch(
      () =>
        new Response(lengthBody.stream, {
          status: 200,
          headers: {
            "content-type": "video/mp4",
            "content-length": String(51 * 1024 * 1024),
          },
        }),
    );

    const lengthError = await rejected(
      downloadBytes(OGG_URL, { fetch: lengthFetch.fetchImpl, limit: 50 * 1024 * 1024 }),
    );
    expect(lengthError).toBeInstanceOf(DownloadBytesError);
    if (!(lengthError instanceof DownloadBytesError)) throw new Error("expected DownloadBytesError");
    expect(lengthError.reason).toBe("too-large");
    expect(lengthError.status).toBe(200);
    // Node pulls a Response body once when the fetch promise settles. The size check must not read on.
    expect(lengthBody.pulls()).toBe(1);
    assertBareRequest(lengthFetch.calls[0], OGG_URL);

    const rangeBody = guardedStream();
    const rangeFetch = installFetch(
      () =>
        new Response(rangeBody.stream, {
          status: 206,
          headers: {
            "content-type": "video/mp4",
            "content-length": "16",
            "content-range": "bytes 0-15/99999999",
          },
        }),
    );

    const rangeError = await rejected(downloadBytes(JPEG_URL, { fetch: rangeFetch.fetchImpl, limit: 1024 }));
    expect(rangeError).toBeInstanceOf(DownloadBytesError);
    if (!(rangeError instanceof DownloadBytesError)) throw new Error("expected DownloadBytesError");
    expect(rangeError.reason).toBe("too-large");
    expect(rangeBody.pulls()).toBe(1);
  });

  it("does not keep a body larger than the limit", async () => {
    let pulls = 0;
    const chunk = new Uint8Array(8);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls > 3) {
          controller.error(new Error("read past the limit"));
          return;
        }
        controller.enqueue(chunk);
      },
    });
    const seen = installFetch(
      () =>
        new Response(stream, {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        }),
    );

    const error = await rejected(downloadBytes(PDF_URL, { fetch: seen.fetchImpl, limit: 10 }));
    expect(error).toBeInstanceOf(DownloadBytesError);
    if (!(error instanceof DownloadBytesError)) throw new Error("expected DownloadBytesError");
    expect(error.reason).toBe("too-large");
    expect(pulls).toBeGreaterThanOrEqual(2);
    expect(pulls).toBeLessThanOrEqual(3);
    assertBareRequest(seen.calls[0], PDF_URL);
  });

  it("rejects HTML instead of a file", async () => {
    const secret = "remixsid-super-secret";
    const html =
      `<!DOCTYPE html><html><body>` +
      `<a href="https://login.vk.ru/">Войти</a> ${secret}` +
      `</body></html>`;
    const encoded = new TextEncoder().encode(html);
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls > 1) {
          controller.error(new Error("html body was read"));
          return;
        }
        controller.enqueue(encoded.subarray(0, 1));
      },
    });
    const seen = installFetch(
      () =>
        new Response(stream, {
          status: 200,
          headers: { "content-type": "text/html; charset=windows-1251" },
        }),
    );

    const error = await rejected(downloadBytes(DOC_URL, { fetch: seen.fetchImpl, limit: 50 * 1024 * 1024 }));
    expect(error).toBeInstanceOf(DownloadBytesError);
    if (!(error instanceof DownloadBytesError)) throw new Error("expected DownloadBytesError");
    expect(error.reason).toBe("html");
    expect(error.status).toBe(200);
    expect(error.message).toBe("VK download is an HTML login page");
    expect(JSON.stringify(error)).not.toContain(secret);
    expect(pulls).toBe(1);
    assertBareRequest(seen.calls[0], DOC_URL);
  });

  it("rejects an HTML login page whose content type pretends to be a file", async () => {
    const html = "<!DOCTYPE html><html><body>https://login.vk.ru/ sign in</body></html>";
    const seen = installFetch(() =>
      fileResponse(new TextEncoder().encode(html), 200, {
        "content-type": "application/octet-stream",
        "content-length": String(new TextEncoder().encode(html).byteLength),
      }),
    );

    const error = await rejected(downloadBytes(DOC_URL, { fetch: seen.fetchImpl, limit: 1024 }));
    expect(error).toBeInstanceOf(DownloadBytesError);
    if (!(error instanceof DownloadBytesError)) throw new Error("expected DownloadBytesError");
    expect(error.reason).toBe("html");
  });

  it("does not request a non-https URL or a URL that carries an access token", async () => {
    let called = false;
    const fetchImpl: typeof fetch = async () => {
      called = true;
      throw new Error("network");
    };

    const httpError = await rejected(downloadBytes("http://vk.ru/doc1_2", { fetch: fetchImpl, limit: 10 }));
    expect(httpError).toBeInstanceOf(DownloadBytesError);
    if (!(httpError instanceof DownloadBytesError)) throw new Error("expected DownloadBytesError");
    expect(httpError.reason).toBe("url");

    const tokenUrl = "https://vk.ru/doc1_2?access_token=vk1.a.super-secret";
    const tokenError = await rejected(downloadBytes(tokenUrl, { fetch: fetchImpl, limit: 10 }));
    expect(tokenError).toBeInstanceOf(DownloadBytesError);
    if (!(tokenError instanceof DownloadBytesError)) throw new Error("expected DownloadBytesError");
    expect(tokenError.reason).toBe("url");
    expect(JSON.stringify(tokenError)).not.toContain("super-secret");
    expect(called).toBe(false);
  });

  it("rejects a limit that is not a byte count before calling fetch", async () => {
    let called = false;
    const fetchImpl: typeof fetch = async () => {
      called = true;
      throw new Error("network");
    };

    const nanError = await rejected(downloadBytes(OGG_URL, { fetch: fetchImpl, limit: Number.NaN }));
    expect(nanError).toBeInstanceOf(DownloadBytesError);
    if (!(nanError instanceof DownloadBytesError)) throw new Error("expected DownloadBytesError");
    expect(nanError.reason).toBe("limit");

    const negative = await rejected(downloadBytes(OGG_URL, { fetch: fetchImpl, limit: -1 }));
    expect(negative).toBeInstanceOf(DownloadBytesError);
    if (!(negative instanceof DownloadBytesError)) throw new Error("expected DownloadBytesError");
    expect(negative.reason).toBe("limit");
    expect(called).toBe(false);
  });

  it("does not keep the URL in a transport failure", async () => {
    const secret = "sig=super-secret";
    const url = `https://sun9-1.userapi.com/photo.jpg?${secret}`;
    const fetchImpl: typeof fetch = async () => {
      throw new Error(`connect failed ${url}`);
    };

    const error = await rejected(downloadBytes(url, { fetch: fetchImpl, limit: 100 }));
    expect(error).toBeInstanceOf(DownloadBytesError);
    if (!(error instanceof DownloadBytesError)) throw new Error("expected DownloadBytesError");
    expect(error.reason).toBe("status");
    expect(JSON.stringify(error)).not.toContain(secret);
    expect(JSON.stringify(error)).not.toContain("userapi.com");
  });
});

type Captured = {
  url: string;
  method: string;
  headers: Headers;
  redirect: RequestInit["redirect"];
  credentials: RequestInit["credentials"];
};

function installFetch(...handlers: Array<(call: Captured) => Response>): {
  fetchImpl: typeof fetch;
  calls: Captured[];
} {
  const calls: Captured[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const call: Captured = {
      url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      redirect: init?.redirect,
      credentials: init?.credentials,
    };
    calls.push(call);
    const handler = handlers[calls.length - 1] ?? handlers[handlers.length - 1];
    if (!handler) throw new Error("missing fetch handler");
    return handler(call);
  };
  return { fetchImpl, calls };
}

function fileResponse(bytes: Uint8Array, status: number, headers: Record<string, string>): Response {
  let sent = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent) {
        controller.close();
        return;
      }
      sent = true;
      controller.enqueue(bytes);
    },
  });
  return new Response(stream, { status, headers });
}

function guardedStream(): { stream: ReadableStream<Uint8Array>; pulls: () => number } {
  let count = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      count += 1;
      if (count > 1) {
        controller.error(new Error("body was read after the size header"));
        return;
      }
      controller.enqueue(new Uint8Array([1, 2, 3, 4]));
    },
  });
  return { stream, pulls: () => count };
}

function assertBareRequest(call: Captured | undefined, url: string): void {
  if (!call) throw new Error("expected a request");
  expect(call.url).toBe(url);
  expect(call.method).toBe("GET");
  expect(call.redirect).toBe("manual");
  expect(call.credentials).toBe("omit");
  expect(call.headers.get("cookie")).toBeNull();
  expect(call.headers.get("authorization")).toBeNull();
  expect(call.headers.get("range")).toBeNull();
  const parsed = new URL(call.url);
  expect(parsed.protocol).toBe("https:");
  expect(parsed.username).toBe("");
  expect(parsed.password).toBe("");
  expect(parsed.searchParams.has("access_token")).toBe(false);
  for (const name of call.headers.keys()) {
    expect(name.toLowerCase()).not.toBe("cookie");
    expect(name.toLowerCase()).not.toBe("authorization");
  }
}

function headerText(headers: Headers): string {
  return [...headers.entries()].map(([name, value]) => `${name}: ${value}`).join("\n");
}

async function rejected(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to fail");
}
