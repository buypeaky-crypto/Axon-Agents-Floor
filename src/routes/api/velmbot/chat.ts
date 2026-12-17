import { createFileRoute } from "@tanstack/react-router";
import { sendVelmBotMessage } from "@/lib/server/velmbot.server";

export const maxDuration = 300;

export const Route = createFileRoute("/api/velmbot/chat")({
  server: {
    handlers: {
      POST: ({ request }) => sendVelmBotMessage(request),
    },
  },
});
