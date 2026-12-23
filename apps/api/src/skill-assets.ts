import type { ArtifactService } from '@keeco/artifacts';
import {
  MAX_SKILL_ASSET_BYTES,
  SkillError,
  canonicalSkillManifest,
  type SkillManifest,
  sha256Digest,
  type SkillService
} from '@keeco/skills';

export async function storeSkillAsset(
  artifacts: ArtifactService,
  skills: SkillService,
  actor: { tenantId: string; userId: string },
  bytes: Buffer,
  mediaType: string,
  expectedDigest?: string
) {
  const digest = sha256Digest(bytes);
  if (expectedDigest !== undefined && expectedDigest !== digest)
    throw new SkillError('invalid_manifest', '文件与原修订的摘要不符，请选择原文件。');
  const { tenantId } = actor;
  let record = await artifacts.findLiveByDigest(tenantId, digest);
  if (!record) {
    const key = `skill-asset:${digest}`;
    const previous = await artifacts.findByIdempotencyKey(tenantId, key);
    // A terminal receipt remains immutable. Re-uploading the original bytes
    // repairs old metadata-only uploads and artifacts retired since publication.
    const retired = previous?.status === 'deleted' || previous?.status === 'failed';
    const saved = await artifacts.put({
      tenantId,
      name: 'skill-asset',
      mediaType,
      createdBy: actor.userId,
      expectedDigest: digest,
      ...(retired ? {} : { idempotencyKey: key }),
      content: (async function* () {
        yield bytes;
      })()
    });
    record = saved.record;
  }
  if (
    record.digest !== digest ||
    record.sizeBytes !== bytes.length ||
    record.status !== 'available'
  )
    throw new SkillError('skill_bytes_missing', '技能资产写入未完成，请重试。');
  const { meta, created } = await skills.registerAssetMeta({
    tenantId,
    actor: actor.userId,
    contentDigest: digest,
    mediaType,
    sizeBytes: bytes.length
  });
  if (created) return meta;
  const existing = await skills.getAssetMeta(tenantId, digest);
  if (!existing || existing.sizeBytes !== bytes.length)
    throw new SkillError('skill_bytes_missing', '技能资产记录与原文不匹配。');
  return existing;
}

export async function readSkillAssetContent(
  skills: SkillService,
  artifacts: ArtifactService | null | undefined,
  tenantId: string,
  digest: string,
  revisionId?: string,
  editingRevoked = false
): Promise<string> {
  const revision = revisionId ? await skills.getRevision(tenantId, revisionId) : undefined;
  const canonical = revision?.manifest
    ? canonicalSkillManifest(revision.manifest as SkillManifest)
    : null;
  if (canonical && canonical.digest !== revision?.manifestDigest)
    throw new SkillError('skill_bytes_missing', '技能修订校验失败。');
  const manifest = canonical?.manifest;
  const entry = manifest?.assets?.find((asset) => asset.contentDigest === digest);
  const schema =
    !!manifest && [manifest.inputSchemaDigest, manifest.outputSchemaDigest].includes(digest);
  if (revision) {
    if (revision.revoked && !editingRevoked)
      throw new SkillError('skill_revoked', '当前技能修订已停用。');
    if (revision.status !== 'ready' || (!entry && !schema))
      throw new SkillError('skill_not_found', '此修订未引用该资产。');
  }

  if (revision?.externalSource && entry)
    return (await skills.readInstruction(tenantId, revision.id, { path: entry.path })).text;
  const meta = await skills.getAssetMeta(tenantId, digest);
  if (!meta) {
    // Instruction-only creation and import historically pinned the exact bytes
    // of {} without uploading a separate blob. Never infer any other schema.
    if (schema && digest === sha256Digest('{}')) return '{}';
    if (
      entry &&
      revision &&
      (await skills.getSkill(tenantId, { id: revision.skillId })).createdBy.startsWith('system:')
    )
      return (await skills.readInstruction(tenantId, revision.id, { path: entry.path })).text;
    throw new SkillError('skill_not_found', '技能资产不存在。');
  }
  if (!artifacts) throw new SkillError('skill_unavailable', '技能资产存储不可用。');
  const record = await artifacts.findLiveByDigest(tenantId, digest);
  if (!record && schema && digest === sha256Digest('{}')) return '{}';
  if (!record || record.sizeBytes !== meta.sizeBytes || record.sizeBytes > MAX_SKILL_ASSET_BYTES)
    throw new SkillError('skill_bytes_missing', '缺少可验证的技能资产，请重新上传原文件。');
  const { stream } = await artifacts.open(tenantId, record.id);
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of stream) {
    length += chunk.byteLength;
    if (length > record.sizeBytes)
      throw new SkillError('skill_bytes_missing', '技能资产大小不匹配。');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks, length);
  if (length !== meta.sizeBytes || sha256Digest(bytes) !== digest)
    throw new SkillError('skill_bytes_missing', '技能资产校验失败。');
  return bytes.toString('utf8');
}
