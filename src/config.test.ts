import process from "node:process";
import { describe, expect, it, vi } from "vitest";

import {
  ConfigError,
  DEFAULT_DATA_DIR,
  DEFAULT_INITDATA_MAX_AGE,
  DEFAULT_PORT,
  DEFAULT_VK_API_VERSION,
  DEFAULT_VK_USER_AGENT,
  loadConfig,
  readConfig,
} from "./config.js";

const TOKEN = "token-secret-value";
const COOKIES = "cookie-secret-value";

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
    });
    expect(DEFAULT_VK_API_VERSION).toBe("5.291");
    expect(DEFAULT_DATA_DIR).toBe("/data");
    expect(DEFAULT_INITDATA_MAX_AGE).toBe(86400);
    expect(DEFAULT_PORT).toBe(3000);
    expect(DEFAULT_VK_USER_AGENT).toContain("Chrome/");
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
    });
    expect(error.variables).toEqual([
      "TG_OWNER_ID",
      "PUBLIC_BASE_URL",
      "INITDATA_MAX_AGE",
      "PORT",
    ]);
    expect(error.message).not.toContain(TOKEN);
    expect(error.message).not.toContain(COOKIES);
    expect(error.message).not.toContain("3.14");
    expect(error.message).not.toContain("http://");
    expect(error.message).not.toContain("not-an-age");
    expect(error.message).not.toContain("not-a-port");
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
