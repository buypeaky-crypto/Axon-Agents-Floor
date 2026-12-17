import { createFileRoute } from "@tanstack/react-router";
import { bridgeHostAllowed, publicSigningKeys } from "@/lib/server/axon-sso.server";

export const Route = createFileRoute("/.well-known/axon-sso.jwks")({
  server: {
    handlers: {
      GET: ({ request }) => publicSigningKeys(request),
    },
  },
});
