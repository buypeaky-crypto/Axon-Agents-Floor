import { createFileRoute } from "@tanstack/react-router";
import { listVelmBotConversations, type VelmBotSurface } from "@/lib/server/velmbot.server";

export const Route = createFileRoute("/api/velmbot/conversations")({
  server: {
    handlers: {
      GET: ({ request }) => {
        const surface = new URL(request.url).searchParams.get("surface");
        if (surface !== "owner" && surface !== "customer") {
          return Response.json({ error: "Choose a supported chat surface." }, { status: 400 });
        }
        return listVelmBotConversations(request, surface as VelmBotSurface);
      },
    },
  },
});
