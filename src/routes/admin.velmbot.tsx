import { createFileRoute, Link } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";
import { SiteShell } from "@/components/site-shell";
import { VelmBotChat } from "@/components/velmbot-chat";
import { Button } from "@/components/ui/button";

export const Route = createFileRoute("/admin/velmbot")({ component: OwnerVelmBotPage });

function OwnerVelmBotPage() {
  return (
    <SiteShell>
      <main className="mx-auto max-w-7xl px-4 py-8 sm:px-6 sm:py-12">
        <div className="mb-6 flex items-center justify-between gap-3">
          <div>
            <p className="text-xs uppercase tracking-[0.18em] text-muted-foreground">Owner workspace</p>
            <h1 className="mt-1 font-display text-3xl font-medium">VelmBot</h1>
          </div>
          <Button asChild size="sm" variant="secondary"><Link to="/admin"><ArrowLeft className="mr-2 size-4" />Dashboard</Link></Button>
        </div>
        <VelmBotChat surface="owner" />
      </main>
    </SiteShell>
  );
}
