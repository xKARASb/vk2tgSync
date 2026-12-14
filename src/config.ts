import process from "node:process";

export const DEFAULT_VK_API_VERSION = "5.291";
export const DEFAULT_DATA_DIR = "/data";
export const DEFAULT_INITDATA_MAX_AGE = 86400;
export const DEFAULT_PORT = 3000;
/**
 * Base chat model from the GigaChat OpenAPI text example.
 * The spec's other chat ids are Pro, Max, and Ultra. The tariff prices
 * `GigaChat` as Lite, the cheapest tier (same price as the `GigaChat-2` alias).
 */
export const DEFAULT_GIGACHAT_MODEL = "GigaChat";
/** API prefix. The client appends `/chat/completions`. */
export const DEFAULT_GIGACHAT_BASE_URL = "https://gigachat.devices.sberbank.ru/api/v1";
/** Token exchange. `ngw.devices.sberbank.ru` must stay in `NO_PROXY`. */
export const DEFAULT_GIGACHAT_AUTH_URL = "https://ngw.devices.sberbank.ru:9443/api/v2/oauth";
export const DEFAULT_GIGACHAT_SCOPE = "GIGACHAT_API_PERS";
export const DEFAULT_GIGACHAT_TIMEOUT_MS = 60000;
/** Days a stored attachment stays on disk when MEDIA_RETENTION_DAYS is empty. */
export const DEFAULT_MEDIA_RETENTION_DAYS = 14;

const MIN_GIGACHAT_TIMEOUT_MS = 1000;
const MAX_GIGACHAT_TIMEOUT_MS = 180000;

/** Chrome UA used when VK_USER_AGENT is empty. Kept stable so VK sees one client. */
export const DEFAULT_VK_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export type Env = Readonly<Record<string, string | undefined>>;

export type GigaChatConfig = {
  /** Authorization key. Empty disables summary. Never an access token. */
  token: string;
  enabled: boolean;
  model: string;
  /** HTTPS API prefix, path allowed, no trailing slash. */
  baseUrl: string;
  /** HTTPS token-exchange URL, path allowed, no trailing slash. */
  authUrl: string;
  scope: string;
  timeoutMs: number;
};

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
  gigachat: GigaChatConfig;
  /** Positive day count. Empty MEDIA_RETENTION_DAYS becomes 14. */
  mediaRetentionDays: number;
  /** Positive megabyte cap. Null when MEDIA_MAX_TOTAL_MB is empty: no size cap. */
  mediaMaxTotalMb: number | null;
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
  const gigachat = readGigaChat(env, problems);
  const mediaRetentionDays = readOptionalInt(
    env.MEDIA_RETENTION_DAYS,
    "MEDIA_RETENTION_DAYS",
    DEFAULT_MEDIA_RETENTION_DAYS,
    parsePositiveInteger,
    problems,
  );
  const mediaMaxTotalMb = readPositiveOrEmpty(env.MEDIA_MAX_TOTAL_MB, "MEDIA_MAX_TOTAL_MB", problems);

  if (
    problems.length > 0 ||
    tgBotToken === undefined ||
    tgOwnerId === undefined ||
    vkCookies === undefined ||
    publicBase === undefined ||
    domain === undefined ||
    initDataMaxAge === undefined ||
    port === undefined ||
    gigachat === undefined ||
    mediaRetentionDays === undefined ||
    mediaMaxTotalMb === undefined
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
    gigachat,
    mediaRetentionDays,
    mediaMaxTotalMb,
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

function readGigaChat(env: Env, problems: string[]): GigaChatConfig | undefined {
  // Empty token disables summary. The value is an authorization key and is never copied into errors.
  const token = optionalString(env.GIGACHAT_TOKEN) ?? "";
  const model = optionalString(env.GIGACHAT_MODEL) ?? DEFAULT_GIGACHAT_MODEL;
  const baseUrl = readHttpsSetting(
    env.GIGACHAT_BASE_URL,
    "GIGACHAT_BASE_URL",
    DEFAULT_GIGACHAT_BASE_URL,
    problems,
  );
  const authUrl = readHttpsSetting(
    env.GIGACHAT_AUTH_URL,
    "GIGACHAT_AUTH_URL",
    DEFAULT_GIGACHAT_AUTH_URL,
    problems,
  );
  const scope = optionalString(env.GIGACHAT_SCOPE) ?? DEFAULT_GIGACHAT_SCOPE;
  const timeoutMs = readOptionalInt(
    env.GIGACHAT_TIMEOUT_MS,
    "GIGACHAT_TIMEOUT_MS",
    DEFAULT_GIGACHAT_TIMEOUT_MS,
    parseGigaChatTimeout,
    problems,
  );
  if (baseUrl === undefined || authUrl === undefined || timeoutMs === undefined) {
    return undefined;
  }
  return {
    token,
    enabled: token !== "",
    model,
    baseUrl,
    authUrl,
    scope,
    timeoutMs,
  };
}

function readHttpsSetting(
  raw: string | undefined,
  name: string,
  fallback: string,
  problems: string[],
): string | undefined {
  const value = optionalString(raw);
  if (value === undefined) return fallback;
  const parsed = parseHttpsUrl(value);
  if (parsed === undefined) {
    problems.push(name);
    return undefined;
  }
  return parsed;
}

/** Empty means no cap (null). A present value must be an integer greater than zero. */
function readPositiveOrEmpty(
  raw: string | undefined,
  name: string,
  problems: string[],
): number | null | undefined {
  const value = optionalString(raw);
  if (value === undefined) return null;
  const parsed = parsePositiveInteger(value);
  if (parsed === undefined) {
    problems.push(name);
    return undefined;
  }
  return parsed;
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

function parsePositiveInteger(value: string): number | undefined {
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

function parseGigaChatTimeout(value: string): number | undefined {
  const parsed = parseNonNegativeInteger(value);
  if (
    parsed === undefined ||
    parsed < MIN_GIGACHAT_TIMEOUT_MS ||
    parsed > MAX_GIGACHAT_TIMEOUT_MS
  ) {
    return undefined;
  }
  return parsed;
}

/** HTTPS URL with an optional path. No query, hash, userinfo, or trailing slash. */
function parseHttpsUrl(value: string): string | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return undefined;
  if (url.search !== "" || url.hash !== "" || url.hostname === "") return undefined;
  if (value.endsWith("/")) return undefined;
  const path = url.pathname === "/" ? "" : url.pathname;
  if (`${url.origin}${path}` !== value) return undefined;
  return value;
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
