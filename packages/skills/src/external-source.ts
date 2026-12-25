import { z } from 'zod';
import { appStoreOwnerSchema } from '@keeco/contracts';
import { isEntityId } from '@keeco/ids';
import { SkillError, type SkillRevisionRecord } from './types.js';

const entity = z.string().refine(isEntityId);
const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
/** Immutable reference to the original encrypted, scanned inventory. It grants no execution rights. */
export const skillExternalSourceSchema = z.strictObject({
  schemaVersion: z.literal(1),
  owner: appStoreOwnerSchema,
  itemId: entity,
  versionId: entity,
  intakeId: entity,
  entryPath: z.string().min(1).max(1024),
  inventoryDigest: z.string().regex(/^[0-9a-f]{64}$/),
  sourceEvidenceDigest: z.string().regex(/^[0-9a-f]{64}$/),
  artifactDigest: digest
});
export type SkillExternalSource = z.infer<typeof skillExternalSourceSchema>;

export function readSkillExternalSource(value: unknown): SkillExternalSource | null {
  if (value === undefined || value === null) return null;
  const parsed = skillExternalSourceSchema.safeParse(value);
  if (!parsed.success)
    throw new SkillError('invalid_revision', 'External skill provenance is invalid');
  return parsed.data;
}

/** Runs inside the original append transaction/serialized state transition. */
export function assertExternalSkillTransition(
  previous: readonly SkillRevisionRecord[],
  next: Pick<SkillRevisionRecord, 'externalSource' | 'nativeBuild'>
): void {
  const source = readSkillExternalSource(next.externalSource);
  if (source && next.nativeBuild)
    throw new SkillError('invalid_revision', 'Skill source cannot be both native and external');
  for (const revision of previous) {
    const original = readSkillExternalSource(revision.externalSource);
    if (
      Boolean(original) !== Boolean(source) ||
      (original &&
        source &&
        (original.owner.kind !== source.owner.kind ||
          original.owner.id !== source.owner.id ||
          original.itemId !== source.itemId))
    )
      throw new SkillError(
        'invalid_revision',
        'Skill source identity cannot change between revisions'
      );
  }
}
