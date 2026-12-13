import { basename, dirname, extname } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { SqliteDatabase } from '@keeco/storage';
import type { ArtifactService } from '@keeco/artifacts';
import { localizedAsset } from '@keeco/contracts';
import { sha256Hex } from '@keeco/contracts/sha256';
import { parseAgentSkill } from '@keeco/imports';
import { stringify } from 'yaml';
import {
  canonicalSkillManifest,
  MAX_SKILL_ASSET_BYTES,
  MAX_SKILL_ENTRY_BYTES,
  secretLike,
  sha256Digest,
  SkillError,
  type SkillAssetEntry,
  type SkillManifest,
  type SkillRecord,
  type SkillService
} from '@keeco/plugins/skills';
import type { LocalActor } from './app-core.js';
import {
  mountResourceDirectory,
  resourceFileName,
  type ResourceFile
} from './local-resource-directory.js';

function version(skill: SkillRecord) {
  return `${skill.latestRevisionId ?? ''}:${skill.updatedAt.toISOString()}`;
}

function skillAsset(file: ResourceFile): SkillAssetEntry {
  const ext = extname(file.path).toLowerCase();
  const code: Record<string, string> = {
    '.py': 'text/x-python',
    '.sh': 'text/x-shellscript',
    '.js': 'text/javascript',
    '.mjs': 'text/javascript',
    '.ts': 'text/x-typescript',
    '.go': 'text/x-go',
    '.sql': 'text/x-sql'
  };
  const entry = file.path === 'SKILL.md';
  const mediaType =
    entry || ext === '.md'
      ? 'text/markdown'
      : (code[ext] ?? (ext === '.json' ? 'application/json' : 'text/plain'));
  new TextDecoder('utf-8', { fatal: true }).decode(file.content);
  return {
    path: file.path,
    kind: entry ? 'instruction' : code[ext] ? 'code' : 'reference',
    mediaType,
    contentDigest: sha256Digest(file.content),
    sizeBytes: file.content.byteLength
  };
}

export async function mountLocalSkillDirectory(options: {
  app: FastifyInstance;
  db: SqliteDatabase;
  root: string;
  service: SkillService;
  artifacts: ArtifactService;
  owner(): Promise<LocalActor | null>;
}) {
  const { app, db, root, service, artifacts, owner } = options;
  const filesFor = async (skill: SkillRecord) => {
    const label = localizedAsset(skill, 'zh-CN');
    const slug = resourceFileName(skill.key.replace(/[._]/gu, '-'), skill.id);
    const revision =
      skill.latestRevisionId && (await service.getRevision(skill.tenantId, skill.latestRevisionId));
    if (revision && revision.status === 'ready' && !revision.revoked && revision.manifest) {
      const manifest = canonicalSkillManifest(revision.manifest as SkillManifest).manifest;
      const entry = (await service.readInstruction(skill.tenantId, revision.id)).text;
      const files: ResourceFile[] = [{ path: 'SKILL.md', content: Buffer.from(entry) }];
      for (const asset of manifest.assets ?? []) {
        if (asset.path === 'SKILL.md') continue;
        const proof = await artifacts.findLiveByDigest(skill.tenantId, asset.contentDigest);
        if (!proof || proof.sizeBytes !== asset.sizeBytes || proof.digest !== asset.contentDigest)
          throw new Error('local_skill_asset_unavailable');
        const { stream } = await artifacts.open(skill.tenantId, proof.id);
        const chunks: Uint8Array[] = [];
        let size = 0;
        for await (const bytes of stream) {
          size += bytes.length;
          if (size > asset.sizeBytes) throw new Error('local_skill_asset_changed');
          chunks.push(bytes);
        }
        const content = Buffer.concat(chunks);
        if (content.length !== asset.sizeBytes || sha256Digest(content) !== asset.contentDigest)
          throw new Error('local_skill_asset_changed');
        files.push({ path: asset.path, content });
      }
      return files;
    }
    return [
      {
        path: 'SKILL.md',
        content: Buffer.from(
          `---\n${stringify({ name: slug, description: label.description || label.name })}---\n`
        )
      }
    ];
  };

  return mountResourceDirectory(
    app,
    db,
    {
      kind: 'skills',
      root,
      marker: (path) => path.includes('/') && basename(path) === 'SKILL.md',
      include: (parts) => !parts.some((part) => ['.git', 'node_modules'].includes(part)),
      async sources(actor) {
        const sources = [];
        for (const skill of await service.listSkills(actor.tenantId)) {
          if (skill.createdBy !== actor.userId || skill.status !== 'active') continue;
          if (
            skill.latestRevisionId &&
            (await service.getRevision(actor.tenantId, skill.latestRevisionId)).externalSource
          )
            continue;
          sources.push({
            id: skill.id,
            version: version(skill),
            path: `${resourceFileName(skill.key, skill.id)}/SKILL.md`,
            files: () => filesFor(skill)
          });
        }
        return sources;
      },
      async adopt(actor, path, files, prior) {
        const entry = files.find((file) => file.path === 'SKILL.md')!;
        if (
          !entry.content.length ||
          entry.content.length > MAX_SKILL_ENTRY_BYTES ||
          files.some((file) => file.content.length > MAX_SKILL_ASSET_BYTES)
        )
          throw new Error('local_skill_resource_limit');
        const instruction = new TextDecoder('utf-8', { fatal: true }).decode(entry.content);
        const parsed =
          instruction.startsWith('---\n') || instruction.startsWith('---\r\n')
            ? parseAgentSkill(entry.content)
            : undefined;
        if (!(parsed?.body ?? instruction).trim() || secretLike(instruction))
          throw new Error('local_skill_instruction_invalid');
        const key = `disk.${sha256Hex(path).slice(0, 40)}`;
        let skill = await service
          .getSkill(actor.tenantId, prior ? { id: prior.id } : { key })
          .catch((error: unknown) => {
            if (error instanceof SkillError && error.code === 'skill_not_found') return null;
            throw error;
          });
        if ((prior && !skill) || (skill && skill.createdBy !== actor.userId))
          throw new Error('local_skill_identity_changed');
        const previous = skill && localizedAsset(skill, 'zh-CN');
        const name = parsed?.name ?? previous?.name ?? (basename(dirname(path)) || '本机技能');
        const description = String(parsed?.metadata.description ?? previous?.description ?? '');
        const manifest = canonicalSkillManifest({
          name,
          description,
          entry: 'SKILL.md',
          assets: files.map(skillAsset),
          inputSchemaDigest: sha256Digest('{}'),
          outputSchemaDigest: sha256Digest('{}'),
          operations: ['execute']
        });
        for (const file of files) {
          const digest = sha256Digest(file.content);
          if (await artifacts.findLiveByDigest(actor.tenantId, digest)) continue;
          await artifacts.put({
            tenantId: actor.tenantId,
            createdBy: actor.userId,
            name: basename(file.path),
            mediaType: manifest.manifest.assets!.find((asset) => asset.path === file.path)!
              .mediaType,
            idempotencyKey: `local-skill:${digest}`,
            expectedDigest: digest,
            content: (async function* () {
              yield file.content;
            })()
          });
        }
        if ((await owner())?.ownerId !== actor.ownerId) throw new Error('local_owner_changed');
        skill ??= await service.createSkill({
          tenantId: actor.tenantId,
          actor: actor.userId,
          key,
          name,
          description
        });
        if (skill.status !== 'active') skill = await service.restoreSkill(actor.tenantId, skill.id);
        await service.publishRevision({
          tenantId: actor.tenantId,
          skillId: skill.id,
          actor: actor.userId,
          manifest: manifest.manifest,
          expectedLatestRevisionId: skill.latestRevisionId,
          profile: { name, description }
        });
        const current = await service.getSkill(actor.tenantId, { id: skill.id });
        return { id: current.id, version: version(current) };
      }
    },
    owner
  );
}
