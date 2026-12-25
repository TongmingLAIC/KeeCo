import { createHash } from 'node:crypto';
import { assetLocalization, assetLocalizationSchema, localizedAsset } from '@keeco/contracts';
import { decodePluginFiles, pluginFilesSchema } from '@keeco/plugins/composition/plugin-upload';
import { isAgentSpecIdentity, parseAgentSpec, validateAgentSpec } from '@keeco/agent-platform';
import {
  canonicalSkillManifest,
  MAX_SKILL_ASSET_BYTES,
  sha256Digest,
  type SkillManifest
} from '@keeco/skills';
import { z } from 'zod';
import {
  captureReview,
  CreatorReviewError,
  creatorReviewId,
  creatorReviewQuery,
  creatorReviewWorkId,
  maxReviewPluginBytes,
  parseReviewPlugin,
  readReviewArtifact,
  reviewPluginFiles,
  reviewSkillDigests,
  type Actor,
  type CapturedReview,
  type ReviewAssets,
  type ReviewKind
} from './enterprise-creator-review-assets.js';
import { storeSkillAsset } from './skill-assets.js';

export const creatorReviewDevicePath = '/api/v1/device-resources/creator-reviews';
export const creatorReviewTransferLimit = 96 * 1024 * 1024;
export const creatorReviewDeviceList = creatorReviewQuery
  .strict()
  .extend({ hostId: creatorReviewId });

const digestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const sourceVersion = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const transfer = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('agent'),
    workId: creatorReviewId,
    version: sourceVersion,
    spec: z.record(z.string(), z.unknown()),
    attachmentRequired: z.boolean()
  }),
  z.strictObject({
    kind: z.literal('skill'),
    workId: creatorReviewId,
    version: sourceVersion,
    revisionId: creatorReviewId,
    manifest: z.record(z.string(), z.unknown()),
    profile: assetLocalizationSchema,
    files: pluginFilesSchema.max(128).or(z.tuple([]))
  }),
  z.strictObject({
    kind: z.literal('plugin'),
    version: sourceVersion,
    packageKey: creatorReviewWorkId,
    digest: digestSchema,
    format: z.enum(['bundle', 'agent-plugins', 'keeco-manifest']),
    directories: z.array(z.string().min(1).max(1024)).max(4096),
    files: pluginFilesSchema
  })
]);
type DeviceTransfer = z.infer<typeof transfer>;

export const creatorReviewDeviceSubmit = z.strictObject({
  hostId: creatorReviewId,
  tenantId: creatorReviewWorkId,
  transfer
});

/** The host reference groups a person's desktop versions. Only the authenticated account grants access. */
export const desktopReviewSource = (accountId: string, hostId: string) =>
  'desktop:' + accountId + ':' + hostId;

export function deviceTransferDigest(input: DeviceTransfer) {
  return 'sha256:' + createHash('sha256').update(JSON.stringify(input)).digest('hex');
}

export async function captureDesktopReview(
  assets: ReviewAssets,
  owner: Actor & { ownerId: string },
  kind: ReviewKind,
  sourceId: string
): Promise<DeviceTransfer> {
  const { snapshot, workId, version } = await captureReview(assets, owner, kind, sourceId, {
    kind: 'local-owner',
    id: owner.ownerId
  });
  if (snapshot.kind === 'agent') {
    return transfer.parse({
      kind,
      workId,
      version: Number(version),
      spec: snapshot.spec,
      attachmentRequired: snapshot.attachmentRequired
    });
  }
  if (!assets.artifacts) throw new CreatorReviewError(409, '本机作品文件存储暂不可用。');
  if (snapshot.kind === 'skill') {
    const files = [];
    for (const digest of reviewSkillDigests(snapshot.manifest)) {
      const meta = await assets.skills.getAssetMeta(owner.tenantId, digest);
      const file = await assets.artifacts.findLiveByDigest(owner.tenantId, digest);
      if (!meta || !file || meta.sizeBytes > MAX_SKILL_ASSET_BYTES)
        throw new CreatorReviewError(409, '本机缺少此技能版本引用的文件，请保存后重试。');
      const bytes = await readReviewArtifact(
        assets.artifacts,
        owner.tenantId,
        file.id,
        meta.sizeBytes,
        digest
      );
      files.push({ path: digest, contentBase64: bytes.toString('base64') });
    }
    return transfer.parse({
      kind,
      workId,
      version: Number(version),
      revisionId: snapshot.revisionId,
      manifest: snapshot.manifest,
      profile: snapshot.profile,
      files
    });
  }
  const { revision } = snapshot;
  const files = await reviewPluginFiles(assets.artifacts, revision);
  return transfer.parse({
    kind,
    version: Number(version),
    packageKey: revision.packageKey,
    digest: revision.digest,
    format: revision.format ?? 'agent-plugins',
    directories: revision.directories,
    files: files.map(({ path, content }) => ({
      path,
      contentBase64: Buffer.from(content).toString('base64')
    }))
  });
}

/** All desktop bytes are untrusted input. Recheck them with the enterprise's own parsers before review. */
export async function stageDesktopReview(
  assets: ReviewAssets,
  source: Actor,
  input: DeviceTransfer
): Promise<CapturedReview> {
  const version = String(input.version);
  if (input.kind === 'agent') {
    if (Buffer.byteLength(JSON.stringify(input.spec)) > 1024 * 1024)
      throw new CreatorReviewError(413, '智能体草稿超过送审大小限制。');
    const spec = parseAgentSpec(input.spec);
    if (!isAgentSpecIdentity(spec)) throw new CreatorReviewError(422, '智能体定义格式无效。');
    return {
      workId: input.workId,
      version,
      title: localizedAsset(spec.metadata, 'zh-CN').name || input.workId,
      snapshot: {
        kind: 'agent',
        spec,
        issues: validateAgentSpec(spec),
        attachmentRequired: input.attachmentRequired || ('workflowId' in spec && !!spec.workflowId)
      }
    };
  }

  const artifacts = assets.artifacts;
  if (!artifacts) throw new CreatorReviewError(503, '企业作品文件存储暂不可用。');
  if (input.kind === 'skill') {
    let manifest: SkillManifest;
    try {
      ({ manifest } = canonicalSkillManifest(input.manifest as unknown as SkillManifest));
    } catch {
      throw new CreatorReviewError(422, '技能清单格式无效。');
    }
    const digests = reviewSkillDigests(manifest);
    const files = new Map(
      decodePluginFiles(input.files).map(({ path, content }) => [path, Buffer.from(content)])
    );
    if (files.size !== input.files.length || files.size !== digests.length)
      throw new CreatorReviewError(422, '技能文件清单与送审版本不一致。');
    let entry = manifest.instructionTemplate ?? '';
    const entryDigest = manifest.assets?.find(
      (item) => item.path === manifest.entry
    )?.contentDigest;
    const prepared = digests.map((digest) => {
      const bytes = files.get(digest);
      if (!bytes || bytes.length > MAX_SKILL_ASSET_BYTES || sha256Digest(bytes) !== digest)
        throw new CreatorReviewError(422, '技能文件大小或摘要与送审版本不一致。');
      const matching = manifest.assets?.filter((item) => item.contentDigest === digest);
      if (matching?.some((asset) => asset.sizeBytes !== bytes.length))
        throw new CreatorReviewError(422, '技能文件大小与清单不符。');
      try {
        if (digest === manifest.inputSchemaDigest || digest === manifest.outputSchemaDigest)
          JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        if (entryDigest === digest) entry = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        throw new CreatorReviewError(422, '技能正文或输入输出定义格式不正确。');
      }
      return { bytes, digest, mediaType: matching?.[0]?.mediaType ?? 'application/json' };
    });
    for (const file of prepared)
      await storeSkillAsset(
        artifacts,
        assets.skills,
        source,
        file.bytes,
        file.mediaType,
        file.digest
      );
    const profile = assetLocalization(input.profile);
    return {
      workId: input.workId,
      version,
      title: localizedAsset(profile, 'zh-CN').name || input.workId,
      snapshot: { kind: 'skill', manifest, revisionId: input.revisionId, entry, profile }
    };
  }

  if (!assets.plugins) throw new CreatorReviewError(503, '企业插件目录暂不可用。');
  const files = decodePluginFiles(input.files);
  if (files.reduce((size, file) => size + file.content.byteLength, 0) > maxReviewPluginBytes)
    throw new CreatorReviewError(413, '插件文件总大小超过 64 MB。');
  let supply: ReturnType<typeof parseReviewPlugin>;
  try {
    supply = parseReviewPlugin(input, files);
  } catch (error) {
    if (error instanceof CreatorReviewError) throw error;
    throw new CreatorReviewError(422, '插件包未通过原格式校验。');
  }
  const staged = [];
  for (const file of supply.files) {
    const receipt =
      (await artifacts.findLiveByDigest(source.tenantId, file.digest)) ??
      (
        await artifacts.put({
          tenantId: source.tenantId,
          name: 'creator-review-' + file.digest.slice(7),
          mediaType: file.mediaType,
          createdBy: source.userId,
          expectedDigest: file.digest,
          idempotencyKey: 'creator-review:' + file.digest,
          content: (async function* () {
            yield file.content;
          })()
        })
      ).record;
    if (receipt.status !== 'available' || receipt.sizeBytes !== file.content.byteLength)
      throw new CreatorReviewError(409, '企业暂未确认收到全部插件文件，请重试。');
    staged.push({
      path: file.path,
      artifactId: receipt.id,
      digest: file.digest,
      sizeBytes: receipt.sizeBytes
    });
  }
  return {
    workId: input.packageKey,
    version,
    title: input.packageKey,
    snapshot: {
      kind: 'plugin',
      revision: {
        tenantId: source.tenantId,
        format: supply.format,
        packageKey: supply.packageKey,
        digest: supply.digest,
        directories: supply.directories,
        originalManifest: supply.originalManifest,
        assets: staged
      }
    }
  };
}
