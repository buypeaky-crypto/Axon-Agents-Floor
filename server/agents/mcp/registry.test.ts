import assert from "node:assert/strict";
import test from "node:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { approveMemoryProposal } from "../memory/store.ts";
import {
  TenantMcpToolRuntime,
  createEmptyTenantPolicy,
  loadLocalTenantToolPolicy,
  tenantStorageKey,
  toOpenAIToolDefinitions,
  type TenantToolPolicy,
} from "./registry.ts";

const tenantId = "tenant-alpha";
const agentId = "code-meridian";
const context = { tenantId, agentId, runId: "registry_test_01" };

function setup(
  policy: TenantToolPolicy,
  options: {
    browserResearch?: (urls: string[]) => Promise<string>;
    browserInteraction?: (request: import("../browser-actions.ts").ScopedBrowserActionRequest) => Promise<unknown>;
    browserPublicUrlCheck?: (url: string) => Promise<boolean>;
    githubReadFile?: (tenantId: string, repository: string, path: string, ref?: string) => Promise<unknown>;
    firecrawlEnabled?: () => boolean;
    firecrawlScrape?: (url: string, allowedHosts: string[]) => Promise<unknown>;
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "axon-mcp-tools-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(join(workspaceRoot, "src"), { recursive: true });
  writeFileSync(join(workspaceRoot, "src", "app.ts"), "export const answer = 42;\n");
  writeFileSync(join(workspaceRoot, ".env"), "SHOULD_NOT_BE_READ=yes\n");
  const audits: Record<string, unknown>[] = [];
  const runtime = new TenantMcpToolRuntime({
    tenantId,
    policy,
    workspaceRoot,
    stateRoot: join(root, "state"),
    audit: (record) => audits.push(record),
    ...options,
  });
  return { root, workspaceRoot, runtime, audits };
}

function policyFor(grants: Record<string, { enabled: boolean; resources?: { paths?: string[]; repositories?: string[]; hosts?: string[]; browserPaths?: string[] } }>): TenantToolPolicy {
  const policy = createEmptyTenantPolicy(tenantId);
  policy.agents[agentId] = grants;
  return policy;
}

test("tenant policy defaults to no available tools and denies invocation", async (t) => {
  const setupResult = setup(createEmptyTenantPolicy(tenantId));
  t.after(() => rmSync(setupResult.root, { recursive: true, force: true }));

  assert.deepEqual(setupResult.runtime.listTools(context), []);
  await assert.rejects(
    setupResult.runtime.execute("filesystem.read_file", { path: "src/app.ts" }, context),
    /not granted/,
  );
  assert.equal(setupResult.audits.at(-1)?.reasonCode, "tool_not_granted");
});

test("filesystem reads and directory listings are restricted to granted paths", async (t) => {
  const setupResult = setup(policyFor({
    "filesystem.list_directory": { enabled: true, resources: { paths: ["src/"] } },
    "filesystem.read_file": { enabled: true, resources: { paths: ["src/"] } },
  }));
  t.after(() => rmSync(setupResult.root, { recursive: true, force: true }));

  const listing = await setupResult.runtime.execute("filesystem.list_directory", { path: "." }, context) as {
    entries: { name: string }[];
  };
  assert.deepEqual(listing.entries.map((entry) => entry.name), ["src"]);

  const file = await setupResult.runtime.execute("filesystem.read_file", { path: "src/app.ts" }, context) as {
    content: string;
  };
  assert.equal(file.content, "export const answer = 42;\n");

  await assert.rejects(
    setupResult.runtime.execute("filesystem.read_file", { path: ".env" }, context),
    /blocked|Path/,
  );
  await assert.rejects(
    setupResult.runtime.execute("filesystem.read_file", { path: "../outside.txt" }, context),
    /Path must stay inside/,
  );
});

test("agent-specific grants do not leak to another agent", (t) => {
  const setupResult = setup(policyFor({
    "filesystem.read_file": { enabled: true, resources: { paths: ["src/"] } },
  }));
  t.after(() => rmSync(setupResult.root, { recursive: true, force: true }));

  assert.equal(setupResult.runtime.listTools(context).length, 1);
  assert.deepEqual(setupResult.runtime.listTools({ ...context, agentId: "research-gyre" }), []);
});

test("a runtime rejects a tenant identity different from its bound tenant", async (t) => {
  const setupResult = setup(policyFor({
    "filesystem.read_file": { enabled: true, resources: { paths: ["src/"] } },
  }));
  t.after(() => rmSync(setupResult.root, { recursive: true, force: true }));

  await assert.rejects(
    setupResult.runtime.execute(
      "filesystem.read_file",
      { path: "src/app.ts" },
      { ...context, tenantId: "tenant-beta" },
    ),
    /Tenant context mismatch/,
  );
});

test("GitHub read access requires an exact repository and path grant", async (t) => {
  let calls = 0;
  const setupResult = setup(policyFor({
    "github.read_file": {
      enabled: true,
      resources: {
        repositories: ["buypeaky-crypto/Axon-Agents-Floor"],
        paths: ["server/agents/"],
      },
    },
  }), {
    githubReadFile: async (receivedTenant, repository, path, ref) => {
      calls += 1;
      return { receivedTenant, repository, path, ref: ref ?? "default", content: "ok" };
    },
  });
  t.after(() => rmSync(setupResult.root, { recursive: true, force: true }));

  const result = await setupResult.runtime.execute("github.read_file", {
    repository: "buypeaky-crypto/Axon-Agents-Floor",
    path: "server/agents/README.md",
    ref: "main",
  }, context) as { content: string; receivedTenant: string };
  assert.equal(result.content, "ok");
  assert.equal(result.receivedTenant, tenantId);
  assert.equal(calls, 1);

  await assert.rejects(
    setupResult.runtime.execute("github.read_file", {
      repository: "another-owner/private-repo",
      path: "server/agents/README.md",
    }, context),
    /not approved/,
  );
  assert.equal(calls, 1);
});

test("browser access only accepts exact approved hostnames", async (t) => {
  const fetched: string[][] = [];
  const setupResult = setup(policyFor({
    "browser.fetch_public_pages": {
      enabled: true,
      resources: { hosts: ["docs.example.com"] },
    },
  }), {
    browserResearch: async (urls) => {
      fetched.push(urls);
      return "public page extract";
    },
  });
  t.after(() => rmSync(setupResult.root, { recursive: true, force: true }));

  const result = await setupResult.runtime.execute("browser.fetch_public_pages", {
    urls: ["https://docs.example.com/guide"],
  }, context) as { extracts: string };
  assert.equal(result.extracts, "public page extract");
  assert.equal(fetched.length, 1);

  await assert.rejects(
    setupResult.runtime.execute("browser.fetch_public_pages", {
      urls: ["https://unapproved.example.org/"],
    }, context),
    /not approved/,
  );
  assert.equal(fetched.length, 1);
});

test("patch proposals are recorded without changing the target file", async (t) => {
  const setupResult = setup(policyFor({
    "filesystem.propose_patch": { enabled: true, resources: { paths: ["src/"] } },
  }));
  t.after(() => rmSync(setupResult.root, { recursive: true, force: true }));

  const target = join(setupResult.workspaceRoot, "src", "app.ts");
  const before = readFileSync(target, "utf8");
  const result = await setupResult.runtime.execute("filesystem.propose_patch", {
    targetPath: "src/app.ts",
    summary: "Add a comment",
    patch: "--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1,2 @@\n export const answer = 42;\n+// reviewed change\n",
  }, context) as { proposalId: string; applied: boolean; status: string };

  assert.equal(result.applied, false);
  assert.equal(result.status, "pending-owner-review");
  assert.equal(readFileSync(target, "utf8"), before);
  const proposalPath = join(
    setupResult.root,
    "state",
    "proposals",
    tenantStorageKey(tenantId),
    result.proposalId + ".json",
  );
  assert.ok(existsSync(proposalPath));
  assert.equal(JSON.parse(readFileSync(proposalPath, "utf8")).status, "pending-owner-review");
});

test("local policy files are bound to the expected tenant", (t) => {
  const setupResult = setup(createEmptyTenantPolicy(tenantId));
  t.after(() => rmSync(setupResult.root, { recursive: true, force: true }));
  const key = tenantStorageKey(tenantId);
  const tenantDirectory = join(setupResult.root, "state", "tenants", key);
  mkdirSync(tenantDirectory, { recursive: true });
  writeFileSync(join(tenantDirectory, "mcp-policy.json"), JSON.stringify(createEmptyTenantPolicy("tenant-beta")));

  assert.throws(
    () => loadLocalTenantToolPolicy(tenantId, join(setupResult.root, "state")),
    /does not match/,
  );
});

test("Ollama tool schemas are exported as JSON Schema function definitions", (t) => {
  const setupResult = setup(policyFor({
    "filesystem.read_file": { enabled: true, resources: { paths: ["src/"] } },
  }));
  t.after(() => rmSync(setupResult.root, { recursive: true, force: true }));

  const tools = toOpenAIToolDefinitions(setupResult.runtime.listTools(context));
  assert.equal(tools.length, 1);
  assert.equal(tools[0].function.name, "filesystem.read_file");
  assert.equal((tools[0].function.parameters as { type?: string }).type, "object");
});

test("memory tools require explicit grants and expose only owner-approved notes", async (t) => {
  const setupResult = setup(policyFor({
    "memory.search": { enabled: true },
    "memory.propose": { enabled: true },
  }));
  t.after(() => rmSync(setupResult.root, { recursive: true, force: true }));

  const proposal = await setupResult.runtime.execute("memory.propose", {
    action: "create",
    title: "Release checklist",
    body: "Before a release, verify the build, typecheck, and regression suite.",
    reason: "Keep a reusable release checklist.",
    provenance: { sourceType: "user_prompt", sourceRef: "test:owner-request" },
  }, context) as { proposalId: string; status: string };

  assert.equal(proposal.status, "pending-owner-review");
  const beforeApproval = await setupResult.runtime.execute("memory.search", { query: "release checklist" }, context);
  assert.deepEqual(beforeApproval, []);

  approveMemoryProposal({
    stateRoot: join(setupResult.root, "state"),
    tenantId,
    proposalId: proposal.proposalId,
    confirmation: "APPROVE " + proposal.proposalId,
    approvedBy: "local-owner",
  });

  const afterApproval = (await setupResult.runtime.execute(
    "memory.search",
    { query: "release checklist" },
    context,
  )) as Array<{ title: string; snippet: string; version: number }>;
  assert.equal(afterApproval.length, 1);
  assert.equal(afterApproval[0].title, "Release checklist");
  assert.equal(afterApproval[0].version, 1);
  assert.match(afterApproval[0].snippet, /regression suite/);

  assert.deepEqual(setupResult.runtime.listTools({ ...context, agentId: "research-gyre" }), []);
  await assert.rejects(
    setupResult.runtime.execute("memory.search", { query: "release checklist" }, { ...context, agentId: "research-gyre" }),
    /not granted/,
  );
});


test("browser form preparation is hidden unless a named agent receives an explicit grant", (t) => {
  const setupResult = setup(createEmptyTenantPolicy(tenantId));
  t.after(() => rmSync(setupResult.root, { recursive: true, force: true }));

  assert.deepEqual(setupResult.runtime.listTools(context), []);
  assert.deepEqual(
    setupResult.runtime.listTools({ ...context, agentId: "research-gyre" }),
    [],
  );
});

test("browser form preparation requires its exact host grant and is scoped per agent", async (t) => {
  const received: import("../browser-actions.ts").ScopedBrowserActionRequest[] = [];
  const setupResult = setup(policyFor({
    "browser.prepare_public_page": {
      enabled: true,
      resources: { hosts: ["docs.example.com"], browserPaths: ["/contact"] },
    },
  }), {
    browserPublicUrlCheck: async () => true,
    browserInteraction: async (request) => {
      received.push(request);
      return { finalUrl: request.url, actions: request.actions.length };
    },
  });
  t.after(() => rmSync(setupResult.root, { recursive: true, force: true }));

  const tools = setupResult.runtime.listTools(context);
  assert.ok(tools.some((tool) => tool.name === "browser.prepare_public_page"));
  assert.deepEqual(
    setupResult.runtime.listTools({ ...context, agentId: "research-gyre" }),
    [],
  );

  const result = await setupResult.runtime.execute("browser.prepare_public_page", {
    url: "https://docs.example.com/contact",
    actions: [{ type: "fill_text", label: "Search", value: "Axon" }],
  }, context) as { actions: number; finalUrl: string };
  assert.equal(result.actions, 1);
  assert.equal(received.length, 1);
  assert.deepEqual(received[0].allowedHosts, ["docs.example.com"]);
  assert.deepEqual(received[0].allowedPaths, ["/contact"]);

  await assert.rejects(
    setupResult.runtime.execute("browser.prepare_public_page", {
      url: "https://sub.docs.example.com/contact",
      actions: [{ type: "fill_text", label: "Search", value: "Axon" }],
    }, context),
    /not approved/,
  );
  assert.equal(received.length, 1);
});

test("browser form preparation rejects form submission and unknown action properties", async (t) => {
  const received: unknown[] = [];
  const setupResult = setup(policyFor({
    "browser.prepare_public_page": {
      enabled: true,
      resources: { hosts: ["docs.example.com"] },
    },
  }), {
    browserPublicUrlCheck: async () => true,
    browserInteraction: async (request) => {
      received.push(request);
      return { ok: true };
    },
  });
  t.after(() => rmSync(setupResult.root, { recursive: true, force: true }));

  await assert.rejects(
    setupResult.runtime.execute("browser.prepare_public_page", {
      url: "https://docs.example.com/contact",
      actions: [{ type: "submit" }],
    }, context),
    /Invalid arguments/,
  );
  await assert.rejects(
    setupResult.runtime.execute("browser.prepare_public_page", {
      url: "https://docs.example.com/contact",
      actions: [{ type: "fill_text", label: "Search", value: "Axon", submit: true }],
    }, context),
    /Invalid arguments/,
  );
  assert.equal(received.length, 0);
});


test("browser form preparation requires a path-prefix grant in addition to a host grant", async (t) => {
  const called: unknown[] = [];
  const setupResult = setup(policyFor({
    "browser.prepare_public_page": {
      enabled: true,
      resources: { hosts: ["docs.example.com"] },
    },
  }), {
    browserPublicUrlCheck: async () => true,
    browserInteraction: async (request) => {
      called.push(request);
      return { ok: true };
    },
  });
  t.after(() => rmSync(setupResult.root, { recursive: true, force: true }));

  await assert.rejects(
    setupResult.runtime.execute("browser.prepare_public_page", {
      url: "https://docs.example.com/contact",
      actions: [{ type: "fill_text", label: "Search", value: "Axon" }],
    }, context),
    /path prefixes are approved/,
  );
  assert.equal(called.length, 0);
});


test("Firecrawl requires an independent per-agent grant and exact host scope", async (t) => {
  let calls = 0;
  const setupResult = setup(policyFor({
    "research.firecrawl_scrape": { enabled: true, resources: { hosts: ["docs.example.com"] } },
  }), {
    firecrawlEnabled: () => true,
    firecrawlScrape: async (url, hosts) => { calls += 1; return { url, hosts }; },
  });
  t.after(() => rmSync(setupResult.root, { recursive: true, force: true }));
  const output = await setupResult.runtime.execute(
    "research.firecrawl_scrape", { url: "https://docs.example.com/guide" }, context,
  ) as { url: string; hosts: string[] };
  assert.equal(output.url, "https://docs.example.com/guide");
  assert.deepEqual(output.hosts, ["docs.example.com"]);
  await assert.rejects(
    setupResult.runtime.execute("research.firecrawl_scrape", { url: "https://other.example.com" }, context),
    /not approved/,
  );
  assert.equal(calls, 1);
});

test("Firecrawl stays unavailable when its tenant grant is absent", async (t) => {
  let calls = 0;
  const setupResult = setup(createEmptyTenantPolicy(tenantId), {
    firecrawlEnabled: () => true,
    firecrawlScrape: async () => { calls += 1; return {}; },
  });
  t.after(() => rmSync(setupResult.root, { recursive: true, force: true }));
  assert.equal(setupResult.runtime.listTools(context).some((tool) => tool.name === "research.firecrawl_scrape"), false);
  await assert.rejects(
    setupResult.runtime.execute("research.firecrawl_scrape", { url: "https://docs.example.com" }, context),
    /not granted/,
  );
  assert.equal(calls, 0);
});
