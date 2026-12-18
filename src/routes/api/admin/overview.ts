import { createFileRoute } from "@tanstack/react-router";
import { getAdminOverview, updateAdminResearchGrant } from "@/lib/server/velmbot.server";

export const Route = createFileRoute("/api/admin/overview")({
  server: {
    handlers: {
      GET: ({ request }) => getAdminOverview(request),
      PUT: ({ request }) => updateAdminResearchGrant(request),
    },
  },
});
