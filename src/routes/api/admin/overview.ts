import { createFileRoute } from "@tanstack/react-router";
import { getAdminOverview } from "@/lib/server/velmbot.server";

export const Route = createFileRoute("/api/admin/overview")({
  server: {
    handlers: {
      GET: ({ request }) => getAdminOverview(request),
    },
  },
});
