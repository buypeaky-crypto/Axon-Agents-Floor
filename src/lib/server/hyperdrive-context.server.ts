import { AsyncLocalStorage } from "node:async_hooks";
import type { Client as PgClient } from "pg";

type HyperdriveRequestContext = {
  connectionString: string;
  client?: Promise<PgClient>;
};

const requestContext = new AsyncLocalStorage<HyperdriveRequestContext>();
let pgTypeParsersConfigured = false;

/** Run one Worker invocation with its own Hyperdrive connection context. */
export function withHyperdriveRequest<T>(connectionString: string, callback: () => T): T {
  const value = connectionString.trim();
  if (!value) throw new Error("Axon Cloudflare deployment is missing its HYPERDRIVE binding.");
  return requestContext.run({ connectionString: value }, callback);
}

/**
 * Hyperdrive owns the reusable origin pool. Each Worker invocation gets one
 * pg.Client and never shares a module-level Pool or explicitly ends the client.
 */
export async function getHyperdriveClient(): Promise<PgClient> {
  const context = requestContext.getStore();
  if (!context) throw new Error("A Hyperdrive database query ran outside its Worker request context.");

  context.client ??= (async () => {
    const { Client, types } = await import("pg");
    if (!pgTypeParsersConfigured) {
      types.setTypeParser(20, Number);
      types.setTypeParser(1082, (value: string) => value);
      types.setTypeParser(1186, (value: string) => value);
      pgTypeParsersConfigured = true;
    }
    const client = new Client({ connectionString: context.connectionString });
    await client.connect();
    return client;
  })().catch((error: unknown) => {
    context.client = undefined;
    throw error;
  });

  return context.client;
}

/**
 * Better Auth expects a Pool-like connect() interface. It receives the single
 * request-scoped client; release is a no-op because Hyperdrive owns pooling.
 */
export const hyperdrivePool = {
  async connect() {
    const client = await getHyperdriveClient();
    return Object.assign(client, { release: () => undefined });
  },
};
