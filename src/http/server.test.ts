import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createServer, listen, type CreateServerOptions } from "./server.js";

const apps: Array<Awaited<ReturnType<typeof createServer>>> = [];
const dirs: string[] = [];

const projectStaticRoot = fileURLToPath(new URL("../../webapp/dist", import.meta.url));

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function build(options?: CreateServerOptions) {
  const app = await createServer(options);
  apps.push(app);
  return app;
}

function makeStatic(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), "vk2tg-static-"));
  dirs.push(root);
  for (const [name, body] of Object.entries(files)) {
    const file = path.join(root, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, body);
  }
  return root;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once("error", reject);
    server.listen(0, "0.0.0.0", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close(() => reject(new Error("expected a TCP port")));
        return;
      }
      const { port } = address;
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(port);
      });
    });
  });
}

describe("GET /healthz", () => {
  it("answers ok without authorization", async () => {
    const app = await build({ staticRoot: path.join(tmpdir(), "vk2tg-absent-static") });

    const response = await app.inject({
      method: "GET",
      url: "/healthz",
      headers: { authorization: "tma forged" },
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).toBe("ok");
    expect(response.headers["content-type"]).toMatch(/^text\/plain/);
  });

  it("answers 503 degraded when the poll loop is stale", async () => {
    const app = await build({
      staticRoot: path.join(tmpdir(), "vk2tg-absent-static"),
      healthz: () => ({ ok: false, body: "degraded" }),
    });
    const response = await app.inject({ method: "GET", url: "/healthz" });
    expect(response.statusCode).toBe(503);
    expect(response.body).toBe("degraded");
  });

  it("does not accept other methods", async () => {
    const app = await build({ staticRoot: path.join(tmpdir(), "vk2tg-absent-static") });
    const response = await app.inject({ method: "POST", url: "/healthz" });
    expect(response.statusCode).not.toBe(200);
    expect(response.body).not.toBe("ok");
  });
});

describe("static webapp/dist", () => {
  it("does not mount static files when the directory is missing", async () => {
    const app = await build({ staticRoot: path.join(tmpdir(), "vk2tg-missing-dist") });
    const response = await app.inject({ method: "GET", url: "/index.html" });
    expect(response.statusCode).toBe(404);
    expect(app.printRoutes()).toContain("healthz");
    expect(app.printRoutes()).not.toContain("*");
  });

  it("ignores a static root that is not a directory", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "vk2tg-file-root-"));
    dirs.push(root);
    const file = path.join(root, "not-a-directory");
    writeFileSync(file, "nope");

    const app = await build({ staticRoot: file });
    const response = await app.inject({ method: "GET", url: "/" });
    expect(response.statusCode).toBe(404);
  });

  it("serves the directory from the site root", async () => {
    const staticRoot = makeStatic({
      "index.html": "<p>mini</p>",
      "assets/app.js": "console.log(1)",
    });
    const app = await build({ staticRoot });

    const index = await app.inject({ method: "GET", url: "/" });
    expect(index.statusCode).toBe(200);
    expect(index.body).toBe("<p>mini</p>");
    expect(index.headers["content-type"]).toMatch(/text\/html/);

    const deepLink = await app.inject({ method: "GET", url: "/?peer=42" });
    expect(deepLink.statusCode).toBe(200);
    expect(deepLink.body).toBe("<p>mini</p>");

    const asset = await app.inject({ method: "GET", url: "/assets/app.js" });
    expect(asset.statusCode).toBe(200);
    expect(asset.body).toBe("console.log(1)");

    const missing = await app.inject({ method: "GET", url: "/missing.txt" });
    expect(missing.statusCode).toBe(404);

    const api = await app.inject({ method: "GET", url: "/api/peers" });
    expect(api.statusCode).toBe(404);
    expect(api.body).not.toContain("mini");
  });

  it("serves project webapp/dist when that directory exists", async () => {
    expect(projectStaticRoot.endsWith(`${path.sep}webapp${path.sep}dist`)).toBe(true);
    expect(existsSync(projectStaticRoot)).toBe(false);
    const webappDir = path.dirname(projectStaticRoot);
    const webappExisted = existsSync(webappDir);
    mkdirSync(projectStaticRoot, { recursive: true });
    writeFileSync(path.join(projectStaticRoot, "index.html"), "from-project");
    try {
      const app = await build();
      const response = await app.inject({ method: "GET", url: "/" });
      expect(response.statusCode).toBe(200);
      expect(response.body).toBe("from-project");
    } finally {
      rmSync(projectStaticRoot, { recursive: true, force: true });
      if (!webappExisted) {
        rmSync(webappDir, { recursive: true, force: true });
      }
    }
  });
});

describe("route order", () => {
  it("registers /healthz and /api before static files", async () => {
    const staticRoot = makeStatic({
      healthz: "from-disk",
      "api/peers": "from-disk",
      "api/item/7": "from-disk",
      "index.html": "<p>mini</p>",
    });
    let routesBeforeStatic = "";

    const app = await build({
      staticRoot,
      registerApi(instance) {
        routesBeforeStatic = instance.printRoutes();
        instance.get("/api/peers", async () => ({ peers: [] }));
        instance.get<{ Params: { id: string } }>("/api/item/:id", async (request) => ({
          id: request.params.id,
        }));
      },
    });

    expect(routesBeforeStatic).toContain("healthz");
    expect(routesBeforeStatic).not.toContain("*");
    expect(app.printRoutes()).toContain("*");

    const health = await app.inject({ method: "GET", url: "/healthz" });
    expect(health.statusCode).toBe(200);
    expect(health.body).toBe("ok");

    const peers = await app.inject({ method: "GET", url: "/api/peers" });
    expect(peers.statusCode).toBe(200);
    expect(peers.json()).toEqual({ peers: [] });

    const peer = await app.inject({ method: "GET", url: "/api/item/7" });
    expect(peer.statusCode).toBe(200);
    expect(peer.json()).toEqual({ id: "7" });

    const index = await app.inject({ method: "GET", url: "/" });
    expect(index.body).toBe("<p>mini</p>");
  });

  it("fails closed when API registration throws", async () => {
    const staticRoot = makeStatic({ "index.html": "mini" });
    await expect(
      createServer({
        staticRoot,
        registerApi() {
          throw new Error("api failed");
        },
      }),
    ).rejects.toThrow("api failed");
  });
});

describe("listen", () => {
  it("binds 0.0.0.0 and the given port, ignoring PORT in the environment", async () => {
    const previous = process.env.PORT;
    process.env.PORT = "1";
    try {
      const port = await freePort();
      const app = await build({ staticRoot: path.join(tmpdir(), "vk2tg-listen-absent") });
      await listen(app, port);
      const address = app.server.address();
      expect(address).toMatchObject({ address: "0.0.0.0", port });

      const live = await fetch(`http://127.0.0.1:${port}/healthz`);
      expect(live.status).toBe(200);
      expect(await live.text()).toBe("ok");

      const response = await app.inject({ method: "GET", url: "/healthz" });
      expect(response.body).toBe("ok");
    } finally {
      if (previous === undefined) {
        delete process.env.PORT;
      } else {
        process.env.PORT = previous;
      }
    }
  });
});
