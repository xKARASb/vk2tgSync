import { describe, expect, it } from "vitest";

import {
  DeadCookiesError,
  VK_ERROR_ACCESS,
  VK_ERROR_AUTH,
  VK_ERROR_CAPTCHA,
  VK_ERROR_FLOOD,
  VK_ERROR_LIMIT,
  VK_ERROR_RATE,
  VK_ERROR_VALIDATION,
  VK_RATE_RETRY_MS,
  VkApiError,
  classifyApiError,
  classifyDeadCookies,
  classifyVkFailure,
} from "./errors.js";

const SECRET = "remixsid=super-secret-value";

describe("classifyApiError", () => {
  it("classifies auth, rate, flood, captcha, access, validation, and limit", () => {
    expect(classifyApiError(apiBody(VK_ERROR_AUTH, "User authorization failed"))).toMatchObject({
      kind: "auth",
      code: 5,
      refreshAndRetry: true,
      retryOnce: true,
      retryAfterMs: null,
      pauseWithoutIncident: false,
      incident: null,
    });

    expect(classifyApiError(apiBody(VK_ERROR_RATE, "Too many requests per second"))).toMatchObject({
      kind: "rate",
      code: 6,
      refreshAndRetry: false,
      retryOnce: true,
      retryAfterMs: VK_RATE_RETRY_MS,
      pauseWithoutIncident: false,
      incident: null,
    });

    expect(classifyApiError(apiBody(VK_ERROR_FLOOD, "Flood control"))).toMatchObject({
      kind: "flood",
      code: 9,
      retryOnce: false,
      pauseWithoutIncident: true,
      incident: null,
    });

    expect(classifyApiError(apiBody(VK_ERROR_ACCESS, "Access denied"))).toMatchObject({
      kind: "access",
      code: 15,
      refreshAndRetry: false,
      retryOnce: false,
      retryAfterMs: null,
      pauseWithoutIncident: false,
      incident: null,
    });

    expect(classifyApiError(apiBody(VK_ERROR_VALIDATION, "Validation required"))).toMatchObject({
      kind: "validation",
      code: 17,
      retryOnce: false,
      pauseWithoutIncident: false,
      incident: "dead-cookies",
    });

    expect(classifyApiError(apiBody(VK_ERROR_LIMIT, "Rate limit reached"))).toMatchObject({
      kind: "limit",
      code: 29,
      retryOnce: false,
      pauseWithoutIncident: true,
      incident: null,
    });
  });

  it("keeps the captcha redirect and ignores the old sid and image fields", () => {
    const redirectUri = "https://id.vk.ru/not_robot_captcha?session=test";
    const classified = classifyApiError({
      error: {
        error_code: VK_ERROR_CAPTCHA,
        error_msg: "Captcha needed",
        redirect_uri: `  ${redirectUri}  `,
        captcha_sid: "old-sid",
        captcha_img: "https://api.vk.ru/captcha.php?sid=old-sid",
      },
    });

    expect(classified).toMatchObject({
      kind: "captcha",
      code: 14,
      message: "Captcha needed",
      redirectUri,
      retryOnce: false,
      incident: "captcha",
    });
    expect(classified && "captcha_sid" in classified).toBe(false);
    expect(classified && "captcha_img" in classified).toBe(false);
    expect(JSON.stringify(classified)).not.toContain("old-sid");
  });

  it("omits a blank captcha redirect", () => {
    expect(classifyApiError(apiBody(VK_ERROR_CAPTCHA, "Captcha needed"))?.redirectUri).toBeUndefined();
    expect(
      classifyApiError({
        error: { error_code: 14, error_msg: "Captcha needed", redirect_uri: "   " },
      })?.redirectUri,
    ).toBeUndefined();
  });

  it("classifies an unknown code without a retry or an incident", () => {
    expect(classifyApiError(apiBody(10, "Internal server error"))).toEqual({
      kind: "other",
      code: 10,
      message: "Internal server error",
      redirectUri: undefined,
      refreshAndRetry: false,
      retryOnce: false,
      retryAfterMs: null,
      pauseWithoutIncident: false,
      incident: null,
    });
  });

  it("accepts a raw JSON body and a bare error object", () => {
    const raw = JSON.stringify(apiBody(5, "User authorization failed"));
    expect(classifyApiError(`\uFEFF${raw}`)?.kind).toBe("auth");
    expect(classifyApiError({ error_code: 6, error_msg: "Too many requests per second" })?.kind).toBe("rate");
  });

  it("returns null for success, dead-session objects, and junk", () => {
    expect(classifyApiError({ response: { count: 1 } })).toBeNull();
    expect(classifyApiError({ error: true, error_text: "wrong session" })).toBeNull();
    expect(classifyApiError([{ access_token: "vk1.a.test-token" }])).toBeNull();
    expect(classifyApiError({ type: "okay", data: { access_token: "vk1.a.test-token" } })).toBeNull();
    expect(classifyApiError("not json")).toBeNull();
    expect(classifyApiError(null)).toBeNull();
    expect(classifyApiError(undefined)).toBeNull();
    expect(classifyApiError(5)).toBeNull();
    expect(classifyApiError({ error: { error_code: "5", error_msg: "nope" } })).toBeNull();
  });
});

describe("classifyDeadCookies", () => {
  it("detects wrong session, unauthorized, a non-okay type, and an HTML login page", () => {
    expect(classifyDeadCookies({ error: true, error_text: " wrong session " })).toEqual({
      reason: "wrong-session",
      incident: "dead-cookies",
    });
    expect(classifyDeadCookies({ error_text: "Wrong Session" })?.reason).toBe("wrong-session");
    expect(classifyDeadCookies({ error: "wrong session" })?.reason).toBe("wrong-session");

    expect(
      classifyDeadCookies({
        type: "error",
        error_code: "",
        error_info: "UNAUTHORIZED",
        cookie: SECRET,
      }),
    ).toEqual({ reason: "unauthorized", incident: "dead-cookies" });

    expect(classifyDeadCookies({ type: "error", error_info: "wrong origin" })).toEqual({
      reason: "not-okay",
      incident: "dead-cookies",
    });
    expect(classifyDeadCookies({ error_info: "wrong origin" })?.reason).toBe("not-okay");
    expect(classifyDeadCookies({ type: "error" })?.reason).toBe("not-okay");

    const html = `<!DOCTYPE html><html><body>https://login.vk.ru/ ${SECRET}</body></html>`;
    expect(classifyDeadCookies(html)).toEqual({ reason: "login-html", incident: "dead-cookies" });
    expect(classifyDeadCookies("<html><body>Войти</body></html>")?.reason).toBe("login-html");
    expect(classifyDeadCookies("<div>Please log in</div>")?.reason).toBe("login-html");
  });

  it("parses a raw wrong-session body and does not keep the payload", () => {
    const raw = JSON.stringify({ error: true, error_text: "wrong session", cookie: SECRET });
    const classified = classifyDeadCookies(raw);
    expect(classified).toEqual({ reason: "wrong-session", incident: "dead-cookies" });
    expect(JSON.stringify(classified)).not.toContain(SECRET);
  });

  it("returns null for a live session, method success, and non-login HTML", () => {
    expect(classifyDeadCookies({ type: "okay", data: { access_token: "vk1.a.test-token" } })).toBeNull();
    expect(classifyDeadCookies({ type: " OKAY " })).toBeNull();
    expect(classifyDeadCookies([{ access_token: "vk1.a.test-token", profile_type: 0 }])).toBeNull();
    expect(classifyDeadCookies({ response: { server: "im.vk.ru" } })).toBeNull();
    expect(classifyDeadCookies("<html><body>502 Bad Gateway</body></html>")).toBeNull();
    expect(classifyDeadCookies("plain text")).toBeNull();
    expect(classifyDeadCookies("{not json")).toBeNull();
    expect(classifyDeadCookies(null)).toBeNull();
    expect(classifyDeadCookies(undefined)).toBeNull();
    expect(classifyDeadCookies({ error: true })).toBeNull();
  });
});

describe("classifyVkFailure", () => {
  it("prefers an API error over a session-shaped field", () => {
    expect(
      classifyVkFailure({
        error: { error_code: 5, error_msg: "auth" },
        type: "error",
        error_info: "unauthorized",
      }),
    ).toMatchObject({ failure: "api", api: { kind: "auth", code: 5 } });
  });

  it("reports dead cookies when there is no method error", () => {
    expect(classifyVkFailure({ error: true, error_text: "wrong session" })).toEqual({
      failure: "dead-cookies",
      session: { reason: "wrong-session", incident: "dead-cookies" },
    });
  });

  it("returns null when the body is a success", () => {
    expect(classifyVkFailure({ response: { items: [] } })).toBeNull();
    expect(classifyVkFailure({ type: "okay", data: {} })).toBeNull();
  });
});

describe("error classes", () => {
  it("builds an API error without putting the captcha URL in the message", () => {
    const redirectUri = "https://id.vk.ru/not_robot_captcha?session=test-token";
    const classified = classifyApiError({
      error: { error_code: 14, error_msg: "Captcha needed", redirect_uri: redirectUri },
    });
    if (!classified) throw new Error("expected a captcha classification");

    const error = new VkApiError(classified);
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(VkApiError);
    expect(error.name).toBe("VkApiError");
    expect(error.message).toBe("VK API 14: Captcha needed");
    expect(error.message).not.toContain(redirectUri);
    expect(error.redirectUri).toBe(redirectUri);
    expect(error.incident).toBe("captcha");
    expect(error.retryOnce).toBe(false);
  });

  it("names the code when VK sends an empty message", () => {
    const classified = classifyApiError({ error: { error_code: 9, error_msg: "  " } });
    if (!classified) throw new Error("expected a flood classification");
    expect(new VkApiError(classified).message).toBe("VK API error 9");
    expect(new VkApiError(classified).pauseWithoutIncident).toBe(true);
  });

  it("builds a dead-cookie error without cookie values", () => {
    const classified = classifyDeadCookies({
      type: "error",
      error_info: "unauthorized",
      cookie: SECRET,
    });
    if (!classified) throw new Error("expected dead cookies");

    const error = new DeadCookiesError(classified.reason);
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(DeadCookiesError);
    expect(error.name).toBe("DeadCookiesError");
    expect(error.reason).toBe("unauthorized");
    expect(error.incident).toBe("dead-cookies");
    expect(error.message).toBe("VK cookies are dead: unauthorized");
    expect(error.message).not.toContain(SECRET);
    expect(JSON.stringify(error)).not.toContain(SECRET);
  });
});

function apiBody(code: number, message: string): { error: { error_code: number; error_msg: string } } {
  return { error: { error_code: code, error_msg: message } };
}
