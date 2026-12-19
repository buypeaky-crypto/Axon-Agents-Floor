/**
 * Cloudflare builds must use Axon's PostgreSQL database through Hyperdrive.
 * PGlite is an in-memory local/preview fallback and is deliberately excluded
 * from the Worker bundle. Reaching this stub indicates a missing Hyperdrive
 * binding or an incorrect DATABASE_URL setup.
 */
export class PGlite {
  constructor() {
    throw new Error("PGlite is not available in the Cloudflare Worker runtime; configure Axon's Hyperdrive binding.");
  }
}
