import { createFileRoute } from "@tanstack/react-router";
import { SiteShell } from "@/components/site-shell";
import { VelmBotChat } from "@/components/velmbot-chat";

export const Route = createFileRoute("/chat")({ component: CustomerChatPage });

function CustomerChatPage() {
  return (
    <SiteShell>
      <main className="mx-auto max-w-7xl px-4 py-8 sm:px-6 sm:py-12">
        <div className="mb-6">
          <p className="text-xs uppercase tracking-[0.18em] text-muted-foreground">Personal assistant</p>
          <h1 className="mt-1 font-display text-3xl font-medium">Chat with VelmBot</h1>
          <p className="mt-2 max-w-2xl text-sm leading-relaxed text-muted-foreground">
            Your own private conversation space. Chat history belongs to your account; customer sessions cannot access owner tools or other customers' data.
          </p>
        </div>
        <VelmBotChat surface="customer" />
      </main>
    </SiteShell>
  );
}
