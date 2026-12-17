import { createFileRoute } from "@tanstack/react-router";
import { finishAxonSso } from "@/lib/server/axon-sso.server";

export const Route = createFileRoute("/api/sso/axon/callback")({
  server: {
    handlers: {
      GET: ({ request }) => finishAxonSso(request),
    },
  },
});
