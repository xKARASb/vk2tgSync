import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { DEFAULT_INIT_DATA_MAX_AGE_SECONDS, verifyInitData } from "./init-data.js";

const TOKEN = "test-bot-token";
const OWNER_ID = 42;
const NOW = 1_700_000_000;

function userJson(id: number, firstName = "Ann"): string {
  return JSON.stringify({ id, first_name: firstName });
}

/** Signs decoded fields. The query is emitted in reverse alphabetical order. */
function signedInitData(fields: Record<string, string>, token = TOKEN): string {
  const dataCheckString = Object.keys(fields)
    .sort()
    .map((key) => `${key}=${fields[key]}`)
    .join("\n");
  const secret = createHmac("sha256", "WebAppData").update(token, "utf8").digest();
  const hash = createHmac("sha256", secret).update(dataCheckString, "utf8").digest("hex");
  const query = Object.keys(fields)
    .sort()
    .reverse()
    .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(fields[key] ?? "")}`)
    .join("&");
  return `${query}&hash=${hash}`;
}

function replaceHash(initData: string, hash: string): string {
  return initData.replace(/hash=[^&]*$/, `hash=${hash}`);
}

describe("verifyInitData", () => {
  it("accepts initData whose HMAC was computed from the bot token", () => {
    const user = userJson(OWNER_ID, "Ann Lee");
    const dataCheckString = `auth_date=${NOW}\nuser=${user}`;
    const secret = createHmac("sha256", "WebAppData").update(TOKEN, "utf8").digest();
    const hash = createHmac("sha256", secret).update(dataCheckString, "utf8").digest("hex");
    expect(hash).toBe("33dc468f40a69ccb92a500584c18fc0d4b6caad433a5b0955db49f0acf2202eb");

    const initData = `user=${encodeURIComponent(user)}&auth_date=${NOW}&hash=${hash}`;
    expect(verifyInitData(initData, { botToken: TOKEN, ownerId: OWNER_ID, nowSeconds: NOW })).toEqual({
      ok: true,
      userId: OWNER_ID,
      authDate: NOW,
    });
  });

  it("includes every field except hash and uses the decoded value", () => {
    const user = userJson(OWNER_ID, "Анна");
    const dataCheckString = [
      `auth_date=${NOW}`,
      "query_id=AAE",
      "signature=abc+def/==",
      `user=${user}`,
    ].join("\n");
    const secret = createHmac("sha256", "WebAppData").update(TOKEN, "utf8").digest();
    const hash = createHmac("sha256", secret).update(dataCheckString, "utf8").digest("hex");
    expect(hash).toBe("627a806c20be28be1dcafe74ea77838dd19b4a04da7a55bbb5bcf6d3cd014ca4");

    const initData = signedInitData({
      signature: "abc+def/==",
      user,
      query_id: "AAE",
      auth_date: String(NOW),
    });
    expect(verifyInitData(initData, { botToken: TOKEN, ownerId: OWNER_ID, nowSeconds: NOW })).toEqual({
      ok: true,
      userId: OWNER_ID,
      authDate: NOW,
    });
  });

  it("rejects a signature from another bot token", () => {
    const initData = signedInitData(
      { auth_date: String(NOW), user: userJson(OWNER_ID) },
      "other-token",
    );
    expect(verifyInitData(initData, { botToken: TOKEN, ownerId: OWNER_ID, nowSeconds: NOW })).toEqual({
      ok: false,
      reason: "bad-signature",
    });
  });

  it("rejects a hash that does not match the fields", () => {
    const initData = signedInitData({ auth_date: String(NOW), user: userJson(OWNER_ID) });
    const flipped = initData.replace(/hash=([0-9a-f])/, (_match, digit: string) =>
      `hash=${digit === "0" ? "1" : "0"}`,
    );
    expect(verifyInitData(flipped, { botToken: TOKEN, ownerId: OWNER_ID, nowSeconds: NOW })).toEqual({
      ok: false,
      reason: "bad-signature",
    });
  });

  it("rejects a hash of a different length without throwing", () => {
    const initData = signedInitData({ auth_date: String(NOW), user: userJson(OWNER_ID) });
    const options = { botToken: TOKEN, ownerId: OWNER_ID, nowSeconds: NOW };
    for (const hash of ["abcd", "ab".repeat(80), "zz".repeat(32), ""]) {
      const broken = replaceHash(initData, hash);
      expect(() => verifyInitData(broken, options)).not.toThrow();
      expect(verifyInitData(broken, options)).toEqual({ ok: false, reason: "bad-signature" });
    }
    expect(() => verifyInitData("", options)).not.toThrow();
    expect(verifyInitData("", options)).toEqual({ ok: false, reason: "bad-signature" });
    expect(verifyInitData("auth_date=1&user=%7B%22id%22%3A42%7D", options)).toEqual({
      ok: false,
      reason: "bad-signature",
    });
  });

  it("checks the signature before auth_date", () => {
    const initData = signedInitData({ auth_date: "100", user: userJson(OWNER_ID) });
    const options = { botToken: TOKEN, ownerId: OWNER_ID, nowSeconds: NOW };
    expect(verifyInitData(replaceHash(initData, "abcd"), options)).toEqual({
      ok: false,
      reason: "bad-signature",
    });
    expect(verifyInitData(initData, options)).toEqual({ ok: false, reason: "expired" });
  });

  it("uses a one-day limit when max age is omitted", () => {
    expect(DEFAULT_INIT_DATA_MAX_AGE_SECONDS).toBe(86400);
    const atLimit = signedInitData({
      auth_date: String(NOW - 86400),
      user: userJson(OWNER_ID),
    });
    const pastLimit = signedInitData({
      auth_date: String(NOW - 86401),
      user: userJson(OWNER_ID),
    });
    const options = { botToken: TOKEN, ownerId: OWNER_ID, nowSeconds: NOW };
    expect(verifyInitData(atLimit, options)).toEqual({
      ok: true,
      userId: OWNER_ID,
      authDate: NOW - 86400,
    });
    expect(verifyInitData(pastLimit, options)).toEqual({ ok: false, reason: "expired" });
  });

  it("honours a caller-supplied max age", () => {
    const initData = signedInitData({ auth_date: String(NOW - 10), user: userJson(OWNER_ID) });
    const base = { botToken: TOKEN, ownerId: OWNER_ID, nowSeconds: NOW };
    expect(verifyInitData(initData, { ...base, maxAgeSeconds: 10 })).toEqual({
      ok: true,
      userId: OWNER_ID,
      authDate: NOW - 10,
    });
    expect(verifyInitData(initData, { ...base, maxAgeSeconds: 9 })).toEqual({
      ok: false,
      reason: "expired",
    });
  });

  it("accepts auth_date in the future", () => {
    const authDate = NOW + 30;
    const initData = signedInitData({ auth_date: String(authDate), user: userJson(OWNER_ID) });
    expect(verifyInitData(initData, { botToken: TOKEN, ownerId: OWNER_ID, nowSeconds: NOW })).toEqual({
      ok: true,
      userId: OWNER_ID,
      authDate,
    });
  });

  it("reads the current time when now is omitted", () => {
    const authDate = Math.floor(Date.now() / 1000);
    const initData = signedInitData({ auth_date: String(authDate), user: userJson(OWNER_ID) });
    expect(verifyInitData(initData, { botToken: TOKEN, ownerId: OWNER_ID })).toEqual({
      ok: true,
      userId: OWNER_ID,
      authDate,
    });
  });

  it("reports expiry before a mismatched user id", () => {
    const initData = signedInitData({ auth_date: "100", user: userJson(7) });
    expect(verifyInitData(initData, { botToken: TOKEN, ownerId: OWNER_ID, nowSeconds: NOW })).toEqual({
      ok: false,
      reason: "expired",
    });
  });

  it("rejects another user id after a valid signature", () => {
    const initData = signedInitData({ auth_date: String(NOW), user: userJson(7) });
    expect(verifyInitData(initData, { botToken: TOKEN, ownerId: OWNER_ID, nowSeconds: NOW })).toEqual({
      ok: false,
      reason: "wrong-user",
    });
  });

  it("rejects a signed payload that has no auth_date or no user", () => {
    const options = { botToken: TOKEN, ownerId: OWNER_ID, nowSeconds: NOW };
    expect(verifyInitData(signedInitData({ user: userJson(OWNER_ID) }), options)).toEqual({
      ok: false,
      reason: "malformed",
    });
    expect(verifyInitData(signedInitData({ auth_date: String(NOW) }), options)).toEqual({
      ok: false,
      reason: "malformed",
    });
  });

  it("rejects a signed payload whose auth_date or user cannot be used", () => {
    const options = { botToken: TOKEN, ownerId: OWNER_ID, nowSeconds: NOW };
    const cases = [
      { auth_date: `${NOW}.5`, user: userJson(OWNER_ID) },
      { auth_date: `0${NOW}`, user: userJson(OWNER_ID) },
      { auth_date: String(NOW), user: "not-json" },
      { auth_date: String(NOW), user: "[]" },
      { auth_date: String(NOW), user: "null" },
      { auth_date: String(NOW), user: JSON.stringify({ first_name: "Ann" }) },
      { auth_date: String(NOW), user: JSON.stringify({ id: String(OWNER_ID) }) },
      { auth_date: String(NOW), user: JSON.stringify({ id: 42.5 }) },
      { auth_date: String(NOW), user: JSON.stringify({ id: true }) },
    ];
    for (const fields of cases) {
      expect(verifyInitData(signedInitData(fields), options), JSON.stringify(fields)).toEqual({
        ok: false,
        reason: "malformed",
      });
    }
  });

  it("uses the token and owner id arguments rather than the environment", () => {
    const previousToken = process.env.TG_BOT_TOKEN;
    const previousOwner = process.env.TG_OWNER_ID;
    process.env.TG_BOT_TOKEN = "env-token";
    process.env.TG_OWNER_ID = "1";
    try {
      const initData = signedInitData({ auth_date: String(NOW), user: userJson(OWNER_ID) });
      expect(verifyInitData(initData, { botToken: TOKEN, ownerId: OWNER_ID, nowSeconds: NOW })).toEqual({
        ok: true,
        userId: OWNER_ID,
        authDate: NOW,
      });
    } finally {
      restoreEnv("TG_BOT_TOKEN", previousToken);
      restoreEnv("TG_OWNER_ID", previousOwner);
    }
  });
});

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
