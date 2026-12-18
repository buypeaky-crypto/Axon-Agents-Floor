import { z } from "zod";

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
