import { z } from 'zod';

const text = (limit: number) => z.string().trim().min(1).max(limit);
const id = z.uuidv7().refine((value) => value === value.toLowerCase());
export const skillName = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
export const experienceSchema = z.strictObject({
  title: text(160),
  context: text(1200),
  procedure: text(6000),
  sourceMemoryId: text(256).optional()
});
export const experienceActionSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('list'),
    before: id.optional(),
    origin: z.enum(['memory', 'manual']).optional()
  }),
  z.strictObject({ action: z.literal('detail'), id }),
  z.strictObject({
    action: z.literal('create'),
    idempotencyKey: text(160),
    experience: experienceSchema
  }),
  z.strictObject({ action: z.literal('saveSkill'), id, name: skillName }),
  z.strictObject({ action: z.literal('skills') }),
  z.strictObject({ action: z.literal('skill'), name: text(256) })
]);
export type ExperienceAction = z.infer<typeof experienceActionSchema>;
export type Experience = z.infer<typeof experienceSchema>;
export function experienceSkillBody(source: Experience): string {
  return '# ' + source.title + '\n\n' + source.context + '\n\n' + source.procedure;
}
export type ExperienceDetail = Experience & { id: string };
export interface ExperienceList {
  items: { id: string; title: string; excerpt: string; origin: 'memory' | 'manual' }[];
  next: string | null;
}
export interface LibrarySkill {
  name: string;
  description: string;
  version: string;
  experienceId: string | null;
}
export interface LibrarySkillDetail extends LibrarySkill {
  body: string;
}
export class ExperienceError extends Error {
  constructor(
    readonly code: string,
    readonly status: number
  ) {
    super(code);
  }
}
