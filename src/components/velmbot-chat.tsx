import { useEffect, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { ArrowUp, MessageSquare, Plus, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useCurrentUserState } from "@/lib/auth/use-current-user";

type Surface = "owner" | "customer";
type ChatMessage = { id?: string; role: "user" | "assistant"; content: string };
type Conversation = { id: string; title: string; messageCount: number; updatedAt: string };

export function VelmBotChat({ surface }: { surface: Surface }) {
  const { user, isPending: sessionPending } = useCurrentUserState();
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState(false);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [error, setError] = useState("");
  const [remaining, setRemaining] = useState<number | null>(null);
  const scroller = useRef<HTMLDivElement>(null);

  async function loadConversations() {
    setLoadingHistory(true);
    setError("");
    try {
      const response = await fetch("/api/velmbot/conversations?surface=" + surface, {
        credentials: "same-origin",
        cache: "no-store",
      });
      const payload = await response.json() as { conversations?: Conversation[]; error?: string };
      if (!response.ok) throw new Error(payload.error || "Conversation history is unavailable.");
      setConversations(payload.conversations ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Conversation history is unavailable.");
    } finally {
      setLoadingHistory(false);
    }
  }

  async function openConversation(id: string) {
    setConversationId(id);
    setMessages([]);
    setError("");
    setLoadingHistory(true);
    try {
      const response = await fetch(
        "/api/velmbot/conversations?surface=" + surface + "&id=" + encodeURIComponent(id),
        { credentials: "same-origin", cache: "no-store" },
      );
      const payload = await response.json() as {
        messages?: ChatMessage[];
        error?: string;
      };
      if (!response.ok) throw new Error(payload.error || "Could not load this conversation.");
      setMessages(payload.messages ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load this conversation.");
    } finally {
      setLoadingHistory(false);
    }
  }

  function newConversation() {
    setConversationId(null);
    setMessages([]);
    setDraft("");
    setError("");
    setRemaining(null);
  }

  useEffect(() => {
    if (user) void loadConversations();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id, surface]);

  useEffect(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, pending]);

  async function send() {
    const text = draft.trim();
    if (!text || pending || !user) return;
    setDraft("");
    setError("");
    setPending(true);
    const optimistic: ChatMessage = { role: "user", content: text };
    setMessages((current) => [...current, optimistic]);

    try {
      const response = await fetch("/api/velmbot/chat", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ surface, conversationId, message: text }),
      });
      const payload = await response.json() as {
        conversationId?: string;
        reply?: string;
        error?: string;
        detail?: string;
        usage?: { remaining?: number };
      };
      if (!response.ok) {
        throw new Error([payload.error || "VelmBot could not answer.", payload.detail].filter(Boolean).join(" "));
      }
      if (!payload.conversationId || typeof payload.reply !== "string") {
        throw new Error("VelmBot returned an incomplete response.");
      }
      setConversationId(payload.conversationId);
      setMessages((current) => [...current, { role: "assistant", content: payload.reply! }]);
      setRemaining(payload.usage?.remaining ?? null);
      await loadConversations();
    } catch (err) {
      const message = err instanceof Error ? err.message : "VelmBot could not answer.";
      setError(message);
      setMessages((current) => current.filter((item) => item !== optimistic));
      setDraft(text);
    } finally {
      setPending(false);
    }
  }

  const title = surface === "owner" ? "VelmBot · Owner desk" : "VelmBot";
  const subtitle = surface === "owner"
    ? "Private company workspace · specialist coordination · owner policy"
    : "Your personal assistant · private chat history · customer-safe tools";

  if (sessionPending) {
    return <div className="grid min-h-[28rem] place-items-center text-sm text-muted-foreground">Checking your session…</div>;
  }

  if (!user) {
    const path = surface === "owner" ? "/admin/velmbot" : "/chat";
    return (
      <section className="mx-auto grid min-h-[28rem] max-w-xl content-center gap-4 rounded-2xl border border-border bg-card p-8 text-center">
        <MessageSquare className="mx-auto size-8 text-muted-foreground" />
        <h2 className="font-display text-2xl font-medium">Sign in to chat</h2>
        <p className="text-sm leading-relaxed text-muted-foreground">
          {surface === "owner"
            ? "The owner workspace requires your verified, allowlisted account."
            : "Your conversations are saved to your account and are never shared with other customers."}
        </p>
        <Button asChild className="mx-auto">
          <Link to="/login" search={{ redirect: path }}>Continue to sign in</Link>
        </Button>
      </section>
    );
  }

  return (
    <section className="grid min-h-[36rem] overflow-hidden rounded-2xl border border-border bg-card lg:grid-cols-[16rem_minmax(0,1fr)]">
      <aside className="flex max-h-64 flex-col border-b border-border bg-background/60 lg:max-h-none lg:border-r lg:border-b-0">
        <div className="flex items-center justify-between gap-2 border-b border-border p-4">
          <div>
            <p className="text-xs uppercase tracking-[0.16em] text-muted-foreground">Your desk</p>
            <p className="mt-1 text-sm font-medium">{surface === "owner" ? "Owner conversations" : "Your conversations"}</p>
          </div>
          <Button size="icon" variant="secondary" onClick={newConversation} aria-label="New conversation">
            <Plus className="size-4" />
          </Button>
        </div>
        <div className="flex-1 space-y-1 overflow-y-auto p-2">
          {loadingHistory && conversations.length === 0 ? (
            <p className="p-3 text-xs text-muted-foreground">Loading history…</p>
          ) : conversations.length === 0 ? (
            <p className="p-3 text-xs leading-relaxed text-muted-foreground">No conversations yet. Start a new one.</p>
          ) : conversations.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => void openConversation(item.id)}
              className={"w-full rounded-lg px-3 py-3 text-left transition-colors " +
                (conversationId === item.id ? "bg-secondary text-foreground" : "text-muted-foreground hover:bg-secondary/70 hover:text-foreground")}
            >
              <span className="block truncate text-sm font-medium">{item.title}</span>
              <span className="mt-1 block text-xs">{item.messageCount} messages</span>
            </button>
          ))}
        </div>
        <div className="hidden border-t border-border p-3 lg:block">
          <p className="text-xs leading-relaxed text-muted-foreground">
            {surface === "owner"
              ? "Owner tools are limited to explicit tenant policy grants."
              : "No owner tools, company memory, or other users' data are attached to this chat."}
          </p>
        </div>
      </aside>

      <div className="flex min-h-[36rem] min-w-0 flex-col">
        <header className="flex items-center justify-between gap-3 border-b border-border px-4 py-4 sm:px-6">
          <div className="min-w-0">
            <h2 className="truncate font-display text-xl font-medium">{title}</h2>
            <p className="mt-1 text-xs text-muted-foreground">{subtitle}</p>
          </div>
          <Button size="icon" variant="ghost" onClick={() => void loadConversations()} disabled={loadingHistory} aria-label="Refresh history">
            <RefreshCw className={"size-4 " + (loadingHistory ? "animate-spin" : "")} />
          </Button>
        </header>

        <div ref={scroller} className="flex-1 space-y-5 overflow-y-auto px-4 py-5 sm:px-6">
          {messages.length === 0 && !loadingHistory && (
            <div className="mx-auto grid max-w-lg gap-3 py-12 text-center">
              <div className="mx-auto grid size-12 place-items-center rounded-xl border border-border bg-background">
                <MessageSquare className="size-5 text-muted-foreground" />
              </div>
              <p className="font-display text-2xl font-medium">
                {surface === "owner" ? "What should we move forward?" : "How can I help today?"}
              </p>
              <p className="text-sm leading-relaxed text-muted-foreground">
                {surface === "owner"
                  ? "VelmBot can frame a decision, coordinate registered specialists and return a single brief. Tool access follows your owner tenant policy."
                  : "Ask a question, explain a problem or plan your next step. Your account's conversation history stays private."}
              </p>
            </div>
          )}
          {messages.map((message, index) => (
            <div key={message.id || index} className={"flex " + (message.role === "user" ? "justify-end" : "justify-start")}>
              <article className={"max-w-[92%] whitespace-pre-wrap rounded-2xl px-4 py-3 text-sm leading-relaxed sm:max-w-[82%] " +
                (message.role === "user" ? "bg-primary text-primary-foreground" : "border border-border bg-background text-foreground")}>
                {message.content}
              </article>
            </div>
          ))}
          {loadingHistory && messages.length === 0 && <p className="text-center text-sm text-muted-foreground">Loading conversation…</p>}
          {pending && <p className="text-sm text-muted-foreground">VelmBot is coordinating the response…</p>}
        </div>

        <footer className="border-t border-border p-3 sm:p-4">
          {error && <p role="alert" className="mb-3 rounded-lg border border-border bg-background px-3 py-2 text-sm text-destructive">{error}</p>}
          <form className="flex items-end gap-2" onSubmit={(event) => { event.preventDefault(); void send(); }}>
            <Textarea
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  void send();
                }
              }}
              rows={2}
              maxLength={1800}
              placeholder={surface === "owner" ? "Ask VelmBot to plan, investigate or coordinate…" : "Message VelmBot…"}
              className="min-h-12 resize-none"
              aria-label="Message VelmBot"
            />
            <Button type="submit" size="icon" className="size-12 shrink-0" disabled={pending || !draft.trim()}>
              <ArrowUp className="size-4" />
            </Button>
          </form>
          <div className="mt-2 flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>Enter to send · Shift+Enter for a new line</span>
            <span>{remaining === null ? (surface === "owner" ? "Owner limit: 300/day" : "Customer limit: 25/day") : remaining + " messages left today"}</span>
          </div>
        </footer>
      </div>
    </section>
  );
}
