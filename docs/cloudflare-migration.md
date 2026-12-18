# Axon Cloudflare Worker migration

This migration target is separate from the existing Vercel projects and from the AgentFloor and Velmmotions applications.

## Data and identity boundaries

- The Worker uses a dedicated Cloudflare Hyperdrive binding to Axon's existing Neon PostgreSQL database.
- It does not bind to or migrate data into Velmmotions' D1 database.
- The existing Better Auth, Google/X AgentFloor bridge, tenant isolation, and owner/customer boundaries remain in Axon's codebase.
- The application imports only after the Hyperdrive connection string is copied into the Worker isolate, so Better Auth and the SQL module initialize against the right database.
- Filesystem-backed local MCP and Playwright browser tools are not loaded by the Cloudflare Worker. Hosted, SQL-backed owner grants remain separate.

## Scheduled fleet jobs

The Worker has two scheduled triggers matching the existing Vercel schedules:
- */15 * * * * -> /api/fleet/tick
- 0 */6 * * * -> /api/scout/tick?worker=1

Both call the existing authenticated routes using CRON_SECRET / SCOUT_SECRET; no unauthenticated scheduler endpoint is introduced.

## Required Cloudflare setup before a build

1. Create a dedicated Hyperdrive configuration for Axon's existing Neon PostgreSQL database. Do not use velmmotions-prod.
2. Set AXON_HYPERDRIVE_ID in the local build environment to that Hyperdrive resource ID.
3. Configure Worker secrets/variables for the existing auth bridge and free inference settings, including BETTER_AUTH_SECRET, BETTER_AUTH_URL, GROK_AUTH_ISSUER, GROK_AUTH_CLIENT_ID, GROK_AUTH_CLIENT_SECRET, AXON_SSO_BRIDGE_SECRET (when used), AXON_OWNER_EMAILS, AXON_OWNER_TENANT_ID, OPENROUTER_API_KEY, AXON_MODEL_PROVIDER, AXON_OPENROUTER_MODEL, and CRON_SECRET (plus SCOUT_SECRET if kept separate).
4. Build and test on the Worker's workers.dev address before assigning any custom domain.

Do not point axon.velmmotions.me at Cloudflare until the Worker passes authentication, database, owner/customer authorization, API-route, fleet, scout, and inference tests. Keep the existing Vercel production deployment available as rollback until then.

## Public research egress

The Cloudflare hosted-research adapter keeps exact owner-approved hostnames, credential-free HTTPS-only URLs, read-only GET requests, response-size/time limits, and manual redirects that are revalidated against the same allowlist. Cloudflare's deployed Worker fetch layer blocks requests to private, loopback, link-local, and internal Cloudflare addresses, including hostnames resolving to those ranges. The existing Node runtime retains its stricter pinned-DNS implementation.
