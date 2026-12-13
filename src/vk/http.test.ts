import { describe, expect, it, vi } from "vitest";

import { VK_RATE_RETRY_MS, VkApiError, DeadCookiesError } from "./errors.js";
import { createVkHttp, VkTransportError, type VkMethodCall } from "./http.js";
import { createMethodQueue } from "./rate-limit.js";

const TOKEN = "vk1.a.super-secret-token";
const VERSION = "5.291";
const USER_AGENT = "Mozilla/5.0 Chrome/131.0.0.0";

describe("createVkHttp", () => {
  it("POSTs a form to {host}/method/{name} with v and client_id in the query", async () => {
    const seen = installFetch(() => ({ response: { server: "im.vk.ru", ts: "1", pts: "2" } }));
    const http = client(seen.fetchImpl);

    const result = await http.call({
      method: "messages.getLongPollServer",
      accessToken: `  ${TOKEN}  `,
      host: "api.vk.me",
      clientId: 8202606,
      params: {
        need_pts: 1,
        lp_version: 21,
        group_id: 0,
        message: "a&b=c <br>",
        silent: false,
        extended: true,
        peer_id: -12,
        skip: undefined,
        empty: null,
        access_token: "vk1.a.should-not-win",
        v: "5.100",
        client_id: "1",
      },
    });

    expect(result).toEqual({ server: "im.vk.ru", ts: "1", pts: "2" });
    expect(seen.calls).toHaveLength(1);
    const call = seen.calls[0];
    if (!call) throw new Error("expected a request");

    const url = new URL(call.url);
    expect(url.origin).toBe("https://api.vk.me");
    expect(url.pathname).toBe("/method/messages.getLongPollServer");
    expect([...url.searchParams.keys()]).toEqual(["v", "client_id"]);
    expect(url.searchParams.get("v")).toBe(VERSION);
    expect(url.searchParams.get("client_id")).toBe("8202606");
    expect(url.href).not.toContain(TOKEN);
    expect(url.href).not.toContain("should-not-win");

    expect(call.method).toBe("POST");
    expect(call.redirect).toBe("manual");
    expect(call.headers.get("content-type")).toBe("application/x-www-form-urlencoded");
    expect(call.headers.get("accept")).toBe("application/json");
    expect(call.headers.get("user-agent")).toBe(USER_AGENT);
    expect(call.headers.get("authorization")).toBeNull();
    expect(call.headers.get("cookie")).toBeNull();

    const form = new URLSearchParams(call.body);
    expect(form.get("need_pts")).toBe("1");
    expect(form.get("lp_version")).toBe("21");
    expect(form.get("group_id")).toBe("0");
    expect(form.get("message")).toBe("a&b=c <br>");
    expect(form.get("silent")).toBe("0");
    expect(form.get("extended")).toBe("1");
    expect(form.get("peer_id")).toBe("-12");
    expect(form.get("skip")).toBeNull();
    expect(form.get("empty")).toBeNull();
    expect(form.get("v")).toBe(VERSION);
    expect(form.getAll("v")).toEqual([VERSION]);
    expect(form.get("access_token")).toBe(TOKEN);
    expect(form.getAll("access_token")).toEqual([TOKEN]);
    expect(form.get("client_id")).toBeNull();
    expect(call.body.endsWith(`access_token=${encodeURIComponent(TOKEN)}`)).toBe(true);
  });

  it("accepts an https origin and the fallback web host", async () => {
    const seen = installFetch(() => ({ response: 4242 }));
    const http = client(seen.fetchImpl);

    await expect(
      http.call({
        method: "messages.send",
        accessToken: TOKEN,
        host: "https://web.api.vk.ru/",
        clientId: "6287487",
        params: { peer_id: 10, random_id: 7, message: "привет" },
      }),
    ).resolves.toBe(4242);

    const call = seen.calls[0];
    if (!call) throw new Error("expected a request");
    const url = new URL(call.url);
    expect(url.origin).toBe("https://web.api.vk.ru");
    expect(url.pathname).toBe("/method/messages.send");
    expect(url.searchParams.get("client_id")).toBe("6287487");
    expect(new URLSearchParams(call.body).get("message")).toBe("привет");
    expect(new URLSearchParams(call.body).get("random_id")).toBe("7");
  });

  it("returns a numeric response, including zero, and a BOM payload", async () => {
    const seen = installFetch(
      () => ({ response: 0 }),
      () => `\uFEFF${JSON.stringify({ response: null })}`,
    );
    const http = client(seen.fetchImpl);

    await expect(http.call(baseCall())).resolves.toBe(0);
    await expect(http.call(baseCall())).resolves.toBeNull();
  });

  it("throws an API error and does not refresh or retry error 5", async () => {
    const seen = installFetch(() => ({
      error: { error_code: 5, error_msg: `User authorization failed ${TOKEN}` },
    }));
    const clock = createClock();
    const log: string[] = [];
    const http = client(seen.fetchImpl, clock, log);

    const error = await http.call(baseCall()).then(
      () => {
        throw new Error("expected error 5");
      },
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(VkApiError);
    if (!(error instanceof VkApiError)) throw new Error("expected VkApiError");
    expect(error.code).toBe(5);
    expect(error.kind).toBe("auth");
    expect(error.refreshAndRetry).toBe(true);
    expect(error.retryOnce).toBe(true);
    expect(error.message).toBe("VK API 5: User authorization failed [redacted]");
    expect(error.message).not.toContain(TOKEN);
    expect(JSON.stringify(error)).not.toContain(TOKEN);
    expect(seen.calls).toHaveLength(1);
    expect(clock.delays).toEqual([]);
    expect(log).toEqual(["VK API 5: User authorization failed [redacted]"]);
  });

  it("waits one second and retries error 6 once", async () => {
    const seen = installFetch(
      () => ({ error: { error_code: 6, error_msg: "Too many requests per second" } }),
      () => ({ response: { count: 1 } }),
    );
    const clock = createClock();
    const http = client(seen.fetchImpl, clock);

    await expect(http.call(baseCall())).resolves.toEqual({ count: 1 });
    expect(seen.calls).toHaveLength(2);
    expect(seen.calls[0]?.url).toBe(seen.calls[1]?.url);
    expect(seen.calls[0]?.body).toBe(seen.calls[1]?.body);
    expect(clock.delays).toEqual([VK_RATE_RETRY_MS]);
    expect(VK_RATE_RETRY_MS).toBe(1000);
  });

  it("does not retry error 6 a second time", async () => {
    const seen = installFetch(() => ({
      error: { error_code: 6, error_msg: "Too many requests per second" },
    }));
    const clock = createClock();
    const http = client(seen.fetchImpl, clock);

    await expect(http.call(baseCall())).rejects.toMatchObject({
      name: "VkApiError",
      code: 6,
      kind: "rate",
      retryOnce: true,
    });
    expect(seen.calls).toHaveLength(2);
    expect(clock.delays).toEqual([1000]);
  });

  it("does not loop captcha, flood, limit, or an unknown code", async () => {
    const redirectUri = "https://id.vk.ru/not_robot_captcha?session=widget";
    const cases = [
      {
        body: { error: { error_code: 14, error_msg: "Captcha needed", redirect_uri: redirectUri } },
        code: 14,
        kind: "captcha",
      },
      { body: { error: { error_code: 9, error_msg: "Flood control" } }, code: 9, kind: "flood" },
      { body: { error: { error_code: 29, error_msg: "Rate limit reached" } }, code: 29, kind: "limit" },
      { body: { error: { error_code: 10, error_msg: "Internal server error" } }, code: 10, kind: "other" },
    ];

    for (const item of cases) {
      const seen = installFetch(() => item.body);
      const clock = createClock();
      const log: string[] = [];
      const http = client(seen.fetchImpl, clock, log);
      const error = await rejected(http.call(baseCall()));
      expect(error).toBeInstanceOf(VkApiError);
      if (!(error instanceof VkApiError)) throw new Error("expected VkApiError");
      expect(error.code).toBe(item.code);
      expect(error.kind).toBe(item.kind);
      expect(error.refreshAndRetry).toBe(false);
      if (item.code === 14) {
        expect(error.redirectUri).toBe(redirectUri);
        expect(error.incident).toBe("captcha");
        expect(error.message).not.toContain(redirectUri);
        expect(log).toEqual(["VK API 14: Captcha needed"]);
      }
      if (item.code === 9 || item.code === 29) {
        expect(error.pauseWithoutIncident).toBe(true);
        expect(error.incident).toBeNull();
        expect(log.join("\n")).toContain(`VK API ${item.code}`);
      }
      expect(log.join("\n")).not.toContain(TOKEN);
      expect(log.join("\n")).not.toContain(redirectUri);
      expect(seen.calls).toHaveLength(1);
      expect(clock.delays).toEqual([]);
    }
  });

  it("turns a dead session into DeadCookiesError and does not retry", async () => {
    const wrong = installFetch(() => ({ error: true, error_text: "wrong session" }));
    const html = installFetch(
      () => `<!DOCTYPE html><html><body>https://login.vk.ru/ ${TOKEN}</body></html>`,
    );
    const clock = createClock();

    await expect(client(wrong.fetchImpl, clock).call(baseCall())).rejects.toMatchObject({
      name: "DeadCookiesError",
      reason: "wrong-session",
      incident: "dead-cookies",
    });
    const htmlError = await rejected(client(html.fetchImpl, clock).call(baseCall()));
    expect(htmlError).toBeInstanceOf(DeadCookiesError);
    if (!(htmlError instanceof DeadCookiesError)) throw new Error("expected DeadCookiesError");
    expect(htmlError.reason).toBe("login-html");
    expect(htmlError.message).not.toContain(TOKEN);
    expect(wrong.calls).toHaveLength(1);
    expect(html.calls).toHaveLength(1);
    expect(clock.delays).toEqual([]);
  });

  it("reports transport failures without the token or the response body", async () => {
    const gateway = installFetch(() => ({
      status: 502,
      body: `<html>${TOKEN} bad gateway</html>`,
    }));
    const redirect = installFetch(() => ({
      status: 302,
      body: "",
      headers: { location: `https://login.vk.ru/?token=${TOKEN}` },
    }));
    const empty = installFetch(() => ({ status: 200, body: "" }));
    const network = installFetch(() => {
      throw new Error(`socket hang up ${TOKEN}`);
    });

    const gatewayError = await rejected(client(gateway.fetchImpl).call(baseCall("messages.send")));
    expect(gatewayError).toBeInstanceOf(VkTransportError);
    if (!(gatewayError instanceof VkTransportError)) throw new Error("expected transport error");
    expect(gatewayError.status).toBe(502);
    expect(gatewayError.message).toBe("VK method messages.send HTTP 502");
    expect(gatewayError.message).not.toContain(TOKEN);
    expect(gatewayError.message).not.toContain("bad gateway");

    const redirectError = await rejected(client(redirect.fetchImpl).call(baseCall()));
    expect(redirectError).toBeInstanceOf(VkTransportError);
    if (!(redirectError instanceof VkTransportError)) throw new Error("expected transport error");
    expect(redirectError.status).toBe(302);
    expect(redirectError.message).not.toContain(TOKEN);
    expect(redirectError.message).not.toContain("login.vk.ru");

    await expect(client(empty.fetchImpl).call(baseCall())).rejects.toMatchObject({
      name: "VkTransportError",
      status: 200,
      message: "VK method messages.getHistory returned no response",
    });

    const networkError = await rejected(client(network.fetchImpl).call(baseCall()));
    expect(networkError).toBeInstanceOf(VkTransportError);
    if (!(networkError instanceof VkTransportError)) throw new Error("expected transport error");
    expect(networkError.status).toBeNull();
    expect(networkError.message).toBe("socket hang up [redacted]");
    expect(networkError.message).not.toContain(TOKEN);
  });

  it("rejects a bad call before fetch", async () => {
    const seen = installFetch(() => ({ response: 1 }));
    const http = client(seen.fetchImpl);
    const bad: Array<Partial<VkMethodCall>> = [
      { method: "" },
      { method: "../messages.send" },
      { accessToken: "   " },
      { host: "" },
      { host: "http://api.vk.me" },
      { host: "https://user:pass@api.vk.me" },
      { host: "https://api.vk.me/?access_token=secret" },
      { host: "https://api.vk.me/method" },
      { clientId: 0 },
      { clientId: -1 },
      { clientId: "8202606abc" },
      { params: { "bad name": 1 } },
      { params: { count: Number.NaN } },
    ];

    for (const patch of bad) {
      await expect(http.call({ ...baseCall(), ...patch })).rejects.toBeInstanceOf(VkTransportError);
    }
    expect(seen.calls).toHaveLength(0);
    expect(() =>
      createVkHttp({ version: "5", userAgent: USER_AGENT, fetch: seen.fetchImpl }),
    ).toThrow(VkTransportError);
    expect(() => createVkHttp({ version: VERSION, userAgent: "  ", fetch: seen.fetchImpl })).toThrow(
      VkTransportError,
    );
  });
});

describe("method queue", () => {
  it("keeps parallel calls serial and at least 340ms apart", async () => {
    const clock = createClock();
    const starts: number[] = [];
    const seen = installFetch(() => {
      starts.push(clock.now());
      return { response: starts.length };
    });
    const http = client(seen.fetchImpl, clock);

    const results = await Promise.all([http.call(baseCall()), http.call(baseCall()), http.call(baseCall())]);

    expect(results).toEqual([1, 2, 3]);
    expect(starts).toEqual([0, 340, 680]);
    expect(clock.delays).toEqual([340, 340]);
  });

  it("shares one queue across the two API hosts", async () => {
    const clock = createClock();
    const starts: string[] = [];
    const seen = installFetch(() => {
      return { response: true };
    });
    const queue = createMethodQueue({ now: clock.now, sleep: clock.sleep });
    const fetchImpl: typeof fetch = async (input, init) => {
      starts.push(new URL(String(input)).origin);
      return seen.fetchImpl(input, init);
    };
    const common = {
      version: VERSION,
      userAgent: USER_AGENT,
      fetch: fetchImpl,
      queue,
      sleep: clock.sleep,
    };
    const me = createVkHttp(common);
    const web = createVkHttp(common);

    await Promise.all([
      me.call({ ...baseCall(), host: "https://api.vk.me", clientId: 8202606 }),
      web.call({ ...baseCall(), host: "https://web.api.vk.ru", clientId: 6287487 }),
    ]);

    expect(starts).toEqual(["https://api.vk.me", "https://web.api.vk.ru"]);
    expect(clock.delays).toEqual([340]);
  });

  it("continues after an API error and still waits out the gap", async () => {
    const clock = createClock();
    let attempt = 0;
    const seen = installFetch(() => {
      attempt += 1;
      if (attempt === 1) return { error: { error_code: 15, error_msg: "Access denied" } };
      return { response: "next" };
    });
    const http = client(seen.fetchImpl, clock);

    await expect(http.call(baseCall())).rejects.toMatchObject({ code: 15 });
    await expect(http.call(baseCall())).resolves.toBe("next");
    expect(clock.delays).toEqual([340]);
  });

  it("writes a thrown API error to stderr and leaves stdout empty", async () => {
    const seen = installFetch(() => ({
      error: { error_code: 9, error_msg: `Flood control ${TOKEN}` },
    }));
    const output = captureOutput();
    try {
      const http = createVkHttp({
        version: VERSION,
        userAgent: USER_AGENT,
        fetch: seen.fetchImpl,
        now: () => 0,
        sleep: async () => undefined,
      });
      await expect(http.call(baseCall())).rejects.toMatchObject({ code: 9, pauseWithoutIncident: true });
      expect(output.stderr()).toBe(`VK API 9: Flood control [redacted]\n`);
      expect(output.stdout()).toBe("");
      expect(output.stderr()).not.toContain(TOKEN);
    } finally {
      output.restore();
    }
  });

  it("uses the global timer when no clock is injected", async () => {
    let time = 5_000;
    const now = vi.spyOn(Date, "now").mockImplementation(() => time);
    const delays: number[] = [];
    const timers = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      handler: () => void,
      timeout?: number,
    ) => {
      const ms = timeout ?? 0;
      delays.push(ms);
      time += ms;
      handler();
      return 0;
    }) as unknown as typeof setTimeout);
    let attempt = 0;
    const fetchImpl: typeof fetch = async () => {
      attempt += 1;
      if (attempt === 1) {
        return jsonResponse({ error: { error_code: 6, error_msg: "Too many requests per second" } });
      }
      return jsonResponse({ response: "ok" });
    };
    const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("real network"));

    try {
      const http = createVkHttp({ version: VERSION, userAgent: USER_AGENT, fetch: fetchImpl });
      await expect(http.call(baseCall())).resolves.toBe("ok");
      await expect(http.call(baseCall())).resolves.toBe("ok");
      expect(delays).toEqual([1000, 340]);
      expect(network).not.toHaveBeenCalled();
    } finally {
      timers.mockRestore();
      now.mockRestore();
      network.mockRestore();
    }
  });
});

function client(
  fetchImpl: typeof fetch,
  clock?: { now: () => number; sleep: (ms: number) => Promise<void> },
  log?: string[],
) {
  return createVkHttp({
    version: VERSION,
    userAgent: USER_AGENT,
    fetch: fetchImpl,
    now: clock?.now,
    sleep: clock?.sleep,
    log: (message) => {
      log?.push(message);
    },
  });
}

function baseCall(method = "messages.getHistory"): VkMethodCall {
  return {
    method,
    accessToken: TOKEN,
    host: "https://api.vk.me",
    clientId: 8202606,
    params: { peer_id: 1 },
  };
}

type Captured = {
  url: string;
  method: string;
  headers: Headers;
  body: string;
  redirect: string | undefined;
};

type FetchResult = { status?: number; body?: unknown; headers?: Record<string, string> } | unknown;

function installFetch(...handlers: Array<(call: Captured) => FetchResult>): {
  fetchImpl: typeof fetch;
  calls: Captured[];
} {
  const calls: Captured[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const call: Captured = {
      url: String(input),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : "",
      redirect: init?.redirect,
    };
    calls.push(call);
    const handler = handlers[Math.min(calls.length, handlers.length) - 1] ?? handlers[0];
    if (!handler) throw new Error("missing fetch handler");
    return toResponse(handler(call));
  };
  return { fetchImpl, calls };
}

function toResponse(result: FetchResult): Response {
  if (typeof result === "string") {
    return new Response(result, { status: 200 });
  }
  if (typeof result === "object" && result !== null && "status" in result) {
    const described = result as { status?: number; body?: unknown; headers?: Record<string, string> };
    const payload =
      typeof described.body === "string" ? described.body : JSON.stringify(described.body ?? null);
    return new Response(payload, { status: described.status ?? 200, headers: described.headers });
  }
  return jsonResponse(result);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function rejected(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to fail");
}

function captureOutput(): { stderr: () => string; stdout: () => string; restore: () => void } {
  const err: string[] = [];
  const out: string[] = [];
  const write =
    (chunks: string[]) =>
    (chunk: unknown): boolean => {
      chunks.push(String(chunk));
      return true;
    };
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(write(err));
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation(write(out));
  return {
    stderr: () => err.join(""),
    stdout: () => out.join(""),
    restore: () => {
      stderr.mockRestore();
      stdout.mockRestore();
    },
  };
}

function createClock(start = 0): {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  delays: number[];
} {
  let time = start;
  const delays: number[] = [];
  return {
    now() {
      return time;
    },
    async sleep(ms: number) {
      delays.push(ms);
      time += ms;
    },
    delays,
  };
}
