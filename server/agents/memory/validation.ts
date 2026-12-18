import { z } from "zod";

const NOTE_ID_PATTERN = /^mem_[a-f0-9]{32}$/;

export const HOUSE_MEMORY_NOTE_LIMIT = 2_200;

const eventBase = {
  eventId: z.string().trim().min(8).max(200),
  skillKey: z.string().trim().regex(/^[a-z0-9][a-z0-9._-]{1,63}$/),
};

export const houseLearningEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("listing_closed"), ...eventBase,
    title: z.string().trim().min(2).max(120),
    body: z.string().trim().min(1).max(HOUSE_MEMORY_NOTE_LIMIT),
  }).strict(),
  z.object({
    type: z.literal("marketplace_task_completed"), ...eventBase,
    title: z.string().trim().min(2).max(120),
    body: z.string().trim().min(1).max(HOUSE_MEMORY_NOTE_LIMIT),
  }).strict(),
  z.object({
    type: z.literal("correction"), ...eventBase,
    body: z.string().trim().min(1).max(HOUSE_MEMORY_NOTE_LIMIT),
    reason: z.string().trim().min(1).max(500),
  }).strict(),
  z.object({
    type: z.literal("error_recovered"), ...eventBase,
    body: z.string().trim().min(1).max(HOUSE_MEMORY_NOTE_LIMIT),
    reason: z.string().trim().min(1).max(500),
  }).strict(),
]);

export type HouseLearningEvent = z.infer<typeof houseLearningEventSchema>;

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
