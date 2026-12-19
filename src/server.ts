/**
 * Cloudflare Workers entrypoint for the Axon migration target.
 *
 * Load TanStack only after mapping Hyperdrive to the DATABASE_URL consumed by
 * the existing Neon/Better Auth integration. This keeps the Vercel/Nitro path
 * separate and unchanged.
 */
import { withHyperdriveRequest } from "./lib/server/hyperdrive-context.server";

type HyperdriveBinding = { connectionString: string };
type WorkerEnvironment = Record<string, unknown> & {
  HYPERDRIVE: HyperdriveBinding;
  CRON_SECRET?: string;
  SCOUT_SECRET?: string;
  AXON_NATIVE_SMOKE_TOKEN?: string;
};
type TanStackServer = { fetch(request: Request): Promise<Response> };
type ScheduledController = { cron: string };

let serverPromise: Promise<TanStackServer> | null = null;

function applyRuntimeEnvironment(env: WorkerEnvironment): void {
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") process.env[key] = value;
  }
  const connectionString = env.HYPERDRIVE?.connectionString?.trim();
  if (!connectionString) {
    throw new Error("Axon Cloudflare deployment is missing its HYPERDRIVE binding.");
  }
  // Neon remains Axon's database; Hyperdrive is only the connection pool.
  process.env.DATABASE_URL = connectionString;
  process.env.AXON_RUNTIME = "cloudflare";
}

async function getServer(env: WorkerEnvironment): Promise<TanStackServer> {
  if (!serverPromise) {
    applyRuntimeEnvironment(env);
    serverPromise = import("@tanstack/react-start/server-entry")
      .then((module) => module.default as unknown as TanStackServer)
      .catch((error) => {
        serverPromise = null;
        throw error;
      });
  }
  return serverPromise;
}

export default {
  async fetch(request: Request, env: WorkerEnvironment): Promise<Response> {
    const requestUrl = new URL(request.url);
    if (requestUrl.pathname === "/__axon_native_smoke") {
      const expected = env.AXON_NATIVE_SMOKE_TOKEN?.trim();
      const supplied = request.headers.get("authorization") === `Bearer ${expected}` ||
        requestUrl.searchParams.get("token") === expected;
      if (!expected || !supplied) {
        return Response.json({ error: "Not found." }, { status: 404 });
      }
      applyRuntimeEnvironment(env);
      const connectionString = env.HYPERDRIVE?.connectionString?.trim();
      if (!connectionString) {
        return Response.json({ error: "Hyperdrive binding unavailable." }, { status: 503 });
      }
      try {
        const result = await withHyperdriveRequest(connectionString, async () => {
          const { getSql } = await import("./lib/db");
          const sql = await getSql();
          return sql.query<{
            role: string;
            database: string;
            public_tables: number;
            agent_count: number;
          }>(
            "select current_user as role, current_database() as database, (select count(*)::int from pg_tables where schemaname='public') as public_tables, (select count(*)::int from agents) as agent_count",
          );
        });
        return Response.json({ ok: true, database: result[0] }, {
          headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
        });
      } catch (error) {
        const detail = error instanceof Error ? error.message : "Unknown database error.";
        console.error("[axon-native-smoke] database query failed:", detail);
        const safeDetail = detail
          .replace(/postgres(?:ql)?:\\/\\/[^\\s]+/gi, "[redacted database URL]")
          .replace(/password=[^\\s&]+/gi, "password=[redacted]")
          .slice(0, 180);
        return Response.json({
          ok: false,
          error: error instanceof Error ? error.name : "DatabaseError",
          detail: safeDetail,
        }, { status: 502, headers: { "Cache-Control": "no-store" } });
      }
    }
    const connectionString = env.HYPERDRIVE?.connectionString?.trim();
    if (!connectionString) throw new Error("Axon Cloudflare deployment is missing its HYPERDRIVE binding.");
    return withHyperdriveRequest(connectionString, async () => {
      const server = await getServer(env);
      return server.fetch(request);
    });
  },

  async scheduled(event: ScheduledController, env: WorkerEnvironment): Promise<void> {
    const connectionString = env.HYPERDRIVE?.connectionString?.trim();
    if (!connectionString) throw new Error("Axon Cloudflare deployment is missing its HYPERDRIVE binding.");
    const server = await withHyperdriveRequest(connectionString, async () => getServer(env));
    let path: string;
    let secret: string | undefined;

    if (event.cron === "*/15 * * * *") {
      path = "/api/fleet/tick";
      secret = env.CRON_SECRET || env.SCOUT_SECRET;
    } else if (event.cron === "0 */6 * * *") {
      path = "/api/scout/tick?worker=1";
      secret = env.SCOUT_SECRET || env.CRON_SECRET;
    } else {
      console.warn("[axon-cron] Ignoring unrecognized schedule:", event.cron);
      return;
    }

    if (!secret) {
      console.error("[axon-cron] Required worker secret is not configured.");
      return;
    }

    const request = new Request("https://axon.velmmotions.me" + path, {
      method: "GET",
      headers: { authorization: "Bearer " + secret },
    });
    const response = await withHyperdriveRequest(connectionString, async () => server.fetch(request));
    if (!response.ok) {
      console.error("[axon-cron] Worker route failed:", event.cron, response.status);
    }
    await response.body?.cancel();
  },
};
