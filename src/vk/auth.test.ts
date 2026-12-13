import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createAlerts } from "../tg/alerts.js";
import { DeadCookiesError } from "./errors.js";
import {
  MINT_BACKOFF_CAP_MS,
  MINT_BACKOFF_START_MS,
  TOKEN_REFRESH_SKEW_MS,
  VKME_API_HOST,
  VKME_APP_ID,
  VKME_MINT_URL,
  VK_LOGIN_BODY,
  VK_LOGIN_MINT_URL,
  VK_LOGIN_ORIGIN,
  VK_LOGIN_REFERER,
  VK_WEB_API_HOST,
  VK_WEB_APP_ID,
  VkMintTransportError,
  createAuth,
  type VkAuth,
} from "./auth.js";

const COOKIE = "remixdsid=super-secret-cookie; p=another-secret";
const USER_AGENT = "Mozilla/5.0 (test) Chrome/131.0.0.0";
const PERSONAL = "vk1.a.personal-token";
const WORK = "vk1.a.work-token";
const LOGIN_TOKEN = "vk1.a.login-token";
const DECOY = "vk1.a.decoy-token";
const START = 1_700_000_000_000;

describe("createAuth", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", () => {
      throw new Error("network is disabled in auth tests");
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("mints from a web.vk.me array and prefers profile_type 0", async () => {
    const clock = createClock();
    const http = createFetch((url) => {
      expect(url).toBe(VKME_MINT_URL);
      return jsonResponse([
        null,
        { access_token: WORK, profile_type: 2, user_id: 10, expires: 3600 },
        { user_id: 99 },
        { access_token: "  ", expires: 3600 },
        { access_token: PERSONAL, profile_type: 0, id: "20", expires: 3600 },
      ]);
    });
    const auth = createAuth({
      cookies: `Cookie: ${COOKIE}`,
      userAgent: USER_AGENT,
      fetch: http.fetch,
      now: clock.now,
      sleep: clock.sleep,
    });

    const token = await auth.getToken();

    expect(token).toEqual({
      accessToken: PERSONAL,
      expiresAt: START + 3_600_000,
      userId: 20,
      source: "web.vk.me",
      appId: VKME_APP_ID,
      clientId: VKME_APP_ID,
      apiHost: VKME_API_HOST,
    });
    expect(http.seen).toHaveLength(1);
    expect(http.seen[0]).toMatchObject({
      url: VKME_MINT_URL,
      method: "GET",
      redirect: "manual",
      body: null,
    });
    expect(header(http.seen[0]!, "cookie")).toBe("remixdsid=super-secret-cookie");
    expect(header(http.seen[0]!, "cookie")).not.toContain("another-secret");
    expect(header(http.seen[0]!, "user-agent")).toBe(USER_AGENT);
    expect(header(http.seen[0]!, "origin")).toBeUndefined();

    const cached = await auth.getToken();
    expect(cached).toBe(token);
    expect(http.seen).toHaveLength(1);
    expect(secretsAbsent(token)).toBe(true);
  });

  it("reads a one-element web.vk.me array from index 0", async () => {
    const clock = createClock();
    const http = createFetch(() =>
      jsonResponse([{ access_token: PERSONAL, expires: 900, user_id: 7, profile_type: 0 }]),
    );
    const auth = createAuth({
      cookies: "remixstlid=junk; remixdsid=vk1.a.session-cookie; remixsid=other",
      userAgent: USER_AGENT,
      fetch: http.fetch,
      now: clock.now,
      sleep: clock.sleep,
    });

    const token = await auth.getToken();

    expect(token.accessToken).toBe(PERSONAL);
    expect(token.userId).toBe(7);
    expect(token.expiresAt).toBe(START + 900_000);
    expect(token.source).toBe("web.vk.me");
    expect(header(http.seen[0], "cookie")).toBe("remixdsid=vk1.a.session-cookie");
    expect(header(http.seen[0], "cookie")).not.toContain("remixsid");
    expect(header(http.seen[0], "cookie")).not.toContain("junk");
    expect(http.seen).toHaveLength(1);
  });

  it("reads a two-element array from whichever index has access_token", async () => {
    const onlyFirst = createFetch(() =>
      jsonResponse([
        { access_token: PERSONAL, profile_type: 0, user_id: 1, expires: 900 },
        { user_id: 2, profile_type: 2 },
      ]),
    );
    const fromFirst = harness(onlyFirst);
    expect((await fromFirst.getToken()).accessToken).toBe(PERSONAL);

    const onlySecond = createFetch(() =>
      jsonResponse([
        { user_id: 9 },
        { access_token: WORK, profile_type: 0, user_id: 4, expires: 900 },
      ]),
    );
    const fromSecond = harness(onlySecond);
    const token = await fromSecond.getToken();
    expect(token.accessToken).toBe(WORK);
    expect(token.userId).toBe(4);
    expect(token.source).toBe("web.vk.me");
  });

  it("sends the full cookie header when remixdsid is absent", async () => {
    const jar = "remixsid=web-session; p=login-secret";
    const http = createFetch(() =>
      jsonResponse([{ access_token: PERSONAL, profile_type: 0, user_id: 1, expires: 900 }]),
    );
    const auth = createAuth({
      cookies: jar,
      userAgent: USER_AGENT,
      fetch: http.fetch,
      now: () => START,
      sleep: async () => undefined,
    });
    await auth.getToken();
    expect(header(http.seen[0], "cookie")).toBe(jar);
  });

  it("does not treat profile_type \"0\" as the personal profile", async () => {
    const http = createFetch(() =>
      jsonResponse([
        { access_token: WORK, profile_type: 1, user_id: 1, expires: 3600 },
        { access_token: PERSONAL, profile_type: "0", user_id: 2, expires: 3600 },
      ]),
    );
    const auth = harness(http);
    const token = await auth.getToken();
    expect(token.accessToken).toBe(WORK);
    expect(token.userId).toBe(1);
  });

  it("falls back to login.vk.ru type okay when web.vk.me has no token", async () => {
    const clock = createClock();
    const http = createFetch((url) => {
      if (url === VKME_MINT_URL) {
        return jsonResponse({
          type: "okay",
          data: { access_token: DECOY, expires: 3600, user_id: 1 },
        });
      }
      return jsonResponse({
        type: " okay ",
        data: { access_token: LOGIN_TOKEN, expires: 1_800_000_000, user_id: 42, logout_hash: DECOY },
      });
    });
    const auth = createAuth({
      cookies: COOKIE,
      userAgent: USER_AGENT,
      fetch: http.fetch,
      now: clock.now,
      sleep: clock.sleep,
    });

    const token = await auth.getToken();

    expect(token).toEqual({
      accessToken: LOGIN_TOKEN,
      expiresAt: 1_800_000_000_000,
      userId: 42,
      source: "login.vk.ru",
      appId: VK_WEB_APP_ID,
      clientId: VK_WEB_APP_ID,
      apiHost: VK_WEB_API_HOST,
    });
    expect(http.seen.map((call) => call.url)).toEqual([VKME_MINT_URL, VK_LOGIN_MINT_URL]);
    expect(http.seen[1]).toMatchObject({
      method: "POST",
      redirect: "manual",
      body: VK_LOGIN_BODY,
    });
    expect(header(http.seen[1]!, "cookie")).toBe(COOKIE);
    expect(header(http.seen[1]!, "origin")).toBe(VK_LOGIN_ORIGIN);
    expect(header(http.seen[1]!, "referer")).toBe(VK_LOGIN_REFERER);
    expect(header(http.seen[1]!, "content-type")).toBe("application/x-www-form-urlencoded");
    expect(header(http.seen[1]!, "user-agent")).toBe(USER_AGENT);
    expect(JSON.stringify(token)).not.toContain(DECOY);
  });

  it("accepts a BOM-prefixed array and an absolute expires on the boundary", async () => {
    const clock = createClock();
    const http = createFetch(() => textResponse(`\uFEFF[{"access_token":"${PERSONAL}","expires":1000000000,"user_id":7}]`));
    const auth = createAuth({
      cookies: COOKIE,
      userAgent: USER_AGENT,
      fetch: http.fetch,
      now: clock.now,
      sleep: clock.sleep,
    });
    const token = await auth.getToken();
    expect(token.expiresAt).toBe(1_000_000_000_000);
    expect(token.userId).toBe(7);
  });

  it("treats expires below 1e9 as a duration from now", async () => {
    const clock = createClock();
    const http = createFetch(() =>
      jsonResponse([{ access_token: PERSONAL, profile_type: 0, expires: 999_999_999, user_id: 1 }]),
    );
    const auth = createAuth({
      cookies: COOKIE,
      userAgent: USER_AGENT,
      fetch: http.fetch,
      now: clock.now,
      sleep: clock.sleep,
    });
    const token = await auth.getToken();
    expect(token.expiresAt).toBe(START + 999_999_999 * 1000);
  });

  it("refreshes 60 seconds before expiry and on force", async () => {
    const clock = createClock();
    let mint = 0;
    const http = createFetch(() => {
      mint += 1;
      return jsonResponse([
        { access_token: `${PERSONAL}-${mint}`, profile_type: 0, user_id: 1, expires: 120 },
      ]);
    });
    const auth = createAuth({
      cookies: COOKIE,
      userAgent: USER_AGENT,
      fetch: http.fetch,
      now: clock.now,
      sleep: clock.sleep,
    });

    const first = await auth.getToken();
    expect(first.accessToken).toBe(`${PERSONAL}-1`);
    expect(TOKEN_REFRESH_SKEW_MS).toBe(60_000);

    clock.elapse(60_000 - 1);
    expect(await auth.getToken()).toBe(first);
    expect(http.seen).toHaveLength(1);

    clock.elapse(1);
    const refreshed = await auth.getToken();
    expect(refreshed.accessToken).toBe(`${PERSONAL}-2`);
    expect(http.seen).toHaveLength(2);
    expect(http.seen.every((call) => call.url === VKME_MINT_URL)).toBe(true);

    const forced = await auth.getToken({ force: true });
    expect(forced.accessToken).toBe(`${PERSONAL}-3`);
    expect(http.seen).toHaveLength(3);
  });

  it("refreshes on the path that issued the token and switches only after a dead session", async () => {
    const responses: { url: string; response: Response }[] = [];
    const http = createFetch((url) => {
      const next = responses.shift();
      if (!next || next.url !== url) {
        throw new Error(`unexpected ${url}, queued ${next?.url ?? "nothing"}`);
      }
      return next.response;
    });
    const incident = vi.fn();
    const auth = createAuth({
      cookies: COOKIE,
      userAgent: USER_AGENT,
      fetch: http.fetch,
      now: () => START,
      sleep: async () => undefined,
      onIncident: incident,
    });
    const queue = (url: string, response: Response) => {
      responses.push({ url, response });
    };

    queue(VKME_MINT_URL, jsonResponse([{ access_token: PERSONAL, profile_type: 0, user_id: 1, expires: 3600 }]));
    expect((await auth.getToken()).source).toBe("web.vk.me");

    queue(
      VKME_MINT_URL,
      jsonResponse([{ access_token: `${PERSONAL}-2`, profile_type: 0, user_id: 1, expires: 3600 }]),
    );
    expect((await auth.getToken({ force: true })).accessToken).toBe(`${PERSONAL}-2`);
    expect(http.seen.map((call) => call.url)).toEqual([VKME_MINT_URL, VKME_MINT_URL]);

    queue(VKME_MINT_URL, jsonResponse({ error: true, error_text: "wrong session", access_token: DECOY }));
    queue(
      VK_LOGIN_MINT_URL,
      jsonResponse({ type: "okay", data: { access_token: LOGIN_TOKEN, expires: 3600, user_id: 5 } }),
    );
    const switched = await auth.getToken({ force: true });
    expect(switched).toMatchObject({ accessToken: LOGIN_TOKEN, source: "login.vk.ru", apiHost: VK_WEB_API_HOST });
    expect(JSON.stringify(switched)).not.toContain(DECOY);

    queue(
      VK_LOGIN_MINT_URL,
      jsonResponse({ type: "okay", data: { access_token: `${LOGIN_TOKEN}-2`, expires: 3600, user_id: 5 } }),
    );
    expect((await auth.getToken({ force: true })).accessToken).toBe(`${LOGIN_TOKEN}-2`);
    expect(http.seen.at(-1)?.url).toBe(VK_LOGIN_MINT_URL);

    const vkMeCalls = http.seen.filter((call) => call.url === VKME_MINT_URL).length;
    queue(VK_LOGIN_MINT_URL, textResponse(`down ${COOKIE}`, 502));
    const transport = await auth.getToken({ force: true }).then(
      () => {
        throw new Error("expected a transport failure");
      },
      (caught: unknown) => caught,
    );
    expect(transport).toBeInstanceOf(VkMintTransportError);
    if (!(transport instanceof VkMintTransportError)) return;
    expect(transport.status).toBe(502);
    expect(transport.message).not.toContain(COOKIE);
    expect(http.seen.at(-1)?.url).toBe(VK_LOGIN_MINT_URL);
    expect(http.seen.filter((call) => call.url === VKME_MINT_URL)).toHaveLength(vkMeCalls);
    expect(incident).not.toHaveBeenCalled();
  });

  it("follows a login redirect once and does not request the Location", async () => {
    const http = createFetch((url) => {
      if (url === VKME_MINT_URL) {
        return new Response(null, {
          status: 302,
          headers: { Location: "https://id.vk.ru/auth?token=redirect-secret" },
        });
      }
      return jsonResponse({
        type: "okay",
        data: { access_token: LOGIN_TOKEN, expires: 3600, user_id: 3 },
      });
    });
    const auth = harness(http);
    const token = await auth.getToken();
    expect(token.source).toBe("login.vk.ru");
    expect(http.seen.map((call) => call.url)).toEqual([VKME_MINT_URL, VK_LOGIN_MINT_URL]);
    expect(JSON.stringify(token)).not.toContain("redirect-secret");
  });

  it("tries the fallback after an HTML login page and after HTTP 502", async () => {
    const incidents: string[] = [];
    const onIncident = (incident: { type: "dead-cookies" }) => {
      incidents.push(incident.type);
    };
    const okay = jsonResponse({
      type: "okay",
      data: { access_token: LOGIN_TOKEN, expires: 3600, user_id: 3 },
    });

    const html = createFetch((url) => {
      if (url === VKME_MINT_URL) return textResponse("<html><body>https://login.vk.ru/ Войти</body></html>");
      return okay.clone();
    });
    const fromHtml = createAuth({
      cookies: COOKIE,
      userAgent: USER_AGENT,
      fetch: html.fetch,
      now: () => START,
      sleep: async () => undefined,
      onIncident,
    });
    expect((await fromHtml.getToken()).source).toBe("login.vk.ru");

    const down = createFetch((url) => {
      if (url === VKME_MINT_URL) return textResponse(`gateway ${COOKIE}`, 502);
      return okay.clone();
    });
    const fromDown = createAuth({
      cookies: COOKIE,
      userAgent: USER_AGENT,
      fetch: down.fetch,
      now: () => START,
      sleep: async () => undefined,
      onIncident,
    });
    const token = await fromDown.getToken();
    expect(token.accessToken).toBe(LOGIN_TOKEN);
    expect(token.source).toBe("login.vk.ru");
    expect(incidents).toEqual([]);
    expect(html.seen.map((call) => call.url)).toEqual([VKME_MINT_URL, VK_LOGIN_MINT_URL]);
    expect(down.seen.map((call) => call.url)).toEqual([VKME_MINT_URL, VK_LOGIN_MINT_URL]);
  });

  it("rejects wrong session with a typed error and the incident callback", async () => {
    const logs = spyConsole();
    const incidents: { type: string }[] = [];
    let callbackFinished = false;
    const http = createFetch((url) => {
      if (url === VKME_MINT_URL) {
        return jsonResponse({ error: true, error_text: "wrong session", access_token: DECOY, cookie: COOKIE });
      }
      return jsonResponse({ type: "error", error_info: "unauthorized", access_token: DECOY });
    });
    const auth = harness(http, async (incident) => {
      incidents.push(incident);
      await Promise.resolve();
      callbackFinished = true;
    });

    const error = await auth.getToken().then(
      () => {
        throw new Error("expected the mint to fail");
      },
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(DeadCookiesError);
    if (!(error instanceof DeadCookiesError)) return;
    expect(error.reason).toBe("wrong-session");
    expect(error.incident).toBe("dead-cookies");
    expect(error.message).toBe("VK cookies are dead: wrong session");
    expect(callbackFinished).toBe(true);
    expect(incidents).toEqual([{ type: "dead-cookies" }]);
    expect(error.message).not.toContain(COOKIE);
    expect(error.message).not.toContain(DECOY);
    expect(String(error)).not.toContain(COOKIE);
    expect(String(error)).not.toContain(DECOY);
    expect(logs.join("\n")).not.toContain(COOKIE);
    expect(logs.join("\n")).not.toContain(DECOY);
    expect(logs.join("\n")).not.toContain(PERSONAL);
  });

  it("does not declare cookies dead when a host is unreachable", async () => {
    const incidents: string[] = [];
    const http = createFetch((url) => {
      if (url === VKME_MINT_URL) throw new Error(`socket down ${COOKIE}`);
      return jsonResponse({ type: "error", error_info: "unauthorized" });
    });
    const auth = harness(http, (incident) => {
      incidents.push(incident.type);
    });

    const error = await auth.getToken().then(
      () => {
        throw new Error("expected a transport failure");
      },
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(VkMintTransportError);
    if (!(error instanceof VkMintTransportError)) return;
    expect(error.status).toBeNull();
    expect(error.message).toBe("VK token mint failed");
    expect(error.message).not.toContain(COOKIE);
    expect(incidents).toEqual([]);
  });

  it("does not accept an array from login.vk.ru or index into a wrong-session object", async () => {
    const http = createFetch((url) => {
      if (url === VKME_MINT_URL) {
        return jsonResponse({ error: true, error_text: "wrong session" });
      }
      return jsonResponse([{ access_token: DECOY, profile_type: 0, expires: 3600, user_id: 1 }]);
    });
    const auth = harness(http);
    await expect(auth.getToken()).rejects.toMatchObject({
      name: "DeadCookiesError",
      reason: "wrong-session",
    });
  });

  it("backs off 30s, 60s, 120s, then caps at 5 minutes", async () => {
    const clock = createClock();
    const http = createFetch(() => jsonResponse({ error: true, error_text: "wrong session" }));
    const auth = createAuth({
      cookies: COOKIE,
      userAgent: USER_AGENT,
      fetch: http.fetch,
      now: clock.now,
      sleep: clock.sleep,
      onIncident: () => undefined,
    });

    expect(MINT_BACKOFF_START_MS).toBe(30_000);
    expect(MINT_BACKOFF_CAP_MS).toBe(300_000);

    for (let attempt = 0; attempt < 7; attempt += 1) {
      await expect(auth.getToken()).rejects.toBeInstanceOf(DeadCookiesError);
    }

    expect(clock.delays).toEqual([30_000, 60_000, 120_000, 240_000, 300_000, 300_000]);
    expect(http.seen).toHaveLength(14);
  });

  it("resets the pause after a successful mint", async () => {
    const clock = createClock();
    let live = false;
    const http = createFetch((url) => {
      if (live && url === VKME_MINT_URL) {
        return jsonResponse([{ access_token: PERSONAL, profile_type: 0, user_id: 1, expires: 3600 }]);
      }
      return jsonResponse({ error: true, error_text: "wrong session" });
    });
    const auth = createAuth({
      cookies: COOKIE,
      userAgent: USER_AGENT,
      fetch: http.fetch,
      now: clock.now,
      sleep: clock.sleep,
    });

    await expect(auth.getToken()).rejects.toBeInstanceOf(DeadCookiesError);
    live = true;
    await auth.getToken();
    live = false;
    await expect(auth.getToken({ force: true })).rejects.toBeInstanceOf(DeadCookiesError);
    await expect(auth.getToken()).rejects.toBeInstanceOf(DeadCookiesError);

    expect(clock.delays).toEqual([30_000, 30_000]);
  });

  it("runs one mint at a time", async () => {
    const gate = deferred<void>();
    let fetches = 0;
    const http = createFetch(async () => {
      fetches += 1;
      await gate.promise;
      return jsonResponse([{ access_token: PERSONAL, profile_type: 0, user_id: 1, expires: 3600 }]);
    });
    const auth = harness(http);

    const first = auth.getToken();
    const second = auth.getToken({ force: true });
    await vi.waitUntil(() => fetches === 1);
    await Promise.resolve();
    expect(fetches).toBe(1);

    gate.resolve();
    const [a, b] = await Promise.all([first, second]);
    expect(a).toBe(b);
    expect(fetches).toBe(1);
  });

  it("shares the backoff wait across concurrent callers", async () => {
    const clock = createClock();
    let wave = 0;
    const http = createFetch(() => {
      wave += 1;
      return jsonResponse({ error: true, error_text: "wrong session" });
    });
    const auth = createAuth({
      cookies: COOKIE,
      userAgent: USER_AGENT,
      fetch: http.fetch,
      now: clock.now,
      sleep: clock.sleep,
    });

    await expect(auth.getToken()).rejects.toBeInstanceOf(DeadCookiesError);
    const again = Promise.all([
      auth.getToken().catch((error: unknown) => error),
      auth.getToken().catch((error: unknown) => error),
    ]);
    const errors = await again;
    expect(errors[0]).toBeInstanceOf(DeadCookiesError);
    expect(errors[1]).toBe(errors[0]);
    expect(clock.delays).toEqual([30_000]);
    expect(wave).toBe(4);
  });

  it("still throws the typed error when the incident callback throws", async () => {
    const http = createFetch(() => jsonResponse({ error: true, error_text: "wrong session" }));
    const auth = harness(http, () => {
      throw new Error(`alert failed ${COOKIE}`);
    });
    const error = await auth.getToken().then(
      () => {
        throw new Error("expected dead cookies");
      },
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(DeadCookiesError);
    if (!(error instanceof DeadCookiesError)) return;
    expect(error.message).not.toContain(COOKIE);
  });

  it("uses the cookies argument rather than the environment", async () => {
    const previous = process.env.VK_COOKIES;
    process.env.VK_COOKIES = "remixsid=from-the-environment";
    try {
      const http = createFetch(() =>
        jsonResponse([{ access_token: PERSONAL, profile_type: 0, user_id: 1, expires: 3600 }]),
      );
      const auth = createAuth({
        cookies: COOKIE,
        userAgent: USER_AGENT,
        fetch: http.fetch,
        now: () => START,
        sleep: async () => undefined,
      });
      await auth.getToken();
      expect(header(http.seen[0]!, "cookie")).toBe("remixdsid=super-secret-cookie");
      expect(header(http.seen[0]!, "cookie")).not.toContain("another-secret");
      expect(header(http.seen[0]!, "cookie")).not.toContain("from-the-environment");
    } finally {
      if (previous === undefined) delete process.env.VK_COOKIES;
      else process.env.VK_COOKIES = previous;
    }
  });

  it("accepts alerts.notify as the incident callback", async () => {
    const sendMessage = vi.fn<(chatId: number, text: string) => Promise<{ message_id: number }>>(
      async () => ({ message_id: 1 }),
    );
    const alerts = createAlerts({ ownerId: 7, api: { sendMessage } });
    let fail = false;
    const http = createFetch(() => {
      if (!fail) {
        return jsonResponse([{ access_token: PERSONAL, profile_type: 0, user_id: 1, expires: 3600 }]);
      }
      return jsonResponse({ error: true, error_text: "wrong session" });
    });
    const auth = createAuth({
      cookies: COOKIE,
      userAgent: USER_AGENT,
      fetch: http.fetch,
      now: () => START,
      sleep: async () => undefined,
      onIncident: alerts.notify,
    });

    await auth.getToken();
    expect(sendMessage).not.toHaveBeenCalled();

    fail = true;
    const dead = createAuth({
      cookies: COOKIE,
      userAgent: USER_AGENT,
      fetch: http.fetch,
      now: () => START,
      sleep: async () => undefined,
      onIncident: alerts.notify,
    });
    await expect(dead.getToken()).rejects.toBeInstanceOf(DeadCookiesError);
    expect(sendMessage).toHaveBeenCalledOnce();
    const text = sendMessage.mock.calls[0]?.[1];
    expect(text).toContain("VK_COOKIES");
    expect(text).not.toContain(COOKIE);
    expect(text).not.toContain(PERSONAL);
  });
});

function harness(
  http: ReturnType<typeof createFetch>,
  onIncident?: (incident: { type: "dead-cookies" }) => unknown,
): VkAuth {
  return createAuth({
    cookies: COOKIE,
    userAgent: USER_AGENT,
    fetch: http.fetch,
    now: () => START,
    sleep: async () => undefined,
    onIncident,
  });
}

function secretsAbsent(token: { accessToken: string }): boolean {
  const dumped = JSON.stringify(token);
  return !dumped.includes(COOKIE) && dumped.includes(token.accessToken);
}

interface SeenRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
  redirect: RequestInit["redirect"];
}

function createFetch(respond: (url: string, seen: SeenRequest) => Response | Promise<Response>): {
  fetch: typeof fetch;
  seen: SeenRequest[];
} {
  const seen: SeenRequest[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const record: SeenRequest = {
      url,
      method: init?.method ?? "GET",
      headers: normalizeHeaders(init?.headers),
      body: typeof init?.body === "string" ? init.body : null,
      redirect: init?.redirect,
    };
    seen.push(record);
    return respond(url, record);
  };
  return { fetch: fetchImpl, seen };
}

function normalizeHeaders(headers: RequestInit["headers"]): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  if (Array.isArray(headers)) {
    for (const pair of headers) {
      const [key, value] = pair;
      if (key !== undefined && value !== undefined) out[key] = value;
    }
    return out;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

function header(seen: SeenRequest | undefined, name: string): string | undefined {
  if (!seen) return undefined;
  const found = Object.entries(seen.headers).find(([key]) => key.toLowerCase() === name.toLowerCase());
  return found?.[1];
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function textResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function createClock(start = START): {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  elapse: (ms: number) => void;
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
    elapse(ms: number) {
      time += ms;
    },
    delays,
  };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolvePromise: (value: T) => void = () => {
    throw new Error("deferred resolved before init");
  };
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve;
  });
  return {
    promise,
    resolve: (value) => {
      resolvePromise(value);
    },
  };
}

function spyConsole(): string[] {
  const logs: string[] = [];
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logs.push(args.map((arg) => String(arg)).join(" "));
    });
  }
  return logs;
}
