import process from "node:process";
import { describe, expect, it, vi } from "vitest";

import {
  ConfigError,
  DEFAULT_DATA_DIR,
  DEFAULT_GIGACHAT_AUTH_URL,
  DEFAULT_GIGACHAT_BASE_URL,
  DEFAULT_GIGACHAT_MODEL,
  DEFAULT_GIGACHAT_SCOPE,
  DEFAULT_GIGACHAT_TIMEOUT_MS,
  DEFAULT_INITDATA_MAX_AGE,
  DEFAULT_MEDIA_RETENTION_DAYS,
  DEFAULT_PORT,
  DEFAULT_VK_API_VERSION,
  DEFAULT_VK_USER_AGENT,
  loadConfig,
  readConfig,
} from "./config.js";

const TOKEN = "token-secret-value";
const COOKIES = "cookie-secret-value";
const GIGA_TOKEN = "giga-opaque-key-91af";

function validEnv(
  overrides: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  return {
    TG_BOT_TOKEN: TOKEN,
    TG_OWNER_ID: "424242",
    VK_COOKIES: COOKIES,
    PUBLIC_BASE_URL: "https://bridge.example",
    DOMAIN: "bridge.example",
    ...overrides,
  };
}

function expectError(env: Record<string, string | undefined>): ConfigError {
  try {
    loadConfig(env);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    if (error instanceof ConfigError) {
      return error;
    }
  }
  throw new Error("expected ConfigError");
}

describe("loadConfig", () => {
  it("returns a typed config and fills defaults", () => {
    expect(loadConfig(validEnv())).toEqual({
      tgBotToken: TOKEN,
      tgOwnerId: 424242,
      vkCookies: COOKIES,
      publicBaseUrl: "https://bridge.example",
      domain: "bridge.example",
      vkApiVersion: DEFAULT_VK_API_VERSION,
      vkUserAgent: DEFAULT_VK_USER_AGENT,
      dataDir: DEFAULT_DATA_DIR,
      initDataMaxAge: DEFAULT_INITDATA_MAX_AGE,
      port: DEFAULT_PORT,
      gigachat: {
        token: "",
        enabled: false,
        model: DEFAULT_GIGACHAT_MODEL,
        baseUrl: DEFAULT_GIGACHAT_BASE_URL,
        authUrl: DEFAULT_GIGACHAT_AUTH_URL,
        scope: DEFAULT_GIGACHAT_SCOPE,
        timeoutMs: DEFAULT_GIGACHAT_TIMEOUT_MS,
      },
      mediaRetentionDays: DEFAULT_MEDIA_RETENTION_DAYS,
      mediaMaxTotalMb: null,
    });
    expect(DEFAULT_VK_API_VERSION).toBe("5.291");
    expect(DEFAULT_DATA_DIR).toBe("/data");
    expect(DEFAULT_INITDATA_MAX_AGE).toBe(86400);
    expect(DEFAULT_PORT).toBe(3000);
    expect(DEFAULT_VK_USER_AGENT).toContain("Chrome/");
    expect(DEFAULT_GIGACHAT_MODEL).toBe("GigaChat");
    expect(DEFAULT_GIGACHAT_BASE_URL).toBe("https://gigachat.devices.sberbank.ru/api/v1");
    expect(DEFAULT_GIGACHAT_AUTH_URL).toBe("https://ngw.devices.sberbank.ru:9443/api/v2/oauth");
    expect(DEFAULT_GIGACHAT_SCOPE).toBe("GIGACHAT_API_PERS");
    expect(DEFAULT_GIGACHAT_TIMEOUT_MS).toBe(60000);
    expect(DEFAULT_MEDIA_RETENTION_DAYS).toBe(14);
  });

  it("treats blank optional values as defaults and trims the rest", () => {
    const config = loadConfig(
      validEnv({
        TG_BOT_TOKEN: `  ${TOKEN}  `,
        TG_OWNER_ID: "  424242  ",
        VK_COOKIES: " remixsid=abc; p=def ",
        PUBLIC_BASE_URL: "  https://bridge.example  ",
        DOMAIN: "  Bridge.Example  ",
        VK_API_VERSION: "  ",
        VK_USER_AGENT: "",
        DATA_DIR: "   ",
        INITDATA_MAX_AGE: "",
        PORT: " ",
        GIGACHAT_TOKEN: `  ${GIGA_TOKEN}  `,
        GIGACHAT_MODEL: "  ",
        GIGACHAT_BASE_URL: "",
        GIGACHAT_AUTH_URL: "  ",
        GIGACHAT_SCOPE: "",
        GIGACHAT_TIMEOUT_MS: " ",
        MEDIA_RETENTION_DAYS: "",
        MEDIA_MAX_TOTAL_MB: "   ",
      }),
    );

    expect(config.tgBotToken).toBe(TOKEN);
    expect(config.tgOwnerId).toBe(424242);
    expect(config.vkCookies).toBe("remixsid=abc; p=def");
    expect(config.publicBaseUrl).toBe("https://bridge.example");
    expect(config.domain).toBe("bridge.example");
    expect(config.vkApiVersion).toBe(DEFAULT_VK_API_VERSION);
    expect(config.vkUserAgent).toBe(DEFAULT_VK_USER_AGENT);
    expect(config.dataDir).toBe(DEFAULT_DATA_DIR);
    expect(config.initDataMaxAge).toBe(DEFAULT_INITDATA_MAX_AGE);
    expect(config.port).toBe(DEFAULT_PORT);
    expect(config.gigachat).toEqual({
      token: GIGA_TOKEN,
      enabled: true,
      model: DEFAULT_GIGACHAT_MODEL,
      baseUrl: DEFAULT_GIGACHAT_BASE_URL,
      authUrl: DEFAULT_GIGACHAT_AUTH_URL,
      scope: DEFAULT_GIGACHAT_SCOPE,
      timeoutMs: DEFAULT_GIGACHAT_TIMEOUT_MS,
    });
    expect(config.mediaRetentionDays).toBe(DEFAULT_MEDIA_RETENTION_DAYS);
    expect(config.mediaMaxTotalMb).toBeNull();
  });

  it("keeps explicit optional values", () => {
    expect(
      loadConfig(
        validEnv({
          VK_API_VERSION: "5.199",
          VK_USER_AGENT: "CustomAgent/1",
          DATA_DIR: "/var/lib/bridge",
          INITDATA_MAX_AGE: "0",
          PORT: "8080",
          PUBLIC_BASE_URL: "https://bridge.example:8443",
          GIGACHAT_TOKEN: GIGA_TOKEN,
          GIGACHAT_MODEL: "GigaChat-2-Max",
          GIGACHAT_BASE_URL: "https://gigachat.example/api/v1",
          GIGACHAT_AUTH_URL: "https://auth.example/oauth",
          GIGACHAT_SCOPE: "  GIGACHAT_API_B2B  ",
          GIGACHAT_TIMEOUT_MS: "15000",
          MEDIA_RETENTION_DAYS: "  30  ",
          MEDIA_MAX_TOTAL_MB: "\n256\n",
        }),
      ),
    ).toMatchObject({
      vkApiVersion: "5.199",
      vkUserAgent: "CustomAgent/1",
      dataDir: "/var/lib/bridge",
      initDataMaxAge: 0,
      port: 8080,
      publicBaseUrl: "https://bridge.example:8443",
      domain: "bridge.example",
      gigachat: {
        token: GIGA_TOKEN,
        enabled: true,
        model: "GigaChat-2-Max",
        baseUrl: "https://gigachat.example/api/v1",
        authUrl: "https://auth.example/oauth",
        scope: "GIGACHAT_API_B2B",
        timeoutMs: 15000,
      },
      mediaRetentionDays: 30,
      mediaMaxTotalMb: 256,
    });
  });

  it("names every missing required variable and no values", () => {
    const error = expectError({});
    expect(error.variables).toEqual([
      "TG_BOT_TOKEN",
      "TG_OWNER_ID",
      "VK_COOKIES",
      "PUBLIC_BASE_URL",
      "DOMAIN",
    ]);
    expect(error.message).toBe(error.variables.join("\n"));
  });

  it("names a single missing variable", () => {
    expect(expectError(validEnv({ VK_COOKIES: "  " })).variables).toEqual(["VK_COOKIES"]);
  });

  it.each(["abc", "1.5", "1e2", "-3", "0", "01", "+7", "12abc", "9007199254740993"])(
    "rejects a non-integer owner id %j",
    (ownerId) => {
      const error = expectError(validEnv({ TG_OWNER_ID: ownerId }));
      expect(error.variables).toEqual(["TG_OWNER_ID"]);
      expect(error.message).toBe("TG_OWNER_ID");
      expect(error.message).not.toContain(TOKEN);
      expect(error.message).not.toContain(COOKIES);
      expect(error.message).not.toContain(ownerId);
    },
  );

  it.each([
    "http://bridge.example",
    "https://bridge.example/",
    "https://bridge.example/app",
    "https://bridge.example?peer=1",
    "https://bridge.example#chat",
    "https://user:pass@bridge.example",
    "HTTPS://bridge.example",
    "not-a-url",
  ])("rejects public base url %j", (publicBaseUrl) => {
    const error = expectError(validEnv({ PUBLIC_BASE_URL: publicBaseUrl }));
    expect(error.variables).toEqual(["PUBLIC_BASE_URL"]);
    expect(error.message).not.toContain(publicBaseUrl);
    expect(error.message).not.toContain(TOKEN);
    expect(error.message).not.toContain(COOKIES);
  });

  it("rejects a domain that is not the public host", () => {
    const error = expectError(validEnv({ DOMAIN: "other.example" }));
    expect(error.variables).toEqual(["DOMAIN"]);
    expect(error.message).toBe("DOMAIN");
    expect(error.message).not.toContain("other.example");
    expect(error.message).not.toContain(TOKEN);
  });

  it("rejects optional numbers that are not integers", () => {
    const error = expectError(
      validEnv({
        INITDATA_MAX_AGE: "not-an-age",
        PORT: "65536",
      }),
    );
    expect(error.variables).toEqual(["INITDATA_MAX_AGE", "PORT"]);
    expect(error.message).not.toContain("not-an-age");
    expect(error.message).not.toContain("65536");
  });

  it("lists every problem and never the secret values", () => {
    const error = expectError({
      TG_BOT_TOKEN: TOKEN,
      TG_OWNER_ID: "3.14",
      VK_COOKIES: COOKIES,
      PUBLIC_BASE_URL: "http://bridge.example",
      DOMAIN: "bridge.example",
      INITDATA_MAX_AGE: "not-an-age",
      PORT: "not-a-port",
      GIGACHAT_TOKEN: GIGA_TOKEN,
    });
    expect(error.variables).toEqual([
      "TG_OWNER_ID",
      "PUBLIC_BASE_URL",
      "INITDATA_MAX_AGE",
      "PORT",
    ]);
    expect(error.message).not.toContain(TOKEN);
    expect(error.message).not.toContain(COOKIES);
    expect(error.message).not.toContain(GIGA_TOKEN);
    expect(error.message).not.toContain("3.14");
    expect(error.message).not.toContain("http://");
    expect(error.message).not.toContain("not-an-age");
    expect(error.message).not.toContain("not-a-port");
  });

  it.each([undefined, "", "   ", "\t\n"])(
    "treats an empty GigaChat token as disabled (%j)",
    (token) => {
      const config = loadConfig(validEnv({ GIGACHAT_TOKEN: token }));
      expect(config.gigachat.enabled).toBe(false);
      expect(config.gigachat.token).toBe("");
      expect(config.gigachat.model).toBe("GigaChat");
      expect(config.gigachat.baseUrl).toBe("https://gigachat.devices.sberbank.ru/api/v1");
      expect(config.gigachat.authUrl).toBe("https://ngw.devices.sberbank.ru:9443/api/v2/oauth");
      expect(config.gigachat.scope).toBe("GIGACHAT_API_PERS");
      expect(config.gigachat.timeoutMs).toBe(60000);
    },
  );

  it("stores a set token and keeps it out of ConfigError text", () => {
    const config = loadConfig(validEnv({ GIGACHAT_TOKEN: GIGA_TOKEN }));
    expect(config.gigachat.token).toBe(GIGA_TOKEN);
    expect(config.gigachat.enabled).toBe(true);

    const error = expectError(
      validEnv({
        GIGACHAT_TOKEN: GIGA_TOKEN,
        TG_OWNER_ID: "nope",
      }),
    );
    expect(error.variables).toEqual(["TG_OWNER_ID"]);
    expect(error.message).toBe("TG_OWNER_ID");
    expect(error.message).not.toContain(GIGA_TOKEN);
    expect(String(error)).not.toContain(GIGA_TOKEN);
  });

  it.each(["1000", "180000", "60000"])("accepts GigaChat timeout %j", (timeout) => {
    expect(loadConfig(validEnv({ GIGACHAT_TIMEOUT_MS: timeout })).gigachat.timeoutMs).toBe(
      Number(timeout),
    );
  });

  it.each(["999", "180001", "0", "12.5", "abc", "1e3", "01000", "-5", "60000.0"])(
    "rejects GigaChat timeout %j",
    (timeout) => {
      const error = expectError(
        validEnv({
          GIGACHAT_TOKEN: GIGA_TOKEN,
          GIGACHAT_TIMEOUT_MS: timeout,
        }),
      );
      expect(error.variables).toEqual(["GIGACHAT_TIMEOUT_MS"]);
      expect(error.message).toBe("GIGACHAT_TIMEOUT_MS");
      expect(error.message).not.toContain(GIGA_TOKEN);
      expect(error.message).not.toContain(timeout);
    },
  );

  it.each([
    "https://gigachat.devices.sberbank.ru/api/v1",
    "https://api.giga.chat/v1",
    "https://gigachat.example",
  ])("accepts GigaChat base URL %j", (baseUrl) => {
    expect(loadConfig(validEnv({ GIGACHAT_BASE_URL: baseUrl })).gigachat.baseUrl).toBe(baseUrl);
  });

  it.each([
    "http://api.giga.chat",
    "http://api.giga.chat/v1",
    "https://api.giga.chat/",
    "https://api.giga.chat/v1/",
    "https://api.giga.chat?x=1",
    "https://api.giga.chat#frag",
    "https://user:secret@api.giga.chat",
    "HTTPS://api.giga.chat",
    "not-a-url",
  ])("rejects GigaChat base URL %j", (baseUrl) => {
    const error = expectError(
      validEnv({
        GIGACHAT_TOKEN: GIGA_TOKEN,
        GIGACHAT_BASE_URL: baseUrl,
      }),
    );
    expect(error.variables).toEqual(["GIGACHAT_BASE_URL"]);
    expect(error.message).toBe("GIGACHAT_BASE_URL");
    expect(error.message).not.toContain(GIGA_TOKEN);
    expect(error.message).not.toContain(baseUrl);
  });

  it.each(["0", "-1", "1.5", "14.0", "1e2", "abc", "014", "+14", "9007199254740993"])(
    "rejects MEDIA_RETENTION_DAYS %j without printing the value",
    (days) => {
      const error = expectError(validEnv({ MEDIA_RETENTION_DAYS: days, GIGACHAT_TOKEN: GIGA_TOKEN }));
      expect(error.variables).toEqual(["MEDIA_RETENTION_DAYS"]);
      expect(error.message).toBe("MEDIA_RETENTION_DAYS");
      expect(error.message).not.toContain(days);
      expect(error.message).not.toContain(GIGA_TOKEN);
      expect(error.message).not.toContain(TOKEN);
    },
  );

  it.each(["0", "-2", "1.5", "8.0", "1e2", "lots", "08", "+4", "9007199254740993"])(
    "rejects MEDIA_MAX_TOTAL_MB %j without printing the value",
    (cap) => {
      const error = expectError(validEnv({ MEDIA_MAX_TOTAL_MB: cap, GIGACHAT_TOKEN: GIGA_TOKEN }));
      expect(error.variables).toEqual(["MEDIA_MAX_TOTAL_MB"]);
      expect(error.message).toBe("MEDIA_MAX_TOTAL_MB");
      expect(error.message).not.toContain(cap);
      expect(error.message).not.toContain(GIGA_TOKEN);
    },
  );

  it("accepts the smallest positive media settings", () => {
    expect(
      loadConfig(validEnv({ MEDIA_RETENTION_DAYS: "1", MEDIA_MAX_TOTAL_MB: "1" })),
    ).toMatchObject({
      mediaRetentionDays: 1,
      mediaMaxTotalMb: 1,
    });
  });

  it("names both bad media settings and not the values or the token", () => {
    const error = expectError(
      validEnv({
        GIGACHAT_TOKEN: GIGA_TOKEN,
        MEDIA_RETENTION_DAYS: "fourteen",
        MEDIA_MAX_TOTAL_MB: "lots",
      }),
    );
    expect(error.variables).toEqual(["MEDIA_RETENTION_DAYS", "MEDIA_MAX_TOTAL_MB"]);
    expect(error.message).toBe("MEDIA_RETENTION_DAYS\nMEDIA_MAX_TOTAL_MB");
    expect(error.message).not.toContain("fourteen");
    expect(error.message).not.toContain("lots");
    expect(error.message).not.toContain(GIGA_TOKEN);
    expect(error.message).not.toContain(TOKEN);
  });

  it.each([
    "http://ngw.devices.sberbank.ru:9443/api/v2/oauth",
    "https://ngw.devices.sberbank.ru:9443/api/v2/oauth/",
    "https://ngw.devices.sberbank.ru:9443/api/v2/oauth?x=1",
    "not-a-url",
  ])("rejects GigaChat auth URL %j without printing it or the token", (authUrl) => {
    const error = expectError(
      validEnv({
        GIGACHAT_TOKEN: GIGA_TOKEN,
        GIGACHAT_AUTH_URL: authUrl,
      }),
    );
    expect(error.variables).toEqual(["GIGACHAT_AUTH_URL"]);
    expect(error.message).toBe("GIGACHAT_AUTH_URL");
    expect(error.message).not.toContain(GIGA_TOKEN);
    expect(error.message).not.toContain(authUrl);
    expect(error.message).not.toContain("ngw.devices");
  });

  it("names both bad GigaChat settings and not the token", () => {
    const error = expectError(
      validEnv({
        GIGACHAT_TOKEN: GIGA_TOKEN,
        GIGACHAT_BASE_URL: "http://api.giga.chat/v1",
        GIGACHAT_TIMEOUT_MS: "nope",
      }),
    );
    expect(error.variables).toEqual(["GIGACHAT_BASE_URL", "GIGACHAT_TIMEOUT_MS"]);
    expect(error.message).not.toContain(GIGA_TOKEN);
    expect(error.message).not.toContain("http://");
    expect(error.message).not.toContain("nope");
  });

  it("does not exit the process", () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((code?: string | number | null): never => {
      throw new Error(`exit:${String(code)}`);
    });
    try {
      expect(() => loadConfig({})).toThrow(ConfigError);
      expect(exit).not.toHaveBeenCalled();
    } finally {
      exit.mockRestore();
    }
  });
});

describe("readConfig", () => {
  it("prints only the variable names and exits 1", () => {
    const chunks: string[] = [];
    const write = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      chunks.push(String(chunk));
      return true;
    });
    const exit = vi.spyOn(process, "exit").mockImplementation((code?: string | number | null): never => {
      throw new Error(`exit:${String(code)}`);
    });
    try {
      expect(() =>
        readConfig({
          TG_BOT_TOKEN: TOKEN,
          TG_OWNER_ID: "nope",
          VK_COOKIES: COOKIES,
        }),
      ).toThrow("exit:1");
      const printed = chunks.join("");
      expect(printed).toBe("TG_OWNER_ID\nPUBLIC_BASE_URL\nDOMAIN\n");
      expect(printed).not.toContain(TOKEN);
      expect(printed).not.toContain(COOKIES);
      expect(printed).not.toContain("nope");
    } finally {
      write.mockRestore();
      exit.mockRestore();
    }
  });

  it("prints only MEDIA_RETENTION_DAYS and exits 1", () => {
    const chunks: string[] = [];
    const write = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      chunks.push(String(chunk));
      return true;
    });
    const exit = vi.spyOn(process, "exit").mockImplementation((code?: string | number | null): never => {
      throw new Error(`exit:${String(code)}`);
    });
    try {
      expect(() => readConfig(validEnv({ MEDIA_RETENTION_DAYS: "0" }))).toThrow("exit:1");
      const printed = chunks.join("");
      expect(printed).toBe("MEDIA_RETENTION_DAYS\n");
      expect(printed).not.toContain("0");
      expect(printed).not.toContain(TOKEN);
    } finally {
      write.mockRestore();
      exit.mockRestore();
    }
  });

  it("prints only MEDIA_MAX_TOTAL_MB and not the value", () => {
    const chunks: string[] = [];
    const write = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      chunks.push(String(chunk));
      return true;
    });
    const exit = vi.spyOn(process, "exit").mockImplementation((code?: string | number | null): never => {
      throw new Error(`exit:${String(code)}`);
    });
    try {
      expect(() => readConfig(validEnv({ MEDIA_MAX_TOTAL_MB: "-3" }))).toThrow("exit:1");
      const printed = chunks.join("");
      expect(printed).toBe("MEDIA_MAX_TOTAL_MB\n");
      expect(printed).not.toContain("-3");
      expect(printed).not.toContain(TOKEN);
    } finally {
      write.mockRestore();
      exit.mockRestore();
    }
  });

  it("prints only GIGACHAT_TIMEOUT_MS and not the token", () => {
    const chunks: string[] = [];
    const write = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      chunks.push(String(chunk));
      return true;
    });
    const exit = vi.spyOn(process, "exit").mockImplementation((code?: string | number | null): never => {
      throw new Error(`exit:${String(code)}`);
    });
    try {
      expect(() =>
        readConfig(
          validEnv({
            GIGACHAT_TOKEN: GIGA_TOKEN,
            GIGACHAT_TIMEOUT_MS: "50",
          }),
        ),
      ).toThrow("exit:1");
      const printed = chunks.join("");
      expect(printed).toBe("GIGACHAT_TIMEOUT_MS\n");
      expect(printed).not.toContain(GIGA_TOKEN);
      expect(printed).not.toContain("50");
    } finally {
      write.mockRestore();
      exit.mockRestore();
    }
  });

  it("returns config without printing or exiting", () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const exit = vi.spyOn(process, "exit").mockImplementation((code?: string | number | null): never => {
      throw new Error(`exit:${String(code)}`);
    });
    try {
      expect(readConfig(validEnv())).toEqual(loadConfig(validEnv()));
      expect(exit).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
    } finally {
      write.mockRestore();
      exit.mockRestore();
    }
  });
});
