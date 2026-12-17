import { createFileRoute } from "@tanstack/react-router";
import { exchangeAxonSso } from "@/lib/server/axon-sso.server";

export const Route = createFileRoute("/api/sso/axon/exchange")({
  server: {
    handlers: {
      POST: ({ request }) => exchangeAxonSso(request),
    },
  },
});
