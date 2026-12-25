import { NATIVE_SKILL_PRODUCER } from '@keeco/contracts';
import type { Principal, OwnerScopeRef } from '@keeco/contracts';
import { isEntityId } from '@keeco/ids';
import {
  canonicalSkillManifest,
  instructionAsset,
  sha256Digest,
  type SkillManifest
} from './manifest.js';
import { SkillError } from './types.js';

export { NATIVE_SKILL_PRODUCER };
export interface SkillCreationEvidence {
  schemaVersion: 1;
  producer: typeof NATIVE_SKILL_PRODUCER;
  creator: { kind: 'account' | 'local-owner'; id: string };
  scope: OwnerScopeRef;
  initialManifestDigest: string;
}
export interface SkillNativeBuild {
  schemaVersion: 1;
  producer: typeof NATIVE_SKILL_PRODUCER;
  validator: 'inline-instruction-v1';
  author: SkillCreationEvidence['creator'];
  scope: OwnerScopeRef;
  skillId: string;
  revisionId: string;
  predecessorRevisionId: string | null;
  manifestDigest: string;
  entryContentDigest: string;
  sourceDigest: string;
}
export function nativeSkillAuthor(principal: Principal, tenantId: string, actor: string) {
  if (
    (principal.kind !== 'account' && principal.kind !== 'local-owner') ||
    principal.scope.tenantId !== tenantId ||
    principal.scope.userId !== actor
  )
    throw new SkillError('skill_forbidden', 'Authenticated Skill author scope is required.');
  const id = principal.kind === 'account' ? principal.accountId : principal.ownerId;
  if (!isEntityId(id))
    throw new SkillError('skill_forbidden', 'Authoritative owner identity is required.');
  return { kind: principal.kind, id };
}
/** Exact supported native authoring contract. Other complete closures remain intact in
 * the domain but need their own verifier before developer-source publication. */
export function validateNativeSkill(manifest: SkillManifest) {
  const knownFields = new Set([
    'name',
    'label',
    'description',
    'summary',
    'i18n',
    'instructionTemplate',
    'inputSchemaDigest',
    'outputSchemaDigest',
    'pluginKeys',
    'operations',
    'assets',
    'entry',
    'authoringExecution',
    'schemaVersion',
    'nameZh',
    'nameEn',
    'descriptionZh',
    'descriptionEn',
    'originalText'
  ]);
  if (
    !manifest ||
    typeof manifest !== 'object' ||
    Array.isArray(manifest) ||
    Object.keys(manifest).some((key) => !knownFields.has(key))
  )
    throw new SkillError(
      'invalid_manifest',
      'Unknown Skill declarations cannot be dropped during native validation.'
    );
  // An inline entry must have no asset entry selector. Even an empty selector
  // changes the historical canonical digest wire, omitting the inline bytes.
  // Reject before compatibility routing; never change persisted legacy digests.
  if (
    typeof manifest.instructionTemplate === 'string' &&
    manifest.instructionTemplate.trim() !== '' &&
    manifest.entry !== undefined
  )
    throw new SkillError(
      'invalid_manifest',
      'Inline Skill instructions cannot also declare an asset entry.'
    );
  const canonical = canonicalSkillManifest(manifest);
  if (
    ['nameZh', 'nameEn', 'descriptionZh', 'descriptionEn', 'originalText'].some(
      (key) => key in manifest
    ) ||
    ('schemaVersion' in manifest && manifest.schemaVersion !== canonical.schemaVersion) ||
    !canonical.manifest.instructionTemplate ||
    canonical.manifest.assets?.length ||
    canonical.manifest.pluginKeys?.length ||
    canonical.manifest.authoringExecution ||
    canonical.manifest.inputSchemaDigest !== sha256Digest('{}') ||
    canonical.manifest.outputSchemaDigest !== sha256Digest('{}') ||
    JSON.stringify(canonical.manifest.operations) !== '["execute"]'
  )
    throw new SkillError(
      'invalid_revision',
      'This closure requires a complete supported native builder or verified external source.'
    );
  const entry = instructionAsset(canonical.manifest)!;
  return { ...canonical, entry };
}
