import process from "node:process";

export const DEFAULT_VK_API_VERSION = "5.291";
export const DEFAULT_DATA_DIR = "/data";
export const DEFAULT_INITDATA_MAX_AGE = 86400;
export const DEFAULT_PORT = 3000;

/** Chrome UA used when VK_USER_AGENT is empty. Kept stable so VK sees one client. */
export const DEFAULT_VK_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export type Env = Readonly<Record<string, string | undefined>>;

export type Config = {
  tgBotToken: string;
  tgOwnerId: number;
  vkCookies: string;
  publicBaseUrl: string;
  domain: string;
  vkApiVersion: string;
  vkUserAgent: string;
  dataDir: string;
  initDataMaxAge: number;
  port: number;
};

export class ConfigError extends Error {
  readonly variables: readonly string[];

  constructor(variables: readonly string[]) {
    super(variables.join("\n"));
    this.name = "ConfigError";
    this.variables = Object.freeze([...variables]);
  }
}

type PublicBaseUrl = {
  origin: string;
  hostname: string;
};

export function loadConfig(env: Env): Config {
  const problems: string[] = [];
  const tgBotToken = readRequired(env.TG_BOT_TOKEN, "TG_BOT_TOKEN", problems);
  const tgOwnerId = readOwnerId(env.TG_OWNER_ID, problems);
  const vkCookies = readRequired(env.VK_COOKIES, "VK_COOKIES", problems);
  const publicBase = readPublicBaseUrl(env.PUBLIC_BASE_URL, problems);
  const domain = readDomain(env.DOMAIN, publicBase, problems);
  const vkApiVersion = optionalString(env.VK_API_VERSION) ?? DEFAULT_VK_API_VERSION;
  const vkUserAgent = optionalString(env.VK_USER_AGENT) ?? DEFAULT_VK_USER_AGENT;
  const dataDir = optionalString(env.DATA_DIR) ?? DEFAULT_DATA_DIR;
  const initDataMaxAge = readOptionalInt(
    env.INITDATA_MAX_AGE,
    "INITDATA_MAX_AGE",
    DEFAULT_INITDATA_MAX_AGE,
    parseNonNegativeInteger,
    problems,
  );
  const port = readOptionalInt(env.PORT, "PORT", DEFAULT_PORT, parsePort, problems);

  if (
    problems.length > 0 ||
    tgBotToken === undefined ||
    tgOwnerId === undefined ||
    vkCookies === undefined ||
    publicBase === undefined ||
    domain === undefined ||
    initDataMaxAge === undefined ||
    port === undefined
  ) {
    throw new ConfigError(problems);
  }

  return {
    tgBotToken,
    tgOwnerId,
    vkCookies,
    publicBaseUrl: publicBase.origin,
    domain,
    vkApiVersion,
    vkUserAgent,
    dataDir,
    initDataMaxAge,
    port,
  };
}

/** Read env. On a bad config, print only the variable names and exit 1. */
export function readConfig(env: Env = process.env): Config {
  try {
    return loadConfig(env);
  } catch (error) {
    if (!(error instanceof ConfigError)) {
      throw error;
    }
    process.stderr.write(`${error.variables.join("\n")}\n`);
    process.exit(1);
  }
}

function readRequired(
  raw: string | undefined,
  name: string,
  problems: string[],
): string | undefined {
  const value = optionalString(raw);
  if (value === undefined) {
    problems.push(name);
    return undefined;
  }
  return value;
}

function readOwnerId(raw: string | undefined, problems: string[]): number | undefined {
  const value = optionalString(raw);
  if (value === undefined) {
    problems.push("TG_OWNER_ID");
    return undefined;
  }
  const ownerId = parseOwnerId(value);
  if (ownerId === undefined) {
    problems.push("TG_OWNER_ID");
    return undefined;
  }
  return ownerId;
}

function readPublicBaseUrl(
  raw: string | undefined,
  problems: string[],
): PublicBaseUrl | undefined {
  const value = optionalString(raw);
  if (value === undefined) {
    problems.push("PUBLIC_BASE_URL");
    return undefined;
  }
  const parsed = parsePublicBaseUrl(value);
  if (parsed === undefined) {
    problems.push("PUBLIC_BASE_URL");
    return undefined;
  }
  return parsed;
}

function readDomain(
  raw: string | undefined,
  base: PublicBaseUrl | undefined,
  problems: string[],
): string | undefined {
  const value = optionalString(raw);
  if (value === undefined) {
    problems.push("DOMAIN");
    return undefined;
  }
  if (base !== undefined && value.toLowerCase() !== base.hostname) {
    problems.push("DOMAIN");
    return undefined;
  }
  return base === undefined ? value : base.hostname;
}

function readOptionalInt(
  raw: string | undefined,
  name: string,
  fallback: number,
  parse: (value: string) => number | undefined,
  problems: string[],
): number | undefined {
  const value = optionalString(raw);
  if (value === undefined) {
    return fallback;
  }
  const parsed = parse(value);
  if (parsed === undefined) {
    problems.push(name);
    return undefined;
  }
  return parsed;
}

function optionalString(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function parseOwnerId(value: string): number | undefined {
  if (!/^[1-9]\d*$/.test(value)) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function parseNonNegativeInteger(value: string): number | undefined {
  if (!/^(?:0|[1-9]\d*)$/.test(value)) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function parsePort(value: string): number | undefined {
  const parsed = parseNonNegativeInteger(value);
  if (parsed === undefined || parsed > 65535) {
    return undefined;
  }
  return parsed;
}

function parsePublicBaseUrl(value: string): PublicBaseUrl | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || url.origin !== value || url.hostname === "") {
    return undefined;
  }
  return { origin: url.origin, hostname: url.hostname };
}
