import { useEffect, useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { Activity, ArrowUpRight, Bot, Check, CircleAlert, Clock3, Database, MessageSquare, ShieldCheck, Users } from "lucide-react";
import { SiteShell } from "@/components/site-shell";
import { Button } from "@/components/ui/button";

type HostedResearchGrant = { enabled: boolean; resources: { hosts: string[] }; updatedAt: string } | null;
type HostedMemoryGrant = { agentId: string; agentName: string; role: string; searchEnabled: boolean; proposeEnabled: boolean };
type HostedAgentOption = { id: string; name: string; role: string };

export const Route = createFileRoute("/admin")({ component: AdminPage });

type Proposal = {
  id: string;
  agentSlug: string;
  kind: "skill" | "note";
  title: string;
  body: string;
  reason: string;
  status: string;
  createdAt: string;
};
type Overview = {
  summary: { users: number; conversations: number; messages: number; runs_24h: number };
  users: { id: string; name: string; email: string; emailVerified: boolean; createdAt: string }[];
  conversations: { id: string; title: string; surface: string; userEmail: string; messageCount: number; updatedAt: string }[];
  activity: { id: string; email: string; surface: string; status: string; routeMode: string; selectedAgents: string[]; modelCalls: number; model: string; createdAt: string; error: string }[];
  usage: { surface: string; requestsToday: number }[];
  memoryProposals: Proposal[];
  system: {
    database: string;
    authentication: {
      productionBrokerConfigured: boolean;
      stableSessionSecretConfigured: boolean;
      canonicalUrlConfigured: boolean;
      ownerAllowlistConfigured: boolean;
    };
    inference: { provider: string; model: string; configured: boolean; reason: string };
    ownerTenantConfigured: boolean;
    ownerToolCount: number;
    ownerTools: string[];
    hostedResearchGrant: HostedResearchGrant;\
    hostedMemoryGrants: HostedMemoryGrant[];\
    hostedAgentOptions: HostedAgentOption[];
  };
  owner: { email: string };
};

function AdminPage() {
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [action, setAction] = useState("");
  const [researchHosts, setResearchHosts] = useState("");
  const [researchEnabled, setResearchEnabled] = useState(false);
  const [researchSaving, setResearchSaving] = useState(false);
  const [researchFeedback, setResearchFeedback] = useState("");\
  const [memoryGrantValues, setMemoryGrantValues] = useState<Record<string, { search: boolean; propose: boolean }>>({});\
  const [memorySaving, setMemorySaving] = useState(false);\
  const [memoryFeedback, setMemoryFeedback] = useState("");

  async function load() {
    setLoading(true);
    setError("");
    try {
      const response = await fetch("/api/admin/overview", { credentials: "same-origin", cache: "no-store" });
      const payload = await response.json() as Overview & { error?: string };
      if (response.status === 401) {
        window.location.href = "/login?redirect=%2Fadmin";
        return;
      }
      if (!response.ok) throw new Error(payload.error || "Admin overview is unavailable.");
      setData(payload);
      setResearchHosts(payload.system.hostedResearchGrant?.resources.hosts.join("\n") ?? "");
      setResearchEnabled(payload.system.hostedResearchGrant?.enabled ?? false);
      setResearchFeedback("");
      setMemoryGrantValues(Object.fromEntries(payload.system.hostedMemoryGrants.map((grant) => [
        grant.agentId,
        { search: grant.searchEnabled, propose: grant.proposeEnabled },
      ])));
      setMemoryFeedback("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Admin overview is unavailable.");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void load(); }, []);

  async function saveResearchAccess() {
    setResearchSaving(true);
    setResearchFeedback("");
    try {
      const hosts = researchHosts
        .split(/[\s,]+/)
        .map((host) => host.trim())
        .filter(Boolean);
      const response = await fetch("/api/admin/overview", {
        method: "PUT",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "research", enabled: researchEnabled, hosts }),
      });
      const payload = await response.json() as { grant?: HostedResearchGrant; error?: string };
      if (!response.ok || !payload.grant) throw new Error(payload.error || "Research permissions could not be saved.");
      setResearchHosts(payload.grant.resources.hosts.join("\n"));
      setResearchEnabled(payload.grant.enabled);
      setResearchFeedback(payload.grant.enabled
        ? "Saved. Research Gyre can now use the approved public hosts on owner tasks."
        : "Saved. Hosted public research is disabled.");
    } catch (err) {
      setResearchFeedback(err instanceof Error ? err.message : "Research permissions could not be saved.");
    } finally {
      setResearchSaving(false);
    }
  }

  async function saveMemoryAccess() {
    if (!data) return;
    setMemorySaving(true);
    setMemoryFeedback("");
    try {
      const grants = data.system.hostedAgentOptions.map((agent) => ({
        agentId: agent.id,
        searchEnabled: memoryGrantValues[agent.id]?.search ?? false,
        proposeEnabled: memoryGrantValues[agent.id]?.propose ?? false,
      }));
      const response = await fetch("/api/admin/overview", {
        method: "PUT",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "memory", grants }),
      });
      const payload = await response.json() as { memoryGrants?: HostedMemoryGrant[]; error?: string };
      if (!response.ok || !payload.memoryGrants) throw new Error(payload.error || "Memory permissions could not be saved.");
      setMemoryGrantValues(Object.fromEntries(payload.memoryGrants.map((grant) => [
        grant.agentId,
        { search: grant.searchEnabled, propose: grant.proposeEnabled },
      ])));
      setMemoryFeedback("Saved. Only the selected agents have the listed owner-memory capabilities.");
    } catch (err) {
      setMemoryFeedback(err instanceof Error ? err.message : "Memory permissions could not be saved.");
    } finally {
      setMemorySaving(false);
    }
  }

  async function decide(proposal: Proposal, decision: "approve" | "reject") {
    const phrase = (decision === "approve" ? "APPROVE " : "REJECT ") + proposal.id;
    const confirmation = window.prompt("Type this exact confirmation to continue:\n\n" + phrase);
    if (confirmation === null) return;
    setAction(proposal.id);
    setError("");
    try {
      const response = await fetch("/api/memory/proposals", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ proposalId: proposal.id, decision, confirmation }),
      });
      const payload = await response.json() as { error?: string };
      if (!response.ok) throw new Error(payload.error || "Memory review failed.");
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Memory review failed.");
    } finally {
      setAction("");
    }
  }

  return (
    <SiteShell>
      <main className="mx-auto max-w-7xl px-4 py-10 sm:px-6 sm:py-14">
        <div className="flex flex-col gap-5 border-b border-border pb-8 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <p className="text-xs uppercase tracking-[0.18em] text-muted-foreground">Private control plane</p>
            <h1 className="mt-2 font-display text-4xl font-medium tracking-tight sm:text-5xl">Owner dashboard</h1>
            <p className="mt-2 max-w-2xl text-sm leading-relaxed text-muted-foreground">
              Users, conversations, agent activity, system readiness and memory review. Owner access is checked server-side on every request.
            </p>
            {data && <p className="mt-3 text-xs text-muted-foreground">Signed in as {data.owner.email}</p>}
          </div>
          <Button asChild>
            <Link to="/admin/velmbot">Open VelmBot <ArrowUpRight className="ml-2 size-4" /></Link>
          </Button>
        </div>

        {error && <div role="alert" className="mt-6 rounded-lg border border-border bg-card px-4 py-3 text-sm text-destructive">{error}</div>}

        {loading ? (
          <div className="py-16 text-sm text-muted-foreground">Loading the owner workspace…</div>
        ) : !data ? (
          <section className="mx-auto mt-10 max-w-xl rounded-2xl border border-border bg-card p-6">
            <CircleAlert className="size-6 text-muted-foreground" />
            <h2 className="mt-4 font-display text-2xl font-medium">Owner access is not ready</h2>
            <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{error || "The owner workspace is unavailable for this account."}</p>
            <p className="mt-4 text-sm text-muted-foreground">The deployment needs a verified owner email in AXON_OWNER_EMAILS. No account is promoted automatically.</p>
          </section>
        ) : (
          <>
            <section className="mt-8 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
              <Stat icon={<Users className="size-4" />} label="Registered users" value={data.summary.users} />
              <Stat icon={<MessageSquare className="size-4" />} label="Conversations" value={data.summary.conversations} />
              <Stat icon={<Bot className="size-4" />} label="Messages" value={data.summary.messages} />
              <Stat icon={<Activity className="size-4" />} label="Agent runs · 24h" value={data.summary.runs_24h} />
            </section>

            <section className="mt-8">
              <div className="mb-4 flex items-center justify-between gap-3">
                <div>
                  <h2 className="font-display text-2xl font-medium">System health</h2>
                  <p className="mt-1 text-sm text-muted-foreground">Presence checks only. Secret values are never displayed here.</p>
                </div>
                <Button variant="secondary" size="sm" onClick={() => void load()}>Refresh</Button>
              </div>
              <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                <StatusCard icon={<Database className="size-4" />} label="Database" ok={data.system.database === "connected"} detail={data.system.database} />
                <StatusCard icon={<ShieldCheck className="size-4" />} label="Production broker client" ok={data.system.authentication.productionBrokerConfigured} detail={data.system.authentication.productionBrokerConfigured ? "Client credentials present" : "GROK_AUTH_CLIENT_ID / GROK_AUTH_CLIENT_SECRET missing"} />
                <StatusCard icon={<ShieldCheck className="size-4" />} label="Session signing secret" ok={data.system.authentication.stableSessionSecretConfigured} detail={data.system.authentication.stableSessionSecretConfigured ? "Stable secret present" : "BETTER_AUTH_SECRET missing"} />
                <StatusCard icon={<ShieldCheck className="size-4" />} label="Canonical auth URL" ok={data.system.authentication.canonicalUrlConfigured} detail={data.system.authentication.canonicalUrlConfigured ? "Canonical URL matches" : "Set BETTER_AUTH_URL to https://axon.velmmotions.me"} />
                <StatusCard icon={<ShieldCheck className="size-4" />} label="Owner allowlist" ok={data.system.authentication.ownerAllowlistConfigured} detail={data.system.authentication.ownerAllowlistConfigured ? "Owner email allowlist present" : "AXON_OWNER_EMAILS missing"} />
                <StatusCard icon={<Bot className="size-4" />} label="Inference" ok={data.system.inference.configured} detail={data.system.inference.configured ? data.system.inference.provider + " · " + data.system.inference.model : data.system.inference.reason} />
                <StatusCard icon={<ShieldCheck className="size-4" />} label="Owner tools" ok={data.system.ownerToolCount > 0} detail={data.system.ownerTenantConfigured ? data.system.ownerToolCount + " tool grants loaded" : "No owner tenant configured"} />
              </div>
              <p className="mt-3 text-xs leading-relaxed text-muted-foreground">
                This project currently supports the OpenRouter Free route or local Ollama in the orchestrator. On Vercel, use OpenRouter Free with a server-side API key; local Ollama is not a hosted inference service.
              </p>
            </section>

            <section className="mt-10 rounded-2xl border border-border bg-card p-5 sm:p-6">
              <div>
                <h2 className="font-display text-2xl font-medium">Research Gyre · approved public sources</h2>
                <p className="mt-1 max-w-3xl text-sm leading-relaxed text-muted-foreground">
                  Allowlist exact HTTPS hostnames for the Research Gyre specialist on this owner account. One public page per worker run, read-only GET, pinned public DNS, bounded redirects, and a hashed audit record. No wildcard hosts, IP addresses, private destinations, shared credentials, or paid scraping providers.
                </p>
              </div>
              <label className="mt-5 block text-sm font-medium" htmlFor="research-hosts">Approved hostnames</label>
              <textarea
                id="research-hosts"
                value={researchHosts}
                onChange={(event) => setResearchHosts(event.target.value)}
                rows={3}
                placeholder={"docs.example.com\nwww.example.com"}
                className="mt-2 w-full rounded-lg border border-border bg-background px-3 py-2 font-mono text-sm outline-none focus:ring-2 focus:ring-ring"
              />
              <p className="mt-2 text-xs text-muted-foreground">Enter one hostname per line, without https://, paths, ports, or wildcards. Maximum 20 exact hosts.</p>
              <label className="mt-4 flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={researchEnabled}
                  onChange={(event) => setResearchEnabled(event.target.checked)}
                  className="size-4 accent-current"
                />
                Enable this grant for Research Gyre on owner tasks
              </label>
              <div className="mt-4 flex flex-wrap items-center gap-3">
                <Button disabled={researchSaving} onClick={() => void saveResearchAccess()}>
                  {researchSaving ? "Saving…" : "Save research permissions"}
                </Button>
                <span role="status" className="text-xs text-muted-foreground">{researchFeedback || (researchEnabled ? "Grant enabled" : "Default deny · no hosted research grant enabled")}</span>
              </div>
            </section>

            <section className="mt-6 rounded-2xl border border-border bg-card p-5 sm:p-6">
              <div>
                <h2 className="font-display text-2xl font-medium">Owner memory · agent permissions</h2>
                <p className="mt-1 max-w-3xl text-sm leading-relaxed text-muted-foreground">
                  Grant each specialist only the memory actions it needs. Search reads active owner-approved notes from this account only. Propose submits a note for manual owner review; it cannot change approved memory. All permissions start disabled, and customer tasks never receive these tools.
                </p>
              </div>
              <div className="mt-5 grid gap-2 lg:grid-cols-2">
                {data.system.hostedAgentOptions.map((agent) => (
                  <div key={agent.id} className="rounded-lg border border-border p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <p className="text-sm font-medium">{agent.name}</p>
                        <p className="text-xs text-muted-foreground">{agent.role}</p>
                      </div>
                      <code className="text-[11px] text-muted-foreground">{agent.id}</code>
                    </div>
                    <div className="mt-3 flex flex-wrap gap-x-5 gap-y-2">
                      <label className="flex items-center gap-2 text-xs">
                        <input
                          type="checkbox"
                          checked={memoryGrantValues[agent.id]?.search ?? false}
                          disabled={memorySaving}
                          onChange={(event) => setMemoryGrantValues((current) => ({
                            ...current,
                            [agent.id]: { search: event.target.checked, propose: current[agent.id]?.propose ?? false },
                          }))}
                          className="size-4 accent-current"
                        />
                        Search approved memory
                      </label>
                      <label className="flex items-center gap-2 text-xs">
                        <input
                          type="checkbox"
                          checked={memoryGrantValues[agent.id]?.propose ?? false}
                          disabled={memorySaving}
                          onChange={(event) => setMemoryGrantValues((current) => ({
                            ...current,
                            [agent.id]: { search: current[agent.id]?.search ?? false, propose: event.target.checked },
                          }))}
                          className="size-4 accent-current"
                        />
                        Propose memory for review
                      </label>
                    </div>
                  </div>
                ))}
              </div>
              <div className="mt-4 flex flex-wrap items-center gap-3">
                <Button disabled={memorySaving} onClick={() => void saveMemoryAccess()}>
                  {memorySaving ? "Saving…" : "Save agent memory permissions"}
                </Button>
                <span role="status" className="text-xs text-muted-foreground">{memoryFeedback || "Default deny · all hosted memory permissions are disabled"}</span>
              </div>
            </section>

            <section className="mt-10 grid gap-8 xl:grid-cols-[1.1fr_0.9fr]">
              <div>
                <h2 className="font-display text-2xl font-medium">Users</h2>
                <p className="mt-1 text-sm text-muted-foreground">Most recently created accounts.</p>
                <div className="mt-4 overflow-x-auto rounded-xl border border-border">
                  <table className="w-full min-w-[36rem] text-left text-sm">
                    <thead className="bg-background text-xs text-muted-foreground">
                      <tr><th className="px-4 py-3 font-medium">User</th><th className="px-4 py-3 font-medium">Email</th><th className="px-4 py-3 font-medium">Verification</th><th className="px-4 py-3 font-medium">Joined</th></tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {data.users.map((user) => (
                        <tr key={user.id}>
                          <td className="px-4 py-3">{user.name || "—"}</td>
                          <td className="px-4 py-3 text-muted-foreground">{user.email}</td>
                          <td className="px-4 py-3">{user.emailVerified ? <span className="text-foreground">Verified</span> : <span className="text-muted-foreground">Pending</span>}</td>
                          <td className="px-4 py-3 text-xs text-muted-foreground">{dateLabel(user.createdAt)}</td>
                        </tr>
                      ))}
                      {data.users.length === 0 && <tr><td colSpan={4} className="px-4 py-8 text-center text-muted-foreground">No accounts yet.</td></tr>}
                    </tbody>
                  </table>
                </div>
              </div>

              <div>
                <h2 className="font-display text-2xl font-medium">Usage today</h2>
                <p className="mt-1 text-sm text-muted-foreground">Customer and owner requests counted separately.</p>
                <div className="mt-4 grid gap-3 sm:grid-cols-2">
                  <UsageCard label="Customer requests" value={data.usage.find((item) => item.surface === "customer")?.requestsToday ?? 0} limit="25 per user / day" />
                  <UsageCard label="Owner requests" value={data.usage.find((item) => item.surface === "owner")?.requestsToday ?? 0} limit="300 per owner / day" />
                </div>
              </div>
            </section>

            <section className="mt-10">
              <div className="flex items-end justify-between gap-3">
                <div>
                  <h2 className="font-display text-2xl font-medium">Conversations</h2>
                  <p className="mt-1 text-sm text-muted-foreground">Metadata across both surfaces, visible only to the verified owner.</p>
                </div>
              </div>
              <div className="mt-4 overflow-x-auto rounded-xl border border-border">
                <table className="w-full min-w-[42rem] text-left text-sm">
                  <thead className="bg-background text-xs text-muted-foreground">
                    <tr><th className="px-4 py-3 font-medium">Conversation</th><th className="px-4 py-3 font-medium">Account</th><th className="px-4 py-3 font-medium">Surface</th><th className="px-4 py-3 font-medium">Messages</th><th className="px-4 py-3 font-medium">Updated</th></tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {data.conversations.map((item) => (
                      <tr key={item.id}>
                        <td className="max-w-[18rem] truncate px-4 py-3">{item.title}</td>
                        <td className="px-4 py-3 text-muted-foreground">{item.userEmail}</td>
                        <td className="px-4 py-3 capitalize">{item.surface}</td>
                        <td className="px-4 py-3 tabular-nums">{item.messageCount}</td>
                        <td className="px-4 py-3 text-xs text-muted-foreground">{dateLabel(item.updatedAt)}</td>
                      </tr>
                    ))}
                    {data.conversations.length === 0 && <tr><td colSpan={5} className="px-4 py-8 text-center text-muted-foreground">No VelmBot conversations yet.</td></tr>}
                  </tbody>
                </table>
              </div>
            </section>

            <section className="mt-10 grid gap-8 xl:grid-cols-[1fr_1fr]">
              <div>
                <h2 className="font-display text-2xl font-medium">Agent activity</h2>
                <p className="mt-1 text-sm text-muted-foreground">Recent VelmBot run summaries.</p>
                <div className="mt-4 space-y-2">
                  {data.activity.map((item) => (
                    <article key={item.id} className="rounded-xl border border-border bg-card p-4">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="text-sm font-medium">{item.email} · <span className="capitalize">{item.surface}</span></p>
                        <span className="text-xs text-muted-foreground">{item.status} · {item.modelCalls} model calls</span>
                      </div>
                      <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
                        {item.selectedAgents?.length ? item.selectedAgents.join(", ") : "No specialist list recorded"} · {item.model || "model not reported"} · {dateLabel(item.createdAt)}
                      </p>
                      {item.error && <p className="mt-2 text-xs text-destructive">{item.error}</p>}
                    </article>
                  ))}
                  {data.activity.length === 0 && <p className="rounded-xl border border-border p-5 text-sm text-muted-foreground">No activity recorded.</p>}
                </div>
              </div>

              <div>
                <h2 className="font-display text-2xl font-medium">Memory review</h2>
                <p className="mt-1 text-sm text-muted-foreground">Owner-approved memory only enters the agent context. Review pending proposals here.</p>
                <div className="mt-4 space-y-3">
                  {data.memoryProposals.map((proposal) => (
                    <article key={proposal.id} className="rounded-xl border border-border bg-card p-4">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="text-sm font-medium">{proposal.title}</p>
                        <span className="text-xs text-muted-foreground">{proposal.kind} · {proposal.status}</span>
                      </div>
                      <p className="mt-2 line-clamp-4 whitespace-pre-wrap text-sm text-muted-foreground">{proposal.body}</p>
                      <p className="mt-2 text-xs text-muted-foreground">{proposal.agentSlug} · {proposal.reason}</p>
                      {proposal.status === "pending-owner-review" && (
                        <div className="mt-4 flex flex-wrap gap-2">
                          <Button size="sm" disabled={Boolean(action)} onClick={() => void decide(proposal, "approve")}>Approve</Button>
                          <Button size="sm" variant="outline" disabled={Boolean(action)} onClick={() => void decide(proposal, "reject")}>Reject</Button>
                        </div>
                      )}
                    </article>
                  ))}
                  {data.memoryProposals.length === 0 && <p className="rounded-xl border border-border p-5 text-sm text-muted-foreground">No memory proposals yet.</p>}
                </div>
              </div>
            </section>

            <section className="mt-10 rounded-2xl border border-border bg-background p-5 sm:p-6">
              <div className="flex items-center gap-2">
                <Clock3 className="size-4 text-muted-foreground" />
                <h2 className="font-display text-xl font-medium">Owner settings checklist</h2>
              </div>
              <div className="mt-4 grid gap-2 text-sm sm:grid-cols-2">
                <Setting label="Grok broker client" ok={data.system.authentication.productionBrokerConfigured} />
                <Setting label="Better Auth signing secret" ok={data.system.authentication.stableSessionSecretConfigured} />
                <Setting label="Canonical Better Auth URL" ok={data.system.authentication.canonicalUrlConfigured} />
                <Setting label="Owner email allowlist" ok={data.system.authentication.ownerAllowlistConfigured} />
                <Setting label="Vercel inference provider" ok={data.system.inference.configured} />
                <Setting label="Owner tenant / MCP policy" ok={data.system.ownerTenantConfigured && data.system.ownerToolCount > 0} />
              </div>
              <p className="mt-4 text-xs leading-relaxed text-muted-foreground">
                Set credentials in Vercel Project Settings → Environment Variables. Only status is shown here; credential values are never returned to the browser.
              </p>
            </section>
          </>
        )}
      </main>
    </SiteShell>
  );
}

function Stat({ icon, label, value }: { icon: React.ReactNode; label: string; value: number }) {
  return (
    <div className="rounded-xl border border-border bg-card p-5">
      <div className="flex items-center justify-between text-muted-foreground">{icon}<span className="text-xs">{label}</span></div>
      <p className="mt-4 font-display text-3xl font-medium tabular-nums">{value.toLocaleString()}</p>
    </div>
  );
}
function StatusCard({ icon, label, ok, detail }: { icon: React.ReactNode; label: string; ok: boolean; detail: string }) {
  return (
    <article className="rounded-xl border border-border bg-card p-4">
      <div className="flex items-center justify-between gap-2">
        <p className="flex items-center gap-2 text-sm font-medium">{icon}{label}</p>
        {ok ? <Check className="size-4 text-foreground" /> : <CircleAlert className="size-4 text-muted-foreground" />}
      </div>
      <p className="mt-2 text-xs leading-relaxed text-muted-foreground">{detail}</p>
    </article>
  );
}
function UsageCard({ label, value, limit }: { label: string; value: number; limit: string }) {
  return <article className="rounded-xl border border-border bg-card p-4"><p className="text-xs text-muted-foreground">{label}</p><p className="mt-2 font-display text-3xl tabular-nums">{value.toLocaleString()}</p><p className="mt-1 text-xs text-muted-foreground">{limit}</p></article>;
}
function Setting({ label, ok }: { label: string; ok: boolean }) {
  return <p className="flex items-center gap-2"><span className={"size-1.5 rounded-full " + (ok ? "bg-foreground" : "bg-muted-foreground")} />{label}<span className="ml-auto text-xs text-muted-foreground">{ok ? "Ready" : "Needs setup"}</span></p>;
}
function dateLabel(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}
