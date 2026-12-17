import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { tenantStorageKey } from "../tenant.ts";

const MAX_NOTE_BYTES = 32_000;
const MAX_PROPOSAL_BYTES = 40_000;
const MAX_NOTES = 500;
const NOTE_ID_PATTERN = /^mem_[a-f0-9]{32}$/;
const PROPOSAL_ID_PATTERN = /^[a-f0-9]{32}$/;

const provenanceInputSchema = z.object({
  sourceType: z.enum(["user_prompt", "owner_note", "repository_file", "public_url", "task_output", "other"]),
  sourceRef: z.string().min(1).max(1_000),
}).strict();

export const memoryProposalInputSchema = z.object({
  action: z.enum(["create", "correct", "archive"]),
  title: z.string().min(1).max(160).optional(),
  body: z.string().min(1).max(12_000).optional(),
  targetId: z.string().regex(NOTE_ID_PATTERN).optional(),
  reason: z.string().min(1).max(1_000),
  provenance: provenanceInputSchema,
}).strict().superRefine((value, context) => {
  if (value.action === "create" && (!value.title || !value.body || value.targetId)) {
    context.addIssue({ code: "custom", message: "Create proposals require title and body, and must not include targetId." });
  }
  if (value.action === "correct" && (!value.targetId || !value.body)) {
    context.addIssue({ code: "custom", message: "Correction proposals require targetId and a replacement body." });
  }
  if (value.action === "archive" && (!value.targetId || value.body || value.title)) {
    context.addIssue({ code: "custom", message: "Archive proposals require targetId and must not include title or body." });
  }
});

export type MemoryProposalInput = z.infer<typeof memoryProposalInputSchema>;
type ProposalAction = "create" | "correct" | "archive";
type ProposalStatus = "pending-owner-review" | "approved" | "rejected";

type MemoryProvenance = {
  sourceType: MemoryProposalInput["provenance"]["sourceType"];
  sourceRef: string;
  submittedByAgentId: string;
  runId: string;
  approvedBy: string;
  approvedAt: string;
  verification: "owner-approved";
};

type MemoryMetadata = {
  schemaVersion: 1;
  id: string;
  tenantKey: string;
  title: string;
  status: "active" | "archived";
  version: number;
  createdAt: string;
  updatedAt: string;
  lastProposalId: string;
  provenance: MemoryProvenance[];
};

export type StoredMemoryProposal = {
  schemaVersion: 1;
  id: string;
  tenantKey: string;
  agentId: string;
  runId: string;
  action: ProposalAction;
  title?: string;
  body?: string;
  targetId?: string;
  expectedVersion?: number;
  reason: string;
  provenance: MemoryProposalInput["provenance"];
  status: ProposalStatus;
  createdAt: string;
  decidedAt?: string;
  approvedMemoryId?: string;
};

export type MemorySearchResult = {
  id: string;
  title: string;
  version: number;
  updatedAt: string;
  provenance: Array<Pick<MemoryProvenance, "sourceType" | "sourceRef" | "approvedAt">>;
  snippet: string;
  score: number;
};

const metadataSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().regex(NOTE_ID_PATTERN),
  tenantKey: z.string().regex(/^[a-f0-9]{32}$/),
  title: z.string().min(1).max(160),
  status: z.enum(["active", "archived"]),
  version: z.number().int().positive(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  lastProposalId: z.string().regex(PROPOSAL_ID_PATTERN),
  provenance: z.array(z.object({
    sourceType: provenanceInputSchema.shape.sourceType,
    sourceRef: z.string().min(1).max(1_000),
    submittedByAgentId: z.string().min(1).max(100),
    runId: z.string().min(1).max(100),
    approvedBy: z.string().min(1).max(100),
    approvedAt: z.string().datetime(),
    verification: z.literal("owner-approved"),
  }).strict()).min(1).max(100),
}).strict();

const proposalSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().regex(PROPOSAL_ID_PATTERN),
  tenantKey: z.string().regex(/^[a-f0-9]{32}$/),
  agentId: z.string().min(1).max(100),
  runId: z.string().min(1).max(100),
  action: z.enum(["create", "correct", "archive"]),
  title: z.string().min(1).max(160).optional(),
  body: z.string().min(1).max(12_000).optional(),
  targetId: z.string().regex(NOTE_ID_PATTERN).optional(),
  expectedVersion: z.number().int().positive().optional(),
  reason: z.string().min(1).max(1_000),
  provenance: provenanceInputSchema,
  status: z.enum(["pending-owner-review", "approved", "rejected"]),
  createdAt: z.string().datetime(),
  decidedAt: z.string().datetime().optional(),
  approvedMemoryId: z.string().regex(NOTE_ID_PATTERN).optional(),
}).strict();

const blockedSecretPatterns = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/i,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\b(?:api[_-]?key|access[_-]?token|password)\s*[:=]\s*["']?[A-Za-z0-9/_+=.-]{12,}/i,
];

export function assertNoLikelySecrets(values: string[]): void {
  const combined = values.join("\n");
  if (blockedSecretPatterns.some((pattern) => pattern.test(combined))) {
    throw new Error("Memory content appears to contain a credential or private key; it was not stored.");
  }
}

function ensureDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const info = lstatSync(path);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error("Memory storage directory must be a real directory, not a symbolic link.");
  }
}

function pathsFor(stateRoot: string, tenantId: string) {
  const tenantKey = tenantStorageKey(tenantId);
  const state = resolve(stateRoot);
  const memoryRoot = resolve(state, "memory");
  const root = resolve(memoryRoot, tenantKey);
  const notes = resolve(root, "notes");
  const history = resolve(root, "history");
  const proposals = resolve(root, "proposals");

  // Validate each level before creating its children so a symlink/junction at
  // any tenant-memory boundary cannot redirect writes into another location.
  for (const directory of [state, memoryRoot, root, notes, history, proposals]) {
    ensureDirectory(directory);
  }
  return { tenantKey, root, notes, history, proposals };
}

function notePath(notesDirectory: string, id: string): string {
  if (!NOTE_ID_PATTERN.test(id)) throw new Error("Invalid memory note ID.");
  return resolve(notesDirectory, id + ".md");
}

function proposalPath(proposalsDirectory: string, id: string): string {
  if (!PROPOSAL_ID_PATTERN.test(id)) throw new Error("Invalid memory proposal ID.");
  return resolve(proposalsDirectory, id + ".json");
}

function atomicWrite(path: string, content: string): void {
  const temporary = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(temporary, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
    renameSync(temporary, path);
  } catch (error) {
    try {
      if (existsSync(temporary)) {
        unlinkSync(temporary);
      }
    } catch { /* preserve the original filesystem error */ }
    throw error;
  }
}

function writeExclusive(path: string, content: string): void {
  writeFileSync(path, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
}

function serializeNote(metadata: MemoryMetadata, body: string): string {
  return "---\n" + JSON.stringify(metadata, null, 2) + "\n---\n\n# " + metadata.title + "\n\n" + body.trim() + "\n";
}

function parseNote(content: string, expectedTenantKey: string): { metadata: MemoryMetadata; body: string } {
  if (Buffer.byteLength(content, "utf8") > MAX_NOTE_BYTES) throw new Error("Memory note exceeds the read limit.");
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n\r?\n([\s\S]*)$/.exec(content);
  if (!match) throw new Error("Memory note has invalid Markdown frontmatter.");
  let parsed: unknown;
  try { parsed = JSON.parse(match[1]); }
  catch { throw new Error("Memory note frontmatter is invalid JSON/YAML."); }
  const metadata = metadataSchema.parse(parsed);
  if (metadata.tenantKey !== expectedTenantKey) throw new Error("Memory note tenant mismatch.");
  return { metadata, body: match[2].replace(/\s+$/, "") };
}

function readNote(paths: ReturnType<typeof pathsFor>, id: string) {
  const path = notePath(paths.notes, id);
  if (!existsSync(path)) throw new Error("Target memory note does not exist.");
  return parseNote(readFileSync(path, "utf8"), paths.tenantKey);
}

function persistProposal(paths: ReturnType<typeof pathsFor>, proposal: StoredMemoryProposal): void {
  const target = proposalPath(paths.proposals, proposal.id);
  const content = JSON.stringify(proposal, null, 2) + "\n";
  if (Buffer.byteLength(content, "utf8") > MAX_PROPOSAL_BYTES) throw new Error("Memory proposal exceeds the storage limit.");
  if (existsSync(target)) return;
  writeExclusive(target, content);
}

export function createMemoryProposal(options: {
  stateRoot: string;
  tenantId: string;
  agentId: string;
  runId: string;
  input: unknown;
  now?: () => Date;
}): { proposalId: string; action: ProposalAction; status: "pending-owner-review"; expectedVersion?: number } {
  const input = memoryProposalInputSchema.parse(options.input);
  assertNoLikelySecrets([input.title ?? "", input.body ?? "", input.reason, input.provenance.sourceRef]);
  const paths = pathsFor(options.stateRoot, options.tenantId);
  let expectedVersion: number | undefined;
  if (input.action !== "create") {
    const current = readNote(paths, input.targetId!);
    if (current.metadata.status !== "active") throw new Error("Only active memory notes can be corrected or archived.");
    expectedVersion = current.metadata.version;
  }
  const id = createHash("sha256").update(JSON.stringify({
    tenantKey: paths.tenantKey, agentId: options.agentId, runId: options.runId, input,
  })).digest("hex").slice(0, 32);
  const createdAt = (options.now?.() ?? new Date()).toISOString();
  const proposal: StoredMemoryProposal = {
    schemaVersion: 1,
    id,
    tenantKey: paths.tenantKey,
    agentId: options.agentId,
    runId: options.runId,
    action: input.action,
    ...(input.title ? { title: input.title } : {}),
    ...(input.body ? { body: input.body } : {}),
    ...(input.targetId ? { targetId: input.targetId } : {}),
    ...(expectedVersion ? { expectedVersion } : {}),
    reason: input.reason,
    provenance: input.provenance,
    status: "pending-owner-review",
    createdAt,
  };
  persistProposal(paths, proposal);
  return { proposalId: id, action: proposal.action, status: "pending-owner-review", ...(expectedVersion ? { expectedVersion } : {}) };
}

export function listMemoryProposals(stateRoot: string, tenantId: string): StoredMemoryProposal[] {
  const paths = pathsFor(stateRoot, tenantId);
  return readdirSync(paths.proposals)
    .filter((name) => /^[a-f0-9]{32}\.json$/.test(name))
    .sort()
    .slice(-500)
    .map((name) => proposalSchema.parse(JSON.parse(readFileSync(resolve(paths.proposals, name), "utf8"))))
    .filter((proposal) => proposal.tenantKey === paths.tenantKey);
}

export function getMemoryProposal(stateRoot: string, tenantId: string, id: string): StoredMemoryProposal {
  const paths = pathsFor(stateRoot, tenantId);
  const path = proposalPath(paths.proposals, id);
  if (!existsSync(path)) throw new Error("Memory proposal not found for this tenant.");
  const proposal = proposalSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  if (proposal.tenantKey !== paths.tenantKey) throw new Error("Memory proposal tenant mismatch.");
  return proposal;
}

function writeHistory(paths: ReturnType<typeof pathsFor>, id: string, version: number, content: string): void {
  const directory = resolve(paths.history, id);
  ensureDirectory(directory);
  const destination = resolve(directory, "v" + version + ".md");
  if (!existsSync(destination)) writeExclusive(destination, content);
}

function provenanceRecord(proposal: StoredMemoryProposal, approvedBy: string, approvedAt: string): MemoryProvenance {
  return {
    sourceType: proposal.provenance.sourceType,
    sourceRef: proposal.provenance.sourceRef,
    submittedByAgentId: proposal.agentId,
    runId: proposal.runId,
    approvedBy,
    approvedAt,
    verification: "owner-approved",
  };
}

function storeProposalDecision(paths: ReturnType<typeof pathsFor>, proposal: StoredMemoryProposal, status: "approved" | "rejected", decidedAt: string, approvedMemoryId?: string): void {
  const next: StoredMemoryProposal = {
    ...proposal,
    status,
    decidedAt,
    ...(approvedMemoryId ? { approvedMemoryId } : {}),
  };
  atomicWrite(proposalPath(paths.proposals, proposal.id), JSON.stringify(next, null, 2) + "\n");
}

export function approveMemoryProposal(options: {
  stateRoot: string;
  tenantId: string;
  proposalId: string;
  confirmation: string;
  approvedBy: string;
  now?: () => Date;
}): { proposalId: string; memoryId: string; status: "approved"; version: number } {
  if (options.confirmation !== "APPROVE " + options.proposalId) {
    throw new Error("Owner confirmation did not match. No memory was changed.");
  }
  if (!options.approvedBy.trim() || options.approvedBy.length > 100) throw new Error("A valid owner identity is required.");
  const paths = pathsFor(options.stateRoot, options.tenantId);
  const proposal = getMemoryProposal(options.stateRoot, options.tenantId, options.proposalId);
  if (proposal.status !== "pending-owner-review") {
    if (proposal.status === "approved" && proposal.approvedMemoryId) {
      const note = readNote(paths, proposal.approvedMemoryId);
      return { proposalId: proposal.id, memoryId: note.metadata.id, status: "approved", version: note.metadata.version };
    }
    throw new Error("Only pending memory proposals can be approved.");
  }
  const now = (options.now?.() ?? new Date()).toISOString();
  const provenance = provenanceRecord(proposal, options.approvedBy, now);

  if (proposal.action === "create") {
    const memoryId = "mem_" + proposal.id;
    const target = notePath(paths.notes, memoryId);
    if (!existsSync(target)) {
      const metadata: MemoryMetadata = {
        schemaVersion: 1,
        id: memoryId,
        tenantKey: paths.tenantKey,
        title: proposal.title!,
        status: "active",
        version: 1,
        createdAt: now,
        updatedAt: now,
        lastProposalId: proposal.id,
        provenance: [provenance],
      };
      const body = proposal.body!;
      assertNoLikelySecrets([metadata.title, body]);
      writeHistory(paths, memoryId, 1, [
        "# Version 1 — Created",
        "",
        "- Approved by: " + options.approvedBy,
        "- Approved at: " + now,
        "- Proposal: " + proposal.id,
        "- Source: " + proposal.provenance.sourceType + " / " + proposal.provenance.sourceRef,
        "",
        body,
        "",
      ].join("\n"));
      writeExclusive(target, serializeNote(metadata, body));
    }
    const note = readNote(paths, memoryId);
    if (note.metadata.lastProposalId !== proposal.id) throw new Error("Memory creation ID is already in use by another proposal.");
    storeProposalDecision(paths, proposal, "approved", now, memoryId);
    return { proposalId: proposal.id, memoryId, status: "approved", version: note.metadata.version };
  }

  const current = readNote(paths, proposal.targetId!);
  if (current.metadata.lastProposalId === proposal.id && current.metadata.version === (proposal.expectedVersion ?? 0) + 1) {
    storeProposalDecision(paths, proposal, "approved", now, current.metadata.id);
    return { proposalId: proposal.id, memoryId: current.metadata.id, status: "approved", version: current.metadata.version };
  }
  if (current.metadata.version !== proposal.expectedVersion) {
    throw new Error("Memory proposal is stale because the note changed after this proposal was submitted. Ask for a fresh correction.");
  }
  if (current.metadata.status !== "active") throw new Error("Only active memory notes can be corrected or archived.");

  const nextVersion = current.metadata.version + 1;
  const nextTitle = proposal.action === "correct" && proposal.title ? proposal.title : current.metadata.title;
  const nextBody = proposal.action === "correct" ? proposal.body! : current.body;
  const nextStatus = proposal.action === "archive" ? "archived" as const : "active" as const;
  assertNoLikelySecrets([nextTitle, nextBody]);
  const historyContent = [
    "# Version " + nextVersion + " — " + (proposal.action === "archive" ? "Archived" : "Corrected"),
    "",
    "- Approved by: " + options.approvedBy,
    "- Approved at: " + now,
    "- Proposal: " + proposal.id,
    "- Reason: " + proposal.reason,
    "- Source: " + proposal.provenance.sourceType + " / " + proposal.provenance.sourceRef,
    "- Previous body SHA-256: " + createHash("sha256").update(current.body).digest("hex"),
    "- Approved body SHA-256: " + createHash("sha256").update(nextBody).digest("hex"),
    "",
    "## Previous version",
    "",
    current.body,
    "",
    "## Approved version",
    "",
    nextBody,
    "",
  ].join("\n");
  writeHistory(paths, current.metadata.id, nextVersion, historyContent);
  const metadata: MemoryMetadata = {
    ...current.metadata,
    title: nextTitle,
    status: nextStatus,
    version: nextVersion,
    updatedAt: now,
    lastProposalId: proposal.id,
    provenance: [...current.metadata.provenance, provenance].slice(-100),
  };
  atomicWrite(notePath(paths.notes, metadata.id), serializeNote(metadata, nextBody));
  storeProposalDecision(paths, proposal, "approved", now, metadata.id);
  return { proposalId: proposal.id, memoryId: metadata.id, status: "approved", version: nextVersion };
}

export function rejectMemoryProposal(options: {
  stateRoot: string;
  tenantId: string;
  proposalId: string;
  confirmation: string;
  now?: () => Date;
}): { proposalId: string; status: "rejected" } {
  if (options.confirmation !== "REJECT " + options.proposalId) {
    throw new Error("Owner confirmation did not match. No proposal status was changed.");
  }
  const paths = pathsFor(options.stateRoot, options.tenantId);
  const proposal = getMemoryProposal(options.stateRoot, options.tenantId, options.proposalId);
  if (proposal.status !== "pending-owner-review") throw new Error("Only pending memory proposals can be rejected.");
  const now = (options.now?.() ?? new Date()).toISOString();
  storeProposalDecision(paths, proposal, "rejected", now);
  return { proposalId: proposal.id, status: "rejected" };
}

export function searchTenantMemory(options: {
  stateRoot: string;
  tenantId: string;
  query: string;
  limit?: number;
}): MemorySearchResult[] {
  const query = options.query.trim();
  if (query.length < 2 || query.length > 300) throw new Error("Memory search query must be between 2 and 300 characters.");
  const paths = pathsFor(options.stateRoot, options.tenantId);
  const tokens = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}_-]{2,}/gu) ?? [])].slice(0, 20);
  if (!tokens.length) return [];
  const limit = Math.min(8, Math.max(1, Math.floor(options.limit ?? 5)));
  const results: MemorySearchResult[] = [];

  for (const name of readdirSync(paths.notes).filter((entry) => NOTE_ID_PATTERN.test(entry.replace(/\.md$/, "")) && entry.endsWith(".md")).slice(0, MAX_NOTES)) {
    try {
      const parsed = parseNote(readFileSync(resolve(paths.notes, name), "utf8"), paths.tenantKey);
      if (parsed.metadata.status !== "active") continue;
      const title = parsed.metadata.title.toLowerCase();
      const body = parsed.body.toLowerCase();
      const searchable = title + "\n" + body;
      const matched = tokens.filter((token) => searchable.includes(token));
      if (!matched.length) continue;
      const score = matched.length / tokens.length + matched.reduce((sum, token) => sum + (title.includes(token) ? 0.75 : 0), 0);
      const position = Math.max(0, body.indexOf(matched[0]));
      const start = Math.max(0, Math.min(body.length, position - 240));
      const snippet = parsed.body.slice(start, Math.min(parsed.body.length, start + 1_200)).trim();
      results.push({
        id: parsed.metadata.id,
        title: parsed.metadata.title,
        version: parsed.metadata.version,
        updatedAt: parsed.metadata.updatedAt,
        provenance: parsed.metadata.provenance.slice(-3).map(({ sourceType, sourceRef, approvedAt }) => ({ sourceType, sourceRef, approvedAt })),
        snippet,
        score,
      });
    } catch {
      // Corrupt or cross-tenant Markdown is omitted, never trusted as memory.
    }
  }
  return results.sort((a, b) => b.score - a.score || b.updatedAt.localeCompare(a.updatedAt)).slice(0, limit);
}


export type TenantMemoryNote = {
  id: string;
  title: string;
  status: "active" | "archived";
  version: number;
  body: string;
  provenance: Array<{ sourceType: string; sourceRef: string; approvedAt: string }>;
};

/** Read canonical notes for this tenant only; pending proposals are never returned. */
export function listTenantMemoryNotes(stateRoot: string, tenantId: string, includeArchived = false): TenantMemoryNote[] {
  const paths = pathsFor(stateRoot, tenantId);
  const notes: TenantMemoryNote[] = [];
  for (const name of readdirSync(paths.notes)
    .filter((entry) => entry.endsWith(".md") && NOTE_ID_PATTERN.test(entry.slice(0, -3)))
    .slice(0, MAX_NOTES)) {
    try {
      const parsed = parseNote(readFileSync(resolve(paths.notes, name), "utf8"), paths.tenantKey);
      if (!includeArchived && parsed.metadata.status !== "active") continue;
      notes.push({
        id: parsed.metadata.id,
        title: parsed.metadata.title,
        status: parsed.metadata.status,
        version: parsed.metadata.version,
        body: parsed.body,
        provenance: parsed.metadata.provenance.slice(-100).map(({ sourceType, sourceRef, approvedAt }) => ({
          sourceType, sourceRef, approvedAt,
        })),
      });
    } catch {
      // Corrupt or cross-tenant content is omitted, never trusted as memory.
    }
  }
  return notes;
}
