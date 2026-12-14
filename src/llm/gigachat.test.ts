import { readFileSync } from "node:fs";
import process from "node:process";

import { describe, expect, it, vi } from "vitest";

import {
  GIGACHAT_ACCESS_SKEW_MS,
  GIGACHAT_DEFAULT_MAX_TOKENS,
  GIGACHAT_DEFAULT_TEMPERATURE,
  GIGACHAT_RATE_RETRY_MS,
  GIGACHAT_USER_AGENT,
  createGigachat,
  type CreateGigachatOptions,
  type GigachatFetch,
  type GigachatFetchInit,
} from "./gigachat.js";
import { LlmProviderError, type LlmMessage, type LlmProvider } from "./provider.js";

const TOKEN = "giga-secret-token";
const ACCESS = "giga-access-token-secret";
const MODEL = "GigaChat";
const BASE_URL = "https://gigachat.devices.sberbank.ru/api/v1";
const AUTH_URL = "https://ngw.devices.sberbank.ru:9443/api/v2/oauth";
const SCOPE = "GIGACHAT_API_PERS";
const EXPIRES_AT = 4_102_444_800_000;
const DISPATCHER = { marker: "direct-agent" };
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

describe("createGigachat", () => {
  it("exchanges the authorization key and POSTs Bearer to /chat/completions", async () => {
    const seen = install(() => jsonResponse(200, successBody("Темы\nнет")));
    const provider = client(seen.fetchImpl);

    const result = await provider.complete(prompt());

    expect(result).toEqual({
      text: "Темы\nнет",
      finishReason: "stop",
      promptTokens: 11,
      completionTokens: 4,
    });
    expect(seen.calls).toHaveLength(1);
    expect(seen.authCalls).toHaveLength(1);
    const call = seen.calls[0];
    const auth = seen.authCalls[0];
    if (!call || !auth) throw new Error("expected a request");
    expect(auth.url).toBe(AUTH_URL);
    expect(auth.method).toBe("POST");
    expect(auth.redirect).toBe("manual");
    expect(auth.dispatcher).toBe(DISPATCHER);
    expect(auth.headers.Authorization).toBe(`Basic ${TOKEN}`);
    expect(auth.headers.Accept).toBe("application/json");
    expect(auth.headers["Content-Type"]).toBe("application/x-www-form-urlencoded");
    expect(auth.headers["User-Agent"]).toBe(GIGACHAT_USER_AGENT);
    expect(auth.headers.RqUID).toMatch(UUID);
    expect(auth.body).toBe(`scope=${SCOPE}`);
    expect(auth.url).not.toContain(TOKEN);
    expect(auth.url).not.toContain(ACCESS);
    expect(call.url).toBe(`${BASE_URL}/chat/completions`);
    expect(call.url.endsWith("/chat/completions")).toBe(true);
    expect(call.method).toBe("POST");
    expect(call.redirect).toBe("manual");
    expect(call.dispatcher).toBe(DISPATCHER);
    expect(call.headers.Authorization).toBe(`Bearer ${ACCESS}`);
    expect(call.headers.Authorization).not.toContain(TOKEN);
    expect(call.headers.Accept).toBe("application/json");
    expect(call.headers["Content-Type"]).toBe("application/json");
    expect(call.headers["User-Agent"]).toBe("vk2tgSync");
    expect(call.headers["User-Agent"]).not.toContain(TOKEN);
    expect(call.headers["X-Request-ID"]).toMatch(UUID);
    expect(call.url).not.toContain(TOKEN);
    expect(call.url).not.toContain(ACCESS);
    expect(JSON.stringify(call.headers)).not.toContain("function_call");

    const body = JSON.parse(call.body) as Record<string, unknown>;
    expect(body).toEqual({
      model: MODEL,
      messages: prompt(),
      stream: false,
      temperature: GIGACHAT_DEFAULT_TEMPERATURE,
      max_tokens: GIGACHAT_DEFAULT_MAX_TOKENS,
    });
    expect(body).not.toHaveProperty("function_call");
    expect(GIGACHAT_DEFAULT_TEMPERATURE).toBe(0.2);
    expect(GIGACHAT_DEFAULT_MAX_TOKENS).toBe(900);
  });

  it("uses maxTokens and temperature from complete() when they are passed", async () => {
    const seen = install(() => jsonResponse(200, successBody("ok")));
    const provider = client(seen.fetchImpl, { baseUrl: `${BASE_URL}/` });

    await provider.complete(prompt(), { maxTokens: 100, temperature: 0 });

    const call = seen.calls[0];
    if (!call) throw new Error("expected a request");
    expect(call.url).toBe(`${BASE_URL}/chat/completions`);
    expect(JSON.parse(call.body)).toMatchObject({ temperature: 0, max_tokens: 100 });
  });

  it("maps chat error statuses without a retry", async () => {
    const cases = [
      { status: 400, kind: "unavailable" },
      { status: 402, kind: "quota" },
      { status: 403, kind: "auth" },
      { status: 404, kind: "unavailable" },
      { status: 413, kind: "context" },
      { status: 422, kind: "context" },
    ] as const;

    for (const item of cases) {
      const seen = install(() => jsonResponse(item.status, { status: item.status, message: TOKEN }));
      const error = await rejected(client(seen.fetchImpl).complete(prompt()));
      expect(error).toBeInstanceOf(LlmProviderError);
      if (!(error instanceof LlmProviderError)) throw new Error("expected LlmProviderError");
      expect(error.kind).toBe(item.kind);
      expect(error.message).toBe(`GigaChat returned HTTP ${item.status}`);
      expect(error.message).not.toContain(TOKEN);
      expect(JSON.stringify(error)).not.toContain(TOKEN);
      expect(seen.calls).toHaveLength(1);
      expect(seen.authCalls).toHaveLength(1);
    }
  });

  it("maps HTTP 429 to rate after one two-second pause and one retry", async () => {
    vi.useFakeTimers();
    const seen = install(() => jsonResponse(429, { status: 429, message: TOKEN }));
    const pending = client(seen.fetchImpl).complete(prompt());
    try {
      await vi.advanceTimersByTimeAsync(GIGACHAT_RATE_RETRY_MS - 1);
      expect(seen.calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      const error = await rejected(pending);
      expect(error).toBeInstanceOf(LlmProviderError);
      if (!(error instanceof LlmProviderError)) throw new Error("expected LlmProviderError");
      expect(error.kind).toBe("rate");
      expect(error.message).not.toContain(TOKEN);
      expect(seen.calls).toHaveLength(2);
      expect(seen.calls[0]?.headers["X-Request-ID"]).toMatch(UUID);
      expect(seen.calls[1]?.headers["X-Request-ID"]).toMatch(UUID);
      expect(seen.calls[0]?.headers["X-Request-ID"]).not.toBe(seen.calls[1]?.headers["X-Request-ID"]);
      expect(GIGACHAT_RATE_RETRY_MS).toBe(2_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns the completion when the 429 retry succeeds", async () => {
    vi.useFakeTimers();
    const seen = install(
      () => jsonResponse(429, { status: 429, message: "Too many requests" }),
      () => jsonResponse(200, successBody("after")),
    );
    const pending = client(seen.fetchImpl).complete(prompt());
    try {
      await vi.advanceTimersByTimeAsync(GIGACHAT_RATE_RETRY_MS);
      await expect(pending).resolves.toMatchObject({ text: "after", finishReason: "stop" });
      expect(seen.calls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("maps finish_reason blacklist to refused and does not retry", async () => {
    const seen = install(() =>
      jsonResponse(200, {
        choices: [{ message: { content: TOKEN }, finish_reason: "blacklist" }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }),
    );
    const error = await rejected(client(seen.fetchImpl).complete(prompt()));
    expect(error).toBeInstanceOf(LlmProviderError);
    if (!(error instanceof LlmProviderError)) throw new Error("expected LlmProviderError");
    expect(error.kind).toBe("refused");
    expect(error.message).not.toContain(TOKEN);
    expect(seen.calls).toHaveLength(1);
  });

  it("maps empty content to unavailable and does not retry", async () => {
    const seen = install(() =>
      jsonResponse(200, {
        choices: [{ message: { content: "  " }, finish_reason: "stop" }],
      }),
    );
    const error = await rejected(client(seen.fetchImpl).complete(prompt()));
    expect(error).toMatchObject({ kind: "unavailable" });
    expect(seen.calls).toHaveLength(1);
  });

  it("retries HTTP 500 once and then reports unavailable", async () => {
    const seen = install(
      () => jsonResponse(500, { message: TOKEN }),
      () => jsonResponse(500, { message: "still down" }),
    );
    const error = await rejected(client(seen.fetchImpl).complete(prompt()));
    expect(error).toMatchObject({ kind: "unavailable" });
    expect(error).toBeInstanceOf(LlmProviderError);
    if (!(error instanceof LlmProviderError)) throw new Error("expected LlmProviderError");
    expect(error.message).not.toContain(TOKEN);
    expect(seen.calls).toHaveLength(2);
  });

  it("retries a chat network error once and then reports unavailable", async () => {
    let chats = 0;
    const fetchImpl: GigachatFetch = (url) => {
      if (url === AUTH_URL) return Promise.resolve(issuedResponse(ACCESS));
      chats += 1;
      throw new Error(`socket down ${TOKEN} ${ACCESS}`);
    };
    const error = await rejected(client(fetchImpl).complete(prompt()));
    expect(error).toMatchObject({ kind: "unavailable", message: "GigaChat request failed" });
    expect(error).toBeInstanceOf(LlmProviderError);
    if (!(error instanceof LlmProviderError)) throw new Error("expected LlmProviderError");
    expect(error.message).not.toContain(TOKEN);
    expect(error.message).not.toContain(ACCESS);
    expect(chats).toBe(2);
  });

  it("retries a token exchange network error once and does not reveal the key", async () => {
    let calls = 0;
    const fetchImpl: GigachatFetch = () => {
      calls += 1;
      throw new Error(`socket down ${TOKEN} ${ACCESS}`);
    };
    const error = await rejected(client(fetchImpl).complete(prompt()));
    expect(error).toMatchObject({ kind: "unavailable", message: "GigaChat request failed" });
    expect(error).toBeInstanceOf(LlmProviderError);
    if (!(error instanceof LlmProviderError)) throw new Error("expected LlmProviderError");
    expect(error.message).not.toContain(TOKEN);
    expect(error.message).not.toContain(ACCESS);
    expect(String(error)).not.toContain(TOKEN);
    expect(calls).toBe(2);
  });

  it("aborts one HTTP call at timeoutMs and does not retry", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const fetchImpl: GigachatFetch = (url, init) => {
      if (url === AUTH_URL) return Promise.resolve(issuedResponse(ACCESS));
      calls += 1;
      return hang(init.signal);
    };
    const pending = client(fetchImpl, { timeoutMs: 5_000 }).complete(prompt());
    try {
      await vi.advanceTimersByTimeAsync(4_999);
      expect(calls).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).rejects.toMatchObject({
        kind: "unavailable",
        message: "GigaChat request timed out",
      });
      expect(calls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts when the process signal aborts and does not fetch again", async () => {
    const stop = new AbortController();
    let calls = 0;
    const fetchImpl: GigachatFetch = (url, init) => {
      if (url === AUTH_URL) return Promise.resolve(issuedResponse(ACCESS));
      calls += 1;
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(abortError()), { once: true });
        stop.abort();
      });
    };
    const error = await rejected(client(fetchImpl, { signal: stop.signal }).complete(prompt()));
    expect(error).toMatchObject({ kind: "unavailable" });
    expect(calls).toBe(1);

    const idle = client(async () => {
      calls += 1;
      return jsonResponse(200, successBody("nope"));
    }, { signal: stop.signal });
    await expect(idle.complete(prompt())).rejects.toMatchObject({ kind: "unavailable" });
    expect(calls).toBe(1);
  });

  it("does not start a second chat until the first completion has settled", async () => {
    const gate = deferred<void>();
    let started = 0;
    const fetchImpl: GigachatFetch = async (url) => {
      if (url === AUTH_URL) return issuedResponse(ACCESS);
      started += 1;
      if (started === 1) {
        await gate.promise;
        return jsonResponse(401, { message: TOKEN });
      }
      if (started === 2) return jsonResponse(401, { message: ACCESS });
      return jsonResponse(200, successBody("second"));
    };
    const provider = client(fetchImpl);
    const first = provider.complete(prompt());
    await vi.waitUntil(() => started === 1);
    const second = provider.complete([{ role: "user", content: "next" }]);
    await Promise.resolve();
    await Promise.resolve();
    expect(started).toBe(1);

    gate.resolve();
    await expect(first).rejects.toMatchObject({ kind: "auth" });
    await expect(second).resolves.toMatchObject({ text: "second" });
    expect(started).toBe(3);
  });

  it("passes a new undici Agent when the caller does not pass a dispatcher", async () => {
    const symbol = Symbol.for("undici.globalDispatcher.1");
    const bag = globalThis as unknown as Record<symbol, object | undefined>;
    if (!bag[symbol]) await fetch("data:,");
    const current = bag[symbol];
    if (!current) throw new Error("expected the built-in fetch dispatcher");
    const Agent = agentClass(current);
    const planted = new Agent();
    const noProxy = Symbol("no proxy agent");
    const proxy = Object.assign(Object.create(null) as object, {
      constructor: function EnvHttpProxyAgent() {
        return undefined;
      },
      [noProxy]: planted,
    });
    bag[symbol] = proxy;
    const seen = install(() => jsonResponse(200, successBody("direct")));
    try {
      const provider = createGigachat({
        token: TOKEN,
        model: MODEL,
        baseUrl: BASE_URL,
        authUrl: AUTH_URL,
        scope: SCOPE,
        timeoutMs: 1_000,
        fetch: seen.fetchImpl,
      });
      await expect(provider.complete(prompt())).resolves.toMatchObject({ text: "direct" });
      const sent = seen.calls[0]?.dispatcher;
      const authSent = seen.authCalls[0]?.dispatcher;
      expect(sent).toBeInstanceOf(Agent);
      expect(authSent).toBe(sent);
      expect(sent).not.toBe(planted);
      expect(sent).not.toBe(proxy);
      expect(sent).not.toBe(current);
      await closeDispatcher(sent);
      await closeDispatcher(planted);
    } finally {
      bag[symbol] = current;
    }
  });

  it("does not read the environment or write secrets with console", () => {
    const source = readFileSync(new URL("./gigachat.ts", import.meta.url), "utf8");
    expect(source).not.toContain("process.env");
    expect(source).not.toContain("NODE_TLS_REJECT_UNAUTHORIZED");
    expect(source).not.toContain("GIGACHAT_AUTH_KEY");
    expect(source).not.toMatch(/console\.(log|info|warn|error|debug)/);
    expect(source).toContain("RqUID");
  });

  it("caches the access token until 60 seconds before expires_at", async () => {
    const issuedAt = 1_700_000_000_000;
    const ttl = 30 * 60 * 1000;
    let now = issuedAt;
    let oauth = 0;
    const bearers: string[] = [];
    const fetchImpl: GigachatFetch = (url, init) => {
      if (url === AUTH_URL) {
        oauth += 1;
        return Promise.resolve(issuedResponse(ACCESS, now + ttl));
      }
      bearers.push(init.headers.Authorization ?? "");
      return Promise.resolve(jsonResponse(200, successBody("cached")));
    };
    const provider = client(fetchImpl, { now: () => now });

    await expect(provider.complete(prompt())).resolves.toMatchObject({ text: "cached" });
    now = issuedAt + ttl - GIGACHAT_ACCESS_SKEW_MS - 1;
    await expect(provider.complete(prompt())).resolves.toMatchObject({ text: "cached" });
    expect(oauth).toBe(1);
    expect(bearers).toEqual([`Bearer ${ACCESS}`, `Bearer ${ACCESS}`]);

    now = issuedAt + ttl - GIGACHAT_ACCESS_SKEW_MS;
    await expect(provider.complete(prompt())).resolves.toMatchObject({ text: "cached" });
    expect(oauth).toBe(2);
    expect(GIGACHAT_ACCESS_SKEW_MS).toBe(60_000);
  });

  it("refreshes once after HTTP 401 and does not refresh again when the retry is 401", async () => {
    const firstAccess = "access-one-secret-value";
    const secondAccess = "access-two-secret-value";
    const issued = [firstAccess, secondAccess];
    let oauth = 0;
    const chatAuth: string[] = [];
    const rq: string[] = [];
    const fetchImpl: GigachatFetch = (url, init) => {
      if (url === AUTH_URL) {
        const access = issued[oauth] ?? "access-extra-secret";
        oauth += 1;
        rq.push(init.headers.RqUID ?? "");
        expect(init.headers.Authorization).toBe(`Basic ${TOKEN}`);
        expect(init.dispatcher).toBe(DISPATCHER);
        return Promise.resolve(issuedResponse(access));
      }
      chatAuth.push(init.headers.Authorization ?? "");
      if (chatAuth.length === 1) return Promise.resolve(jsonResponse(401, { access_token: firstAccess, token: TOKEN }));
      return Promise.resolve(jsonResponse(200, successBody("retried")));
    };
    const provider = client(fetchImpl);
    await expect(provider.complete(prompt())).resolves.toMatchObject({ text: "retried" });
    expect(oauth).toBe(2);
    expect(chatAuth).toEqual([`Bearer ${firstAccess}`, `Bearer ${secondAccess}`]);
    expect(rq[0]).toMatch(UUID);
    expect(rq[1]).toMatch(UUID);
    expect(rq[0]).not.toBe(rq[1]);

    oauth = 0;
    chatAuth.length = 0;
    const again: GigachatFetch = (url) => {
      if (url === AUTH_URL) {
        oauth += 1;
        return Promise.resolve(issuedResponse(firstAccess));
      }
      chatAuth.push("chat");
      return Promise.resolve(jsonResponse(401, { message: `${TOKEN} ${firstAccess}` }));
    };
    const error = await rejected(client(again).complete(prompt()));
    expect(error).toMatchObject({ kind: "auth", message: "GigaChat returned HTTP 401" });
    expect(error).toBeInstanceOf(LlmProviderError);
    if (!(error instanceof LlmProviderError)) throw new Error("expected LlmProviderError");
    expect(error.message).not.toContain(TOKEN);
    expect(error.message).not.toContain(firstAccess);
    expect(String(error)).not.toContain(TOKEN);
    expect(JSON.stringify(error)).not.toContain(firstAccess);
    expect(oauth).toBe(2);
    expect(chatAuth).toHaveLength(2);
  });

  it("dedupes concurrent token refreshes", async () => {
    const gate = deferred<void>();
    let oauth = 0;
    const fetchImpl: GigachatFetch = async (url, init) => {
      if (url === AUTH_URL) {
        oauth += 1;
        expect(init.headers.Authorization).toBe(`Basic ${TOKEN}`);
        expect(init.dispatcher).toBe(DISPATCHER);
        await gate.promise;
        return issuedResponse(ACCESS);
      }
      expect(init.headers.Authorization).toBe(`Bearer ${ACCESS}`);
      return jsonResponse(200, successBody("shared"));
    };
    const provider = client(fetchImpl);
    const first = provider.complete(prompt());
    const second = provider.complete(prompt());
    await vi.waitUntil(() => oauth === 1);
    await Promise.resolve();
    expect(oauth).toBe(1);
    gate.resolve();
    await expect(first).resolves.toMatchObject({ text: "shared" });
    await expect(second).resolves.toMatchObject({ text: "shared" });
    expect(oauth).toBe(1);
  });

  it("does not log the authorization key or the access token", async () => {
    const chunks: string[] = [];
    const methods = ["log", "info", "warn", "error", "debug"] as const;
    const spies = methods.map((method) =>
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        chunks.push(args.map((arg) => String(arg)).join(" "));
      }),
    );
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      chunks.push(String(chunk));
      return true;
    });
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      chunks.push(String(chunk));
      return true;
    });
    const denied = "denied-access-secret";
    try {
      const ok = install(() => jsonResponse(200, successBody("тихо")));
      await client(ok.fetchImpl).complete(prompt());

      let oauth = 0;
      const failing: GigachatFetch = (url) => {
        if (url === AUTH_URL) {
          oauth += 1;
          if (oauth === 1) return Promise.resolve(issuedResponse(ACCESS));
          return Promise.resolve(jsonResponse(401, { authorization: TOKEN, access_token: denied }));
        }
        return Promise.resolve(jsonResponse(401, { token: TOKEN, access_token: ACCESS }));
      };
      const error = await rejected(client(failing).complete(prompt()));
      expect(error).toMatchObject({ kind: "auth" });
      const logged = chunks.join("\n");
      expect(logged).not.toContain(TOKEN);
      expect(logged).not.toContain(ACCESS);
      expect(logged).not.toContain(denied);
      expect(String(error)).not.toContain(TOKEN);
      expect(String(error)).not.toContain(ACCESS);
      expect(String(error)).not.toContain(denied);
    } finally {
      for (const spy of spies) spy.mockRestore();
      stderr.mockRestore();
      stdout.mockRestore();
    }
  });
});

function client(fetchImpl: GigachatFetch, extra: Partial<CreateGigachatOptions> = {}): LlmProvider {
  return createGigachat({
    token: TOKEN,
    model: MODEL,
    baseUrl: extra.baseUrl ?? BASE_URL,
    authUrl: extra.authUrl ?? AUTH_URL,
    scope: extra.scope ?? SCOPE,
    timeoutMs: extra.timeoutMs ?? 60_000,
    fetch: fetchImpl,
    dispatcher: "dispatcher" in extra ? extra.dispatcher : DISPATCHER,
    signal: extra.signal,
    now: extra.now,
  });
}

function install(
  ...handlers: Array<(call: RecordedCall) => Response | Promise<Response>>
): { fetchImpl: GigachatFetch; calls: RecordedCall[]; authCalls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const authCalls: RecordedCall[] = [];
  const fetchImpl: GigachatFetch = async (url, init) => {
    const call: RecordedCall = {
      url,
      method: init.method,
      headers: init.headers,
      body: init.body,
      dispatcher: init.dispatcher,
      redirect: init.redirect,
      signal: init.signal,
    };
    if (url === AUTH_URL) {
      authCalls.push(call);
      return issuedResponse(ACCESS);
    }
    calls.push(call);
    const handler = handlers[calls.length - 1] ?? handlers[handlers.length - 1];
    if (!handler) throw new Error("missing fetch handler");
    return handler(call);
  };
  return { fetchImpl, calls, authCalls };
}

type RecordedCall = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
  dispatcher: object;
  redirect: GigachatFetchInit["redirect"];
  signal: AbortSignal;
};

function prompt(): LlmMessage[] {
  return [
    { role: "system", content: "Answer in Russian." },
    { role: "user", content: "hello" },
  ];
}

function successBody(text: string): unknown {
  return {
    choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage: { prompt_tokens: 11, completion_tokens: 4, total_tokens: 15 },
  };
}

function issuedResponse(accessToken: string, expiresAt = EXPIRES_AT): Response {
  return jsonResponse(200, { access_token: accessToken, expires_at: expiresAt });
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function hang(signal: AbortSignal): Promise<Response> {
  return new Promise((_resolve, reject) => {
    const fail = () => reject(signal.reason instanceof Error ? signal.reason : abortError());
    if (signal.aborted) fail();
    else signal.addEventListener("abort", fail, { once: true });
  });
}

function abortError(): DOMException {
  return new DOMException("The operation was aborted", "AbortError");
}

async function rejected(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error("expected a failure");
    },
    (error: unknown) => error,
  );
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolvePromise: (value: T) => void = () => {
    throw new Error("deferred resolved before init");
  };
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve;
  });
  return { promise, resolve: (value) => resolvePromise(value) };
}

function agentClass(dispatcher: object): new () => object {
  if (typeof dispatcher.constructor === "function" && dispatcher.constructor.name === "Agent") {
    return dispatcher.constructor as new () => object;
  }
  for (const key of Object.getOwnPropertySymbols(dispatcher)) {
    if (key.description !== "no proxy agent") continue;
    const nested = Reflect.get(dispatcher, key) as unknown;
    if (
      typeof nested === "object" &&
      nested !== null &&
      typeof (nested as { constructor?: unknown }).constructor === "function" &&
      (nested as { constructor: { name: string } }).constructor.name === "Agent"
    ) {
      return (nested as { constructor: new () => object }).constructor;
    }
  }
  throw new Error("could not find the built-in undici Agent");
}

async function closeDispatcher(value: unknown): Promise<void> {
  if (typeof value !== "object" || value === null || !("close" in value)) return;
  const close = value.close;
  if (typeof close === "function") await close.call(value);
}
