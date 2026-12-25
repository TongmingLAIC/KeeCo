import type { ArtifactService } from '@keeco/artifacts';
import { assetLocalization, localizedAsset } from '@keeco/contracts';
import type { Principal } from '@keeco/contracts';
import {
  importManifestPackage,
  parseAgentPluginPackage,
  toBundlePackageSupply,
  toStandardPackageSupply
} from '@keeco/imports';
import {
  type StandardActor,
  type StandardPackageSupply,
  type StandardPluginService,
  type StandardRevision
} from '@keeco/plugin-platform';
import {
  type AgentAuthoringService,
  fingerprintSpec,
  validateAgentSpec
} from '@keeco/agent-platform';
import {
  canonicalSkillManifest,
  MAX_SKILL_ASSET_BYTES,
  sha256Digest,
  type SkillManifest,
  type SkillService,
  SkillError
} from '@keeco/skills';
import { readSkillAssetContent, storeSkillAsset } from './skill-assets.js';
import { z } from 'zod';

export const creatorReviewKind = z.enum(['agent', 'skill', 'plugin']);
export const creatorReviewId = z.uuidv7().refine((id) => id === id.toLowerCase());
export const creatorReviewWorkId = z.string().min(1).max(256);
export const creatorReviewQuery = z.object({
  beforeId: creatorReviewId.optional(),
  kind: creatorReviewKind.optional(),
  workId: creatorReviewWorkId.optional()
});
export type ReviewKind = z.infer<typeof creatorReviewKind>;
export type Actor = { tenantId: string; userId: string };
export type ReviewSnapshot =
  | {
      kind: 'agent';
      spec: Awaited<ReturnType<AgentAuthoringService['getDraft']>>['spec'];
      issues: ReturnType<typeof validateAgentSpec>;
      attachmentRequired: boolean;
    }
  | {
      kind: 'skill';
      manifest: SkillManifest;
      revisionId: string;
      entry: string;
      profile: Pick<SkillManifest, 'name' | 'description' | 'i18n'>;
    }
  | { kind: 'plugin'; revision: ReviewPluginRevision };
export type ReviewPluginRevision = Pick<
  StandardRevision,
  'format' | 'tenantId' | 'packageKey' | 'digest' | 'directories' | 'originalManifest' | 'assets'
>;
export type CapturedReview = {
  snapshot: ReviewSnapshot;
  workId: string;
  version: string;
  title: string;
};

export class CreatorReviewError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

export const standardActor = (actor: Actor): StandardActor => ({
  tenantId: actor.tenantId,
  subjectId: actor.userId,
  subjectKind: 'user'
});

export interface ReviewAssets {
  agents: AgentAuthoringService;
  skills: SkillService;
  plugins: StandardPluginService | null;
  artifacts: ArtifactService | null;
}

function titleOf(asset: Parameters<typeof localizedAsset>[0], fallback: string) {
  return localizedAsset(asset, 'zh-CN').name.trim() || fallback;
}

export async function captureReview(
  assets: ReviewAssets,
  actor: Actor,
  kind: ReviewKind,
  id: string,
  owner: import('@keeco/contracts').PluginOwner | undefined
): Promise<CapturedReview> {
  if (kind === 'agent') {
    const agent = await assets.agents.getAgent(actor.tenantId, id);
    if (agent.createdBy !== actor.userId)
      throw new CreatorReviewError(404, '找不到自己的智能体作品。');
    const draft = await assets.agents.getDraft(actor.tenantId, id);
    const issues = validateAgentSpec(draft.spec);
    return {
      snapshot: {
        kind,
        spec: draft.spec,
        issues,
        attachmentRequired: Boolean(agent.boundWorkflowId)
      },
      workId: id,
      version: String(draft.version),
      title: titleOf(draft.spec.metadata, titleOf(agent, id))
    };
  }
  if (kind === 'skill') {
    const { skill, revision, manifest } = await captureAuthoredSkill(assets.skills, actor, id);
    const entry = manifest.entry
      ? await readSkillAssetContent(
          assets.skills,
          assets.artifacts,
          actor.tenantId,
          manifest.assets!.find((asset) => asset.path === manifest.entry)!.contentDigest,
          revision.id
        )
      : (manifest.instructionTemplate ?? '');
    return {
      snapshot: {
        kind,
        manifest,
        revisionId: revision.id,
        entry,
        profile: assetLocalization(skill)
      },
      workId: id,
      version: String(revision.revisionNumber),
      title: titleOf(skill, skill.key)
    };
  }

  return captureAuthoredPlugin(assets.plugins, actor, id, owner);
}

export async function captureAuthoredSkill(
  skills: ReviewAssets['skills'],
  actor: Actor,
  id: string,
  local?: { ownerId: string; revisionId?: string | undefined }
) {
  const skill = await skills.getSkill(actor.tenantId, { id });
  if (skill.createdBy !== actor.userId || skill.tenantId !== actor.tenantId || skill.id !== id)
    throw new CreatorReviewError(404, '找不到自己的技能作品。');
  if (
    skill.status !== 'active' ||
    !skill.latestRevisionId ||
    (local?.revisionId && local.revisionId !== skill.latestRevisionId)
  )
    throw new CreatorReviewError(409, '请先保存一份可用的技能版本。');
  if (local) {
    const proof = skill.creation;
    if (
      proof
        ? proof.creator.kind !== 'local-owner' ||
          proof.creator.id !== local.ownerId ||
          proof.scope.userId !== actor.userId ||
          proof.scope.tenantId !== actor.tenantId
        : (await skills.listRevisions(actor.tenantId, id)).some(
            (rev) => rev.importedSource || rev.externalSource
          )
    )
      throw new CreatorReviewError(404, '找不到自己的技能作品。');
  }
  const revision = await skills.getRevision(actor.tenantId, skill.latestRevisionId);
  if (
    revision.tenantId !== actor.tenantId ||
    revision.skillId !== id ||
    revision.id !== skill.latestRevisionId ||
    (local && (revision.importedSource || revision.createdBy !== actor.userId))
  )
    throw new CreatorReviewError(404, '找不到自己的技能作品。');
  if (
    revision.status !== 'ready' ||
    revision.revoked ||
    !revision.manifest ||
    revision.externalSource
  )
    throw new CreatorReviewError(409, '当前技能版本无法提交，请保存一份可用的自创版本。');
  const { manifest, digest } = canonicalSkillManifest(revision.manifest as SkillManifest);
  if (revision.manifestDigest !== digest) throw new CreatorReviewError(409, '技能版本校验失败。');
  return { skill, revision, manifest };
}

export async function captureAuthoredPlugin(
  plugins: Pick<StandardPluginService, 'listRevisions'> | null,
  actor: Actor,
  id: string,
  owner: import('@keeco/contracts').PluginOwner | undefined
) {
  if (!plugins || !owner) throw new CreatorReviewError(409, '当前环境无法读取个人插件目录。');
  const revisions = await plugins.listRevisions(standardActor(actor));
  const revision = revisions.find((item) => item.packageId === id);
  const madeHere = (item: StandardRevision) =>
    item.owner.kind === owner.kind &&
    item.owner.id === owner.id &&
    (item.acquisition?.channel === 'authored' || item.acquisition?.channel === 'generated');
  if (
    !revision ||
    revision.owner.kind !== owner.kind ||
    revision.owner.id !== owner.id ||
    (!madeHere(revision) &&
      !(
        revision.acquisition?.channel === 'local' &&
        revisions.some((item) => item.packageKey === revision.packageKey && madeHere(item))
      ))
  )
    throw new CreatorReviewError(404, '在个人插件目录中找不到自行编写的此版本。');
  return {
    snapshot: { kind: 'plugin' as const, revision },
    workId: revision.packageKey,
    version: String(revision.sequence),
    title: revision.packageKey
  };
}

export async function prepareAgentDraft(
  agents: AgentAuthoringService,
  target: Actor,
  snapshot: Extract<ReviewSnapshot, { kind: 'agent' }>,
  principal: Principal | undefined,
  submissionId: string,
  previousId: string | null
) {
  // Workflow bindings are tenant resources. The reviewer binds an enterprise workflow in the editor.
  const spec = structuredClone(snapshot.spec);
  if ('workflowId' in spec) delete spec.workflowId;
  const agentId =
    previousId ??
    (
      await agents.createAgent(
        {
          tenantId: target.tenantId,
          actor: target.userId,
          name: spec.metadata.name,
          spec,
          idempotencyKey: 'enterprise-review:' + submissionId
        },
        principal
      )
    ).agent.id;
  const current = await agents.getDraft(target.tenantId, agentId);
  if (!previousId && current.digest === fingerprintSpec(spec).digest) return current;
  return agents.updateDraft({
    tenantId: target.tenantId,
    agentId,
    actor: target.userId,
    expectedVersion: current.version,
    spec,
    boundWorkflowId: null
  });
}

export async function readReviewArtifact(
  artifacts: ArtifactService,
  tenantId: string,
  id: string,
  size: number,
  digest: string
) {
  const { stream } = await artifacts.open(tenantId, id);
  const chunks: Uint8Array[] = [];
  let received = 0;
  for await (const chunk of stream) {
    received += chunk.byteLength;
    if (received > size) throw new CreatorReviewError(409, '作品文件大小校验失败。');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks, received);
  if (received !== size || sha256Digest(bytes) !== digest)
    throw new CreatorReviewError(409, '作品文件摘要校验失败。');
  return bytes;
}

export function reviewSkillDigests(manifest: SkillManifest) {
  return [
    ...new Set([
      ...(manifest.assets?.map((asset) => asset.contentDigest) ?? []),
      manifest.inputSchemaDigest,
      manifest.outputSchemaDigest
    ])
  ].filter(
    (digest) =>
      digest !== sha256Digest('{}') ||
      manifest.assets?.some((asset) => asset.contentDigest === digest)
  );
}

export async function reviewSkillFiles(
  { skills, artifacts }: Pick<ReviewAssets, 'skills' | 'artifacts'>,
  tenantId: string,
  manifest: SkillManifest
) {
  const files = new Map<string, Buffer>();
  for (const hash of reviewSkillDigests(manifest)) {
    const meta = await skills.getAssetMeta(tenantId, hash);
    const file = await artifacts?.findLiveByDigest(tenantId, hash);
    if (
      !meta ||
      !file ||
      !artifacts ||
      meta.sizeBytes > MAX_SKILL_ASSET_BYTES ||
      meta.sizeBytes !== file.sizeBytes
    )
      throw new CreatorReviewError(409, '本机缺少此技能版本引用的文件，请保存后重试。');
    files.set(hash, await readReviewArtifact(artifacts, tenantId, file.id, meta.sizeBytes, hash));
  }
  return files;
}

export async function publishSkill(
  assets: ReviewAssets,
  target: Actor,
  sourceTenantId: string,
  workId: string,
  snapshot: Extract<ReviewSnapshot, { kind: 'skill' }>,
  expectedLatestRevisionId: string | null
) {
  const { manifest, profile } = snapshot;
  const key =
    'employee-' +
    (sourceTenantId.startsWith('desktop:')
      ? sha256Digest(sourceTenantId + '\0' + workId).slice(7, 39)
      : workId);
  const skill = await assets.skills.getSkill(target.tenantId, { key }).catch((error: unknown) => {
    if (!(error instanceof SkillError) || error.code !== 'skill_not_found') throw error;
    return assets.skills.createSkill({
      ...profile,
      name: profile.name ?? key,
      tenantId: target.tenantId,
      actor: target.userId,
      key
    });
  });
  // Use the original digests and bytes, including referenced input and output schemas.
  for (const digest of reviewSkillDigests(manifest)) {
    const meta = await assets.skills.getAssetMeta(sourceTenantId, digest);
    const artifact = await assets.artifacts?.findLiveByDigest(sourceTenantId, digest);
    if (!meta || !artifact || !assets.artifacts || meta.sizeBytes > MAX_SKILL_ASSET_BYTES)
      throw new CreatorReviewError(409, '缺少送审版本的技能文件，请让作者重新保存。');
    const bytes = await readReviewArtifact(
      assets.artifacts,
      sourceTenantId,
      artifact.id,
      meta.sizeBytes,
      digest
    );
    await storeSkillAsset(assets.artifacts, assets.skills, target, bytes, meta.mediaType, digest);
  }
  return (
    await assets.skills.publishRevision({
      tenantId: target.tenantId,
      skillId: skill.id,
      actor: target.userId,
      manifest,
      profile,
      expectedLatestRevisionId,
      replayCommittedEdit: true
    })
  ).revision;
}

export const maxReviewPluginBytes = 64 * 1024 * 1024;

export async function reviewPluginFiles(
  artifacts: ArtifactService,
  revision: ReviewPluginRevision
) {
  if (revision.assets.reduce((size, asset) => size + asset.sizeBytes, 0) > maxReviewPluginBytes)
    throw new CreatorReviewError(422, '插件文件总大小超过 64 MB。');
  const files: { path: string; content: Uint8Array }[] = [];
  for (const asset of revision.assets) {
    files.push({
      path: asset.path,
      content: await readReviewArtifact(
        artifacts,
        revision.tenantId,
        asset.artifactId,
        asset.sizeBytes,
        asset.digest
      )
    });
  }
  return files;
}

export function parseReviewPlugin(
  revision: Pick<ReviewPluginRevision, 'format' | 'directories' | 'packageKey' | 'digest'>,
  files: Awaited<ReturnType<typeof reviewPluginFiles>>
) {
  let supply: StandardPackageSupply;
  if (revision.format === 'keeco-manifest') {
    supply = importManifestPackage(files, revision.directories).supply;
  } else if (revision.format === 'bundle') {
    supply = toBundlePackageSupply(files);
  } else {
    const parsed = parseAgentPluginPackage({
      market: 'agent-plugins',
      files,
      directories: revision.directories
    });
    if (!parsed.ok) throw new CreatorReviewError(422, '插件包未通过原格式校验。');
    supply = toStandardPackageSupply(parsed.pkg);
  }
  if (supply.packageKey !== revision.packageKey || supply.digest !== revision.digest)
    throw new CreatorReviewError(409, '插件包与送审版本不一致。');
  return supply;
}

export async function preparePlugin(
  assets: ReviewAssets,
  target: Actor,
  revision: ReviewPluginRevision,
  submissionId: string,
  previousRevision: string | null
) {
  if (!assets.plugins || !assets.artifacts)
    throw new CreatorReviewError(409, '当前环境无法导入插件。');
  const actor = standardActor(target);
  await assets.plugins.assertAction(actor, 'import', { packageKey: revision.packageKey });
  const lineage = (await assets.plugins.listRevisions(actor)).filter(
    (item) => item.packageKey === revision.packageKey
  );
  const head = previousRevision && lineage.find((item) => item.packageId === previousRevision);
  if (lineage.length && !head && lineage[0]?.digest !== revision.digest)
    throw new CreatorReviewError(409, '企业目录已存在同名插件，请调整插件标识后重新提交。');
  const supply = parseReviewPlugin(revision, await reviewPluginFiles(assets.artifacts, revision));
  return assets.plugins.importPackage(
    actor,
    supply,
    'enterprise-review:' + submissionId,
    head ? head.digest : null
  );
}

export async function previewPluginFile(
  assets: ReviewAssets,
  revision: ReviewPluginRevision,
  path: string
) {
  const file = revision.assets.find((item) => item.path === path);
  if (!file || !assets.artifacts) throw new CreatorReviewError(404, '找不到此版本的文件。');
  if (file.sizeBytes > 1024 * 1024) throw new CreatorReviewError(422, '此文件超过预览大小限制。');
  const bytes = await readReviewArtifact(
    assets.artifacts,
    revision.tenantId,
    file.artifactId,
    file.sizeBytes,
    file.digest
  );
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new CreatorReviewError(422, '此文件不是 UTF-8 文本。');
  }
}
