import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

type Yaml =
  | string
  | number
  | boolean
  | null
  | Yaml[]
  | { [key: string]: Yaml };

function readRepo(name: string): string {
  return readFileSync(path.join(root, name), "utf8");
}

function isRecord(value: Yaml): value is { [key: string]: Yaml } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseScalar(raw: string): Yaml {
  if (
    (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) ||
    (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2)
  ) {
    return raw.slice(1, -1);
  }
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (raw === "null" || raw === "~") return null;
  if (/^-?\d+$/.test(raw)) return Number(raw);
  return raw;
}

function meaningfulLines(source: string): { indent: number; text: string }[] {
  const lines: { indent: number; text: string }[] = [];
  for (const raw of source.split(/\r?\n/)) {
    if (!raw.trim() || raw.trimStart().startsWith("#")) continue;
    lines.push({ indent: raw.search(/\S/), text: raw.trim() });
  }
  return lines;
}

function parseYaml(source: string): { [key: string]: Yaml } {
  const lines = meaningfulLines(source);
  const rootDoc: { [key: string]: Yaml } = {};
  const stack: { indent: number; container: { [key: string]: Yaml } | Yaml[] }[] = [
    { indent: -1, container: rootDoc },
  ];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line) continue;
    while (stack.length > 1) {
      const top = stack[stack.length - 1];
      if (!top || line.indent > top.indent) break;
      stack.pop();
    }
    const parent = stack[stack.length - 1]?.container;
    if (!parent) throw new Error("empty yaml stack");

    if (line.text.startsWith("- ")) {
      if (!Array.isArray(parent)) throw new Error(`list item not in a list: ${line.text}`);
      parent.push(parseScalar(line.text.slice(2).trim()));
      continue;
    }

    const colon = line.text.indexOf(":");
    if (colon < 0) throw new Error(`expected key: ${line.text}`);
    if (Array.isArray(parent)) throw new Error(`key inside list: ${line.text}`);
    const key = line.text.slice(0, colon).trim();
    const rest = line.text.slice(colon + 1).trim();
    if (rest !== "") {
      parent[key] = parseScalar(rest);
      continue;
    }

    const next = lines[index + 1];
    if (next && next.indent > line.indent && next.text.startsWith("- ")) {
      const list: Yaml[] = [];
      parent[key] = list;
      stack.push({ indent: line.indent, container: list });
    } else {
      const map: { [key: string]: Yaml } = {};
      parent[key] = map;
      stack.push({ indent: line.indent, container: map });
    }
  }

  return rootDoc;
}

function service(doc: { [key: string]: Yaml }, name: string): { [key: string]: Yaml } {
  const services = doc.services;
  if (!isRecord(services)) throw new Error("compose has no services");
  const entry = services[name];
  if (!isRecord(entry)) throw new Error(`missing service ${name}`);
  return entry;
}

const ESCAPE = new Set([".", "+", "(", ")", "|", "{", "}", "$"]);

type Compiled =
  | { type: "exact"; pattern: string; exclusion: boolean }
  | { type: "prefix"; pattern: string; exclusion: boolean }
  | { type: "suffix"; pattern: string; exclusion: boolean }
  | { type: "regexp"; regexp: RegExp; exclusion: boolean };

function cleanPath(value: string): string {
  const parts: string[] = [];
  for (const part of value.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return parts.join("/");
}

function readIgnorePatterns(source: string): string[] {
  const patterns: string[] = [];
  for (const raw of source.split(/\r?\n/)) {
    if (raw.startsWith("#")) continue;
    let pattern = raw.trim();
    if (!pattern) continue;
    let invert = false;
    if (pattern.startsWith("!")) {
      invert = true;
      pattern = pattern.slice(1).trim();
    }
    if (pattern) pattern = cleanPath(pattern);
    patterns.push(invert ? `!${pattern}` : pattern);
  }
  return patterns;
}

function compilePattern(cleaned: string, exclusion: boolean): Compiled {
  let expression = "^";
  let matchType: "exact" | "prefix" | "suffix" | "regexp" = "exact";
  for (let index = 0; index < cleaned.length; index += 1) {
    const ch = cleaned[index] ?? "";
    if (ch === "*") {
      if (cleaned[index + 1] === "*") {
        const starAt = index;
        index += 1;
        if (cleaned[index + 1] === "/") index += 1;
        if (index + 1 >= cleaned.length) {
          if (matchType === "exact") matchType = "prefix";
          else {
            expression += ".*";
            matchType = "regexp";
          }
        } else {
          expression += "(?:.*/)?";
          matchType = "regexp";
        }
        if (starAt === 0) matchType = "suffix";
        continue;
      }
      expression += "[^/]*";
      matchType = "regexp";
      continue;
    }
    if (ch === "?") {
      expression += "[^/]";
      matchType = "regexp";
      continue;
    }
    if (ch === "\\") {
      const next = cleaned[index + 1];
      if (next !== undefined) {
        index += 1;
        expression += `\\${next}`;
        matchType = "regexp";
      } else {
        expression += "\\\\";
      }
      continue;
    }
    if (ch === "[" || ch === "]") {
      expression += ch;
      matchType = "regexp";
      continue;
    }
    expression += ESCAPE.has(ch) ? `\\${ch}` : ch;
  }

  if (matchType === "exact") return { type: "exact", pattern: cleaned, exclusion };
  if (matchType === "prefix") return { type: "prefix", pattern: cleaned, exclusion };
  if (matchType === "suffix") return { type: "suffix", pattern: cleaned, exclusion };
  return { type: "regexp", regexp: new RegExp(`${expression}$`), exclusion };
}

function compileIgnore(source: string): Compiled[] {
  return readIgnorePatterns(source).map((line) => {
    if (line.startsWith("!")) return compilePattern(line.slice(1), true);
    return compilePattern(line, false);
  });
}

function patternMatches(compiled: Compiled, file: string): boolean {
  if (compiled.type === "exact") return file === compiled.pattern;
  if (compiled.type === "prefix") return file.startsWith(compiled.pattern.slice(0, -2));
  if (compiled.type === "suffix") {
    const suffix = compiled.pattern.slice(2);
    if (suffix.length === 0) return true;
    if (file.endsWith(suffix)) return true;
    return suffix.startsWith("/") && file === suffix.slice(1);
  }
  return compiled.regexp.test(file);
}

function parentPrefixes(file: string): string[] {
  const parent = path.posix.dirname(file);
  if (parent === ".") return [];
  const parts = parent.split("/");
  const prefixes: string[] = [];
  for (let index = 0; index < parts.length; index += 1) {
    prefixes.push(parts.slice(0, index + 1).join("/"));
  }
  return prefixes;
}

function excludedByDockerignore(source: string, file: string): boolean {
  const cleaned = cleanPath(file);
  if (!cleaned || cleaned === ".") return false;
  const parents = parentPrefixes(cleaned);
  let matched = false;
  for (const pattern of compileIgnore(source)) {
    if (pattern.exclusion !== matched) continue;
    let match = patternMatches(pattern, cleaned);
    if (!match) {
      match = parents.some((prefix) => patternMatches(pattern, prefix));
    }
    if (match) matched = !pattern.exclusion;
  }
  return matched;
}

describe("yaml subset", () => {
  it("reads maps, lists, and quoted strings", () => {
    const doc = parseYaml(`
# comment
a:
  b:
    - "3000"
    - plain
  c: 1
`);
    expect(doc).toEqual({ a: { b: ["3000", "plain"], c: 1 } });
  });
});

describe("docker-compose.yml", () => {
  const doc = parseYaml(readRepo("docker-compose.yml"));
  const app = service(doc, "app");
  const caddy = service(doc, "caddy");

  it("runs one app replica with the sqlite volume and no published port", () => {
    const services = doc.services;
    if (!isRecord(services)) throw new Error("compose has no services");
    expect(Object.keys(services)).toEqual(["app", "caddy"]);
    expect(app.build).toBe(".");
    expect(app.env_file).toBe(".env");
    expect(app.environment).toEqual({ PORT: "3000", DATA_DIR: "/data" });
    expect(app.volumes).toEqual(["bridge-data:/data"]);
    expect(app.restart).toBe("unless-stopped");
    expect(app.healthcheck).toMatchObject({
      interval: "30s",
      timeout: "5s",
      retries: 3,
      start_period: "60s",
    });
    expect(app.expose).toEqual(["3000"]);
    expect(app.ports).toBeUndefined();
    expect(app.deploy).toEqual({ replicas: 1 });
    expect(doc.volumes).toMatchObject({ "bridge-data": {} });
  });

  it("publishes only caddy on 80 and 443 in front of the app", () => {
    expect(caddy.image).toBe("caddy:2");
    expect(caddy.restart).toBe("unless-stopped");
    expect(caddy.depends_on).toEqual(["app"]);
    expect(caddy.environment).toEqual({ DOMAIN: "${DOMAIN}" });
    expect(caddy.ports).toEqual(["80:80", "443:443"]);
    expect(caddy.volumes).toEqual([
      "./Caddyfile:/etc/caddy/Caddyfile:ro",
      "caddy-data:/data",
      "caddy-config:/config",
    ]);
    expect(doc.volumes).toMatchObject({ "caddy-data": {}, "caddy-config": {} });
  });
});

describe("Caddyfile", () => {
  it("serves one site and proxies to the app", () => {
    const caddyfile = readRepo("Caddyfile");
    expect(caddyfile).toContain("{$DOMAIN}");
    expect(caddyfile).toContain("reverse_proxy app:3000");
    const sites = caddyfile.replaceAll("{$DOMAIN}", "DOMAIN");
    expect(sites.split("{").length - 1).toBe(1);
    expect(sites.split("}").length - 1).toBe(1);
  });
});

describe("Dockerfile", () => {
  const dockerfile = readRepo("Dockerfile");

  it("builds native modules in a Node 22 multi-stage image", () => {
    expect(dockerfile.match(/^FROM node:22-bookworm-slim/gm)).toHaveLength(2);
    expect(dockerfile).toContain("python3 make g++");
    expect(dockerfile).toContain("npm ci");
    expect(dockerfile).toContain("npm run build");
    expect(dockerfile).toContain(
      "./node_modules/.bin/vite build --config webapp/vite.config.ts;",
    );
    expect(dockerfile).not.toMatch(/vite build\b[^\n]*--(?:root|outDir)\b/);
    const viteConfig = readRepo("webapp/vite.config.ts");
    expect(viteConfig).toContain('root: fileURLToPath(new URL(".", import.meta.url))');
    expect(viteConfig).toContain('outDir: "dist"');
    expect(dockerfile).toContain("npm prune --omit=dev");
    expect(dockerfile).toContain("COPY --from=build /export/dist ./dist");
    expect(dockerfile).toContain("COPY --from=build /export/node_modules ./node_modules");
    expect(dockerfile).toContain("COPY --from=build /export/webapp ./webapp");
    expect(dockerfile).toContain("mkdir -p /data");
    expect(dockerfile).toContain('CMD ["node", "dist/index.js"]');
    expect(dockerfile).toContain("HEALTHCHECK");
    expect(dockerfile).toContain("/healthz");
    expect(dockerfile).not.toMatch(/^\s*COPY\s+\.env\b/m);
  });
});

describe("dockerignore matching", () => {
  it("follows the documented temp rules", () => {
    const rules = "# comment\n*/temp*\n*/*/temp*\ntemp?\n";
    expect(excludedByDockerignore(rules, "somedir/temporary.txt")).toBe(true);
    expect(excludedByDockerignore(rules, "somedir/temp")).toBe(true);
    expect(excludedByDockerignore(rules, "temporary.txt")).toBe(false);
    expect(excludedByDockerignore(rules, "somedir/subdir/temporary.txt")).toBe(true);
    expect(excludedByDockerignore(rules, "tempa")).toBe(true);
    expect(excludedByDockerignore(rules, "tempb")).toBe(true);
    expect(excludedByDockerignore(rules, "temp")).toBe(false);
    expect(excludedByDockerignore(rules, "sub/tempa")).toBe(true);
    expect(excludedByDockerignore(rules, "sub/file.txt")).toBe(false);
    expect(excludedByDockerignore(rules, "a/b/c/temporary.txt")).toBe(false);
  });

  it("lets a later exception include a file", () => {
    const rules = "*.md\n!README.md\n";
    expect(excludedByDockerignore(rules, "notes.md")).toBe(true);
    expect(excludedByDockerignore(rules, "README.md")).toBe(false);
    expect(excludedByDockerignore(rules, "docs/notes.md")).toBe(false);
  });

  it("treats ** as any depth including the root", () => {
    const rules = "**/*.go\n";
    expect(excludedByDockerignore(rules, "main.go")).toBe(true);
    expect(excludedByDockerignore(rules, "src/a.go")).toBe(true);
    expect(excludedByDockerignore(rules, "src/a.ts")).toBe(false);
  });
});

describe("build context", () => {
  const ignore = readRepo(".dockerignore");

  it("leaves .env out and keeps the files the image build needs", () => {
    const present = [
      ".env",
      ".env.example",
      ".env.local",
      "nested/.env",
      "nested/.env.local",
      "package.json",
      "package-lock.json",
      "src/index.ts",
      "src/index.test.ts",
      "Dockerfile",
      "docker-compose.yml",
      "Caddyfile",
      "tsconfig.json",
      "tsconfig.build.json",
      "node_modules/better-sqlite3/package.json",
      "dist/index.js",
      "webapp/dist/index.html",
      "data/bridge.sqlite",
      ".git/config",
    ];
    const context = present.filter((file) => !excludedByDockerignore(ignore, file));

    expect(context).not.toContain(".env");
    expect(context).not.toContain(".env.local");
    expect(context).not.toContain("nested/.env");
    expect(context).not.toContain("nested/.env.local");
    expect(context).not.toContain("node_modules/better-sqlite3/package.json");
    expect(context).not.toContain("data/bridge.sqlite");
    expect(context).not.toContain(".git/config");
    expect(context).toEqual(
      expect.arrayContaining([
        ".env.example",
        "package.json",
        "package-lock.json",
        "src/index.ts",
        "Dockerfile",
        "tsconfig.json",
        "tsconfig.build.json",
      ]),
    );
  });
});
