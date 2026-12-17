import { createFileRoute } from "@tanstack/react-router";
import { startAxonSso } from "@/lib/server/axon-sso.server";

export const Route = createFileRoute("/api/sso/axon/start")({
  server: {
    handlers: {
      GET: ({ request }) => startAxonSso(request),
    },
  },
});
