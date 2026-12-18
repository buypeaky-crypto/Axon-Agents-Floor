# Axon Cloudflare Workers migration

Status: isolated migration branch; not deployed.

Base commit: `718d1d3be8f531fac534e49f0d0295d6cfdccc2f`

## Preserved production boundary

- The Vercel/Nitro `build` script remains the existing production path.
- The Cloudflare build has its own `build:cloudflare`, `preview:cloudflare`, and `deploy:cloudflare` scripts.
- No Vercel project, Git connection, environment variable, domain, DNS record, SSO setting, or production alias is changed by this branch.
- Cloudflare deployment must use the dedicated `axon-agents-floor` Worker. It must not reuse the Velmmotions Worker or its D1 database.
- Axon continues using its existing Neon PostgreSQL database. Cloudflare Hyperdrive is only the connection-pooling binding.
- Cloudflare builds do not run database migrations automatically. Migrations require a separately reviewed, one-time operation against Axon's Neon database.

## Runtime boundaries

- Worker variables and secrets are copied into server-only `process.env` before importing the TanStack server entry.
- The Hyperdrive connection string is mapped to the existing `DATABASE_URL` interface so Better Auth and Axon server modules select PostgreSQL rather than the in-memory PGLite fallback.
- The existing fleet and scout routes are invoked from Cloudflare Cron Triggers using the existing Bearer-secret contract.
- Local filesystem MCP, Playwright browser automation, and custom TCP/DNS-pinned egress are not assumed to work in Workers. They must remain disabled or receive a separately verified Workers-compatible implementation; never weaken their current restrictions to force a build.

## Release gates

1. Synchronize the lockfile and pass the existing GitHub CI suite.
2. Complete the Cloudflare SSR bundle, resolving unsupported Node-only imports without weakening tenant, auth, or MCP policy.
3. Provision a dedicated Hyperdrive configuration for Axon's existing Neon database and bind the production secrets.
4. Validate sign-in, session persistence, owner/customer data isolation, chat, fleet tick, scout tick, and rollback behavior on the Worker URL.
5. Measure CPU time and daily request/query usage against the Cloudflare Free-plan limits.
6. Only after all gates pass, plan a controlled custom-domain cutover. Keep Vercel production intact as rollback until that cutover is verified.
