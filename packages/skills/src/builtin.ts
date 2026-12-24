import { isDeepStrictEqual } from 'node:util';
import {
  assetLocalization,
  mergeAssetLocalization,
  type AssetLocalization,
  type AssetText
} from '@keeco/contracts';
import {
  canonicalSkillManifest,
  secretLike,
  sha256Digest,
  SKILL_ENTRY_PATH,
  type SkillAssetKind,
  type SkillManifest
} from './manifest.js';
import { SkillError, type SkillRecord } from './types.js';
import type { SkillService } from './service.js';

/** Bytes for a skill-manifest v2 attachment. Instruction entry is supplied separately. */
export interface InstructionSkillFile {
  path: string;
  kind: Exclude<SkillAssetKind, 'instruction'>;
  mediaType: string;
  bytes: Uint8Array;
}

/** Puts content-addressed bytes before a v2 revision is published. */
export interface InstructionSkillArtifacts {
  put(input: {
    tenantId: string;
    name: string;
    mediaType: string;
    content: AsyncIterable<Uint8Array>;
    createdBy: string;
    idempotencyKey?: string;
    expectedDigest?: string;
  }): Promise<{
    record: { id: string; digest: string | null; sizeBytes: number };
    replayed: boolean;
  }>;
}

/** Display metadata uses the same indexed tag fields as imported skill catalogs. */
export function instructionSkillDisplay(input: {
  name: readonly [string, string];
  description: readonly [string, string];
  tags: readonly (readonly [string, string])[];
}): AssetLocalization & { name: string; description: string } {
  return {
    name: input.name[0],
    description: input.description[0],
    i18n: {
      defaultLocale: 'zh-CN',
      translations: Object.fromEntries(
        ['zh-CN', 'en'].map((locale, index) => [
          locale,
          {
            name: input.name[index]!,
            description: input.description[index]!,
            ...Object.fromEntries(
              input.tags.map((tag, position) => [`tags.${position}`, tag[index]!])
            )
          }
        ])
      )
    }
  };
}

/**
 * Create an instruction-only skill under a stable system-owned key, or bring
 * the tenant's existing copy up to the shipped definition. Upgrades go through
 * the ordinary immutable revision owner (a new revision + a profile update),
 * so pinned sessions keep serving their sealed bytes and admissions verify the
 * same digests as manual edits. A copy the admin withdrew (revoked) or
 * archived keeps that decision — the conflict propagates instead of silently
 * resurrecting content.
 */
export async function upsertInstructionSkill(
  service: SkillService,
  input: AssetLocalization & {
    tenantId: string;
    actor: string;
    key: string;
    name: AssetText;
    description: AssetText;
    instruction: string;
    pluginKeys?: readonly string[];
    files?: readonly InstructionSkillFile[];
  },
  artifacts?: InstructionSkillArtifacts | null
): Promise<SkillRecord> {
  const files = input.files ?? [];
  const pluginKeys = input.pluginKeys?.length ? [...input.pluginKeys] : undefined;
  const canonical = instructionSkillManifest(input, pluginKeys, files);
  const localizationPatch = assetLocalization(input);
  const localizationAligned = (current: SkillRecord) =>
    isDeepStrictEqual(
      assetLocalization(current),
      mergeAssetLocalization(current, localizationPatch)
    );
  const existing = files.length === 0 ? await instructionSkillForKey(service, input) : null;
  if (existing !== null) {
    // Creating under an existing key still counts as a store write, so an
    // unchanged or non-upgradeable shipped skill would advance
    // skill_owner_state.revision on every ensure. Inspect existing state first:
    // fail fast when non-upgradeable and skip writes when already current.
    if (
      existing.createdBy !== input.actor ||
      existing.status !== 'active' ||
      (existing.latestRevisionId !== null &&
        (existing.latestRevisionStatus !== 'ready' || existing.latestRevisionRevoked))
    )
      throw new SkillError('skill_key_conflict', 'This system skill key is not upgradeable.');
    if (
      existing.latestRevisionId !== null &&
      existing.latestRevisionDigest === canonical.digest &&
      localizationAligned(existing)
    )
      return existing;
  }
  if (existing === null && !pluginKeys && files.length === 0) {
    try {
      return await service.createFromInstruction(input);
    } catch (error) {
      if (!(error instanceof SkillError) || error.code !== 'skill_key_conflict') throw error;
    }
  }
  if (files.length > 0 && !artifacts)
    throw new SkillError(
      'skill_bytes_missing',
      'Skill reference files require the artifact plane before publication.'
    );
  let skill = await skillForUpsert(service, input);
  if (
    skill.createdBy !== input.actor ||
    skill.status !== 'active' ||
    (skill.latestRevisionId !== null &&
      (skill.latestRevisionStatus !== 'ready' || skill.latestRevisionRevoked))
  )
    throw new SkillError('skill_key_conflict', 'This system skill key is not upgradeable.');
  if (!localizationAligned(skill))
    skill = await service.updateProfile({
      tenantId: input.tenantId,
      skillId: skill.id,
      ...localizationPatch,
      name: localizationPatch.name ?? assetLocalization({ name: input.name }).name ?? '',
      description:
        localizationPatch.description ??
        assetLocalization({ description: input.description }).description ??
        ''
    });
  if (skill.latestRevisionId !== null && skill.latestRevisionDigest === canonical.digest)
    return service.getSkill(input.tenantId, { id: skill.id });
  if (files.length > 0) await publishInstructionFiles(artifacts!, input, files);
  for (let attempt = 0; ; attempt += 1) {
    const current = await service.getSkill(input.tenantId, { id: skill.id });
    if (current.latestRevisionDigest === canonical.digest)
      return service.getSkill(input.tenantId, { id: current.id });
    try {
      await service.publishRevision({
        tenantId: input.tenantId,
        skillId: current.id,
        manifest: canonical.manifest,
        sourceDigest: sha256Digest(input.instruction),
        actor: input.actor,
        expectedLatestRevisionId: current.latestRevisionId
      });
    } catch (error) {
      if (!(error instanceof SkillError) || error.code !== 'skill_conflict' || attempt >= 1)
        throw error;
      continue;
    }
    return service.getSkill(input.tenantId, { id: current.id });
  }
}

export function instructionSkillManifest(
  input: { instruction: string } & AssetLocalization,
  pluginKeys?: string[],
  files: readonly InstructionSkillFile[] = []
) {
  const shared = {
    ...assetLocalization(input),
    inputSchemaDigest: sha256Digest('{}'),
    outputSchemaDigest: sha256Digest('{}'),
    operations: ['execute'],
    ...(pluginKeys ? { pluginKeys } : {})
  };
  if (files.length === 0)
    return canonicalSkillManifest({ ...shared, instructionTemplate: input.instruction });
  if (secretLike(input.instruction))
    throw new SkillError('invalid_manifest', 'instruction looks secret-bearing');
  const instruction = new TextEncoder().encode(input.instruction);
  const assets = [
    {
      path: SKILL_ENTRY_PATH,
      kind: 'instruction' as const,
      mediaType: 'text/markdown',
      bytes: instruction
    },
    ...files.map((file) => {
      if (!/^(references|scripts)\//.test(file.path))
        throw new SkillError(
          'invalid_manifest',
          'attachment files must live under references/ or scripts/'
        );
      return file;
    })
  ];
  const manifest: SkillManifest = {
    ...shared,
    entry: SKILL_ENTRY_PATH,
    assets: assets.map((file) => ({
      path: file.path,
      kind: file.kind,
      mediaType: file.mediaType,
      contentDigest: sha256Digest(file.bytes),
      sizeBytes: file.bytes.byteLength
    }))
  };
  return canonicalSkillManifest(manifest);
}

async function instructionSkillForKey(
  service: SkillService,
  input: { tenantId: string; key: string }
): Promise<SkillRecord | null> {
  try {
    return await service.getSkill(input.tenantId, { key: input.key });
  } catch (error) {
    if (!(error instanceof SkillError) || error.code !== 'skill_not_found') throw error;
    return null;
  }
}

async function skillForUpsert(
  service: SkillService,
  input: AssetLocalization & {
    tenantId: string;
    actor: string;
    key: string;
    name: AssetText;
    description: AssetText;
  }
): Promise<SkillRecord> {
  try {
    return await service.getSkill(input.tenantId, { key: input.key });
  } catch (error) {
    if (!(error instanceof SkillError) || error.code !== 'skill_not_found') throw error;
  }
  try {
    return await service.createSkill({
      ...input,
      ...assetLocalization(input),
      name: assetLocalization(input).name ?? assetLocalization({ name: input.name }).name ?? '',
      description:
        assetLocalization(input).description ??
        assetLocalization({ description: input.description }).description ??
        ''
    });
  } catch (error) {
    if (!(error instanceof SkillError) || error.code !== 'skill_key_conflict') throw error;
    return service.getSkill(input.tenantId, { key: input.key });
  }
}

async function publishInstructionFiles(
  artifacts: InstructionSkillArtifacts,
  input: { tenantId: string; actor: string; instruction: string },
  files: readonly InstructionSkillFile[]
) {
  const instruction = new TextEncoder().encode(input.instruction);
  const assets = [
    {
      path: SKILL_ENTRY_PATH,
      mediaType: 'text/markdown',
      bytes: instruction,
      digest: sha256Digest(instruction)
    },
    ...files.map((file) => ({
      path: file.path,
      mediaType: file.mediaType,
      bytes: file.bytes,
      digest: sha256Digest(file.bytes)
    }))
  ];
  for (const asset of assets) {
    await artifacts.put({
      tenantId: input.tenantId,
      name: `skill-asset/${asset.path}`,
      mediaType: asset.mediaType,
      content: (async function* content() {
        yield asset.bytes;
      })(),
      createdBy: input.actor,
      idempotencyKey: `builtin-skill:${input.tenantId}:${asset.path}:${asset.digest}`,
      expectedDigest: asset.digest
    });
  }
}
