/**
 * Axon production Worker entrypoint.
 * Import the application only after DATABASE_URL is populated from the
 * dedicated Hyperdrive binding, before Better Auth and SQL initialize.
 */
type AxonEnv = {
  HYPERDRIVE: { connectionString: string };
  CRON_SECRET?: string;
  SCOUT_SECRET?: string;
};
type WorkerContext = {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
};
type TanStackHandler = {
  fetch(request: Request, env: AxonEnv, context: WorkerContext): Promise<Response>;
};

let handlerPromise: Promise<TanStackHandler> | undefined;

function bindDatabase(env: AxonEnv): void {
  const connectionString = env.HYPERDRIVE?.connectionString?.trim();
  if (!connectionString) throw new Error("Axon Hyperdrive binding is not configured.");
  const processLike = (globalThis as typeof globalThis & {
    process?: { env?: Record<string, string | undefined> };
  }).process;
  if (!processLike?.env) {
    throw new Error("Cloudflare Node.js compatibility must populate process.env.");
  }
  processLike.env.DATABASE_URL ||= connectionString;
}

async function getApplication(): Promise<TanStackHandler> {
  handlerPromise ??= import("@tanstack/react-start/server-entry")
    .then((module) => {
      const handler = module.default as TanStackHandler | undefined;
      if (!handler || typeof handler.fetch !== "function") {
        throw new Error("TanStack Start did not expose its Worker fetch handler.");
      }
      return handler;
    })
    .catch((error) => {
      handlerPromise = undefined;
      throw error;
    });
  return handlerPromise;
}

export default {
  async fetch(request: Request, env: AxonEnv, context: WorkerContext): Promise<Response> {
    bindDatabase(env);
    const app = await getApplication();
    return app.fetch(request, env, context);
  },

  async scheduled(
    controller: { cron: string },
    env: AxonEnv,
    context: WorkerContext,
  ): Promise<void> {
    bindDatabase(env);
    let path: string;
    let secret: string;
    if (controller.cron === "*/15 * * * *") {
      path = "/api/fleet/tick";
      secret = env.CRON_SECRET?.trim() || env.SCOUT_SECRET?.trim() || "";
    } else if (controller.cron === "0 */6 * * *") {
      path = "/api/scout/tick?worker=1";
      secret = env.SCOUT_SECRET?.trim() || env.CRON_SECRET?.trim() || "";
    } else {
      console.error("[axon cron] Ignoring an unrecognized schedule.");
      return;
    }
    if (!secret) {
      console.error("[axon cron] Required worker secret is not configured.");
      return;
    }
    const app = await getApplication();
    const request = new Request("https://axon.internal" + path, {
      method: "GET",
      headers: { authorization: "Bearer " + secret },
    });
    const response = await app.fetch(request, env, context);
    if (!response.ok) {
      console.error("[axon cron] Scheduled endpoint returned HTTP " + response.status + ".");
    }
  },
};
