import { statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyInstance } from "fastify";

export type RegisterApi = (app: FastifyInstance) => void | Promise<void>;

export type HealthzStatus = {
  /** When false, `/healthz` answers 503. */
  ok: boolean;
  body?: string;
};

export type CreateServerOptions = {
  /** Served at `/` when it is an existing directory. Defaults to project `webapp/dist`. */
  staticRoot?: string;
  /** Registers `/api` after `/healthz` and before static files. */
  registerApi?: RegisterApi;
  /**
   * Live poll status. Omit it to keep `/healthz` at 200 `ok`.
   * A stalled loop should return `{ ok: false, body: "degraded" }`.
   */
  healthz?: () => HealthzStatus;
};

const LISTEN_HOST = "0.0.0.0";

function defaultStaticRoot(): string {
  return fileURLToPath(new URL("../../webapp/dist", import.meta.url));
}

function isDirectory(dir: string): boolean {
  return statSync(dir, { throwIfNoEntry: false })?.isDirectory() === true;
}

/**
 * HTTP app for the bridge. Does not read the environment and does not listen.
 * `/healthz` and `/api` are registered before `webapp/dist`, so a file in that
 * directory cannot shadow them.
 */
export async function createServer(options: CreateServerOptions = {}): Promise<FastifyInstance> {
  const app = Fastify();

  try {
    app.get("/healthz", async (_request, reply) => {
      const status = options.healthz?.() ?? { ok: true, body: "ok" };
      const body = status.body ?? (status.ok ? "ok" : "degraded");
      if (!status.ok) return reply.code(503).type("text/plain").send(body);
      return reply.type("text/plain").send(body);
    });

    if (options.registerApi) {
      await options.registerApi(app);
    }

    const staticRoot = path.resolve(options.staticRoot ?? defaultStaticRoot());
    if (isDirectory(staticRoot)) {
      await app.register(fastifyStatic, {
        root: staticRoot,
        prefix: "/",
        wildcard: true,
      });
    }

    await app.ready();
    return app;
  } catch (error) {
    await app.close().catch(() => undefined);
    throw error;
  }
}

/** Listens on all IPv4 interfaces and the port chosen by the caller. */
export function listen(app: FastifyInstance, port: number): Promise<string> {
  return app.listen({ host: LISTEN_HOST, port });
}
