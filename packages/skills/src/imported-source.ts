import { z } from 'zod';
import { SkillError } from './types.js';

const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
/** Provenance of an instruction-only import from a public source (GitHub SKILL.md). It grants no execution rights. */
export const skillImportedSourceSchema = z.strictObject({
  schemaVersion: z.literal(1),
  market: z.literal('github'),
  sourceUrl: z.string().regex(/^https:\/\/[\w.-]+(?::443)?\/[\w\-./~%@?#=&+]*$/, {
    message: 'A public HTTPS source URL is required'
  }),
  sourceDigest: digest
});
export type SkillImportedSource = z.infer<typeof skillImportedSourceSchema>;

export function readSkillImportedSource(value: unknown): SkillImportedSource | null {
  if (value === undefined || value === null) return null;
  const parsed = skillImportedSourceSchema.safeParse(value);
  if (!parsed.success)
    throw new SkillError('invalid_revision', 'Skill import provenance is invalid');
  return parsed.data;
}
