import "dotenv/config";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { resolve } from "node:path";
import {
  approveMemoryProposal,
  getMemoryProposal,
  listMemoryProposals,
  rejectMemoryProposal,
} from "./store.ts";

function getTenantId(): string {
  const tenantId = process.env.AXON_TENANT_ID?.trim();
  if (!tenantId) throw new Error("AXON_TENANT_ID is required. Set it in this trusted owner shell.");
  return tenantId;
}

async function confirmOwnerAction(action: "APPROVE" | "REJECT", proposalId: string): Promise<string> {
  if (!stdin.isTTY || !stdout.isTTY) {
    throw new Error("Owner approval/rejection requires an interactive terminal; piped input is not accepted.");
  }
  const terminal = createInterface({ input: stdin, output: stdout });
  try {
    return await terminal.question("Review the proposal, then type " + action + " " + proposalId + " to continue: ");
  } finally {
    terminal.close();
  }
}

async function main(): Promise<void> {
  const [command, proposalId] = process.argv.slice(2);
  const tenantId = getTenantId();
  const stateRoot = resolveStateRoot();

  if (command === "list") {
    const proposals = listMemoryProposals(stateRoot, tenantId);
    if (!proposals.length) {
      stdout.write("No memory proposals found for this tenant.\n");
      return;
    }
    for (const proposal of proposals) {
      stdout.write([
        proposal.id,
        proposal.status,
        proposal.action,
        proposal.agentId,
        proposal.title ?? proposal.targetId ?? "(untitled)",
        proposal.createdAt,
      ].join("\t") + "\n");
    }
    return;
  }

  if (!proposalId) throw new Error("Usage: npm run agents:memory -- list|show <proposal-id>|approve <proposal-id>|reject <proposal-id>.");
  if (command === "show") {
    const proposal = getMemoryProposal(stateRoot, tenantId, proposalId);
    stdout.write(JSON.stringify(proposal, null, 2) + "\n");
    return;
  }
  if (command === "approve") {
    const proposal = getMemoryProposal(stateRoot, tenantId, proposalId);
    if (proposal.status !== "pending-owner-review") {
      throw new Error("Only pending memory proposals can be approved.");
    }
    const confirmation = await confirmOwnerAction("APPROVE", proposalId);
    const result = approveMemoryProposal({
      stateRoot, tenantId, proposalId, confirmation, approvedBy: "local-owner",
    });
    stdout.write("Approved " + result.proposalId + " as " + result.memoryId + " (version " + result.version + ").\n");
    return;
  }
  if (command === "reject") {
    const proposal = getMemoryProposal(stateRoot, tenantId, proposalId);
    if (proposal.status !== "pending-owner-review") {
      throw new Error("Only pending memory proposals can be rejected.");
    }
    const confirmation = await confirmOwnerAction("REJECT", proposalId);
    const result = rejectMemoryProposal({ stateRoot, tenantId, proposalId, confirmation });
    stdout.write("Rejected " + result.proposalId + ".\n");
    return;
  }
  throw new Error("Unknown command. Use list, show, approve, or reject.");
}

function resolveStateRoot(): string {
  return resolve(process.cwd(), ".axon");
}

main().catch((error) => {
  stderrWrite(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});

function stderrWrite(message: string): void {
  process.stderr.write(message + "\n");
}
