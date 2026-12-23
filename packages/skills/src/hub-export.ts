import { canonicalSkillManifest, sha256Digest, type SkillManifest } from './manifest.js';
import { SkillHubError } from './hub-contracts.js';
import type { SkillArtifactAccess } from './instruction.js';
import type { SkillService } from './service.js';
import { parseDocument, stringify } from 'yaml';
import { localizedText } from '@keeco/contracts';

/** Preserve instruction body and every asset byte; only package metadata changes on publication. */
export async function exportCommunitySkill(input: {
  skills: SkillService;
  artifacts: SkillArtifactAccess;
  tenantId: string;
  skillId: string;
  revisionId: string;
  slug: string;
  version: string;
}) {
  const skill = await input.skills.getSkill(input.tenantId, { id: input.skillId });
  const revision = await input.skills.getRevision(input.tenantId, input.revisionId);
  if (
    skill.status !== 'active' ||
    revision.skillId !== skill.id ||
    revision.revoked ||
    revision.status !== 'ready'
  )
    throw new SkillHubError(
      'hub_invalid_request',
      'A current readable skill revision is required.'
    );
  const canonical = canonicalSkillManifest(revision.manifest as SkillManifest);
  const document = await input.skills.readInstruction(input.tenantId, revision.id);
  const files: Array<{ path: string; contentBase64: string }> = [];
  let total = 0;
  for (const asset of canonical.manifest.assets ?? []) {
    if (asset.path === 'SKILL.md') continue;
    const proof = await input.artifacts.liveArtifactByDigest(input.tenantId, asset.contentDigest);
    if (!proof || proof.sizeBytes !== asset.sizeBytes)
      throw new SkillHubError('hub_artifact_unavailable', 'A skill attachment is unavailable.');
    const reader = await input.artifacts.openArtifact(input.tenantId, proof.artifactId, {
      signal: AbortSignal.timeout(15000)
    });
    const parts: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const part = await reader.next();
        if (part.done) break;
        size += part.value.length;
        if (size > asset.sizeBytes)
          throw new SkillHubError('hub_digest_mismatch', 'Attachment size changed.');
        parts.push(part.value);
      }
    } finally {
      await reader.close();
    }
    const bytes = Buffer.concat(parts);
    if (size !== asset.sizeBytes || sha256Digest(bytes) !== asset.contentDigest)
      throw new SkillHubError('hub_digest_mismatch', 'Attachment content changed.');
    total += bytes.length;
    if (total > 16 * 1024 * 1024)
      throw new SkillHubError(
        'hub_package_too_large',
        'Skill exceeds the community package limit.'
      );
    files.push({ path: asset.path, contentBase64: bytes.toString('base64') });
  }
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(document.text);
  const parsed = match ? parseDocument(match[1]!, { uniqueKeys: true }) : null;
  if (parsed?.errors.length || parsed?.warnings.length)
    throw new SkillHubError('hub_entry_invalid', 'Invalid skill frontmatter.');
  const metadata: unknown = parsed?.toJS({ maxAliasCount: 32 });
  const name = localizedText(skill.name);
  const description = localizedText(skill.description) || name;
  const summary = description.replace(/\s+/g, ' ').trim().slice(0, 300);
  const entry = `---\n${stringify({
    ...(metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {}),
    name: input.slug.replaceAll('.', '-').replaceAll('_', '-'),
    description,
    version: input.version,
    ...(skill.i18n ? { i18n: skill.i18n } : {})
  })}---\n${match ? match[2] : document.text}`;
  const bytes = Buffer.from(entry);
  if (bytes.length > 64 * 1024 || total + bytes.length > 16 * 1024 * 1024)
    throw new SkillHubError('hub_package_too_large', 'Export exceeds the skill package limits.');
  files.unshift({ path: 'SKILL.md', contentBase64: bytes.toString('base64') });
  return {
    skill,
    revision,
    files,
    name,
    summary,
    description,
    entryContentDigest: sha256Digest(bytes)
  };
}
