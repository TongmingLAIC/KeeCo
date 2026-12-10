import { assetLocalization } from '@keeco/contracts';
import { documentAssetLocalization } from '@keeco/contracts';
import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { postgresEngine, postgresIsolatedEngine } from '@keeco/storage';
import {
  SqlStandardSkillOwnerStore,
  type StandardSkillOwnerStore
} from './standard-skill-owner-store.js';
import type { ArtifactService } from '@keeco/artifacts';
import { parseAgentSkill } from '@keeco/imports';
import {
  StandardResourceDrainPending,
  type StandardResourceContext,
  type StandardResourceOwner
} from '@keeco/plugin-platform';
import {
  MAX_SKILL_ENTRY_BYTES,
  SKILL_ENTRY_PATH,
  SkillError,
  SkillPublicationService,
  SqlSkillPublicationStore,
  canonicalSkillManifest,
  type SkillManifest,
  type SkillAssetEntry,
  type SkillService
} from '@keeco/plugins/skills';

const digest = (value: Uint8Array | string): string =>
  `sha256:${createHash('sha256').update(value).digest('hex')}`;

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => [key, canonical(entry)])
    );
  return value;
}

/** Releasing with another operator must identify the same acquisition. */
function fingerprint(context: StandardResourceContext): string {
  return digest(
    JSON.stringify(
      canonical({
        tenantId: context.actor.tenantId,
        installationId: context.installationId,
        packageId: context.packageId,
        revisionDigest: context.revisionDigest,
        controlVersion: context.controlVersion,
        acquisitionKey: context.acquisitionKey,
        component: context.component,
        assets: context.assets
      })
    )
  );
}

function skillKey(context: StandardResourceContext): string {
  return `standard.${digest(`${context.actor.tenantId}:${context.acquisitionKey}`).slice(7)}`;
}

function assetKind(path: string): Pick<SkillAssetEntry, 'kind' | 'mediaType'> {
  if (path.endsWith('.md')) return { kind: 'reference', mediaType: 'text/markdown' };
  if (path.endsWith('.json')) return { kind: 'reference', mediaType: 'application/json' };
  if (path.endsWith('.py')) return { kind: 'code', mediaType: 'text/x-python' };
  if (path.endsWith('.sh')) return { kind: 'code', mediaType: 'text/x-shellscript' };
  if (path.endsWith('.js')) return { kind: 'code', mediaType: 'text/javascript' };
  if (path.endsWith('.go')) return { kind: 'code', mediaType: 'text/x-go' };
  if (path.endsWith('.sql')) return { kind: 'code', mediaType: 'text/x-sql' };
  if (path.endsWith('.txt') || path.endsWith('.yaml') || path.endsWith('.yml'))
    return { kind: 'reference', mediaType: 'text/plain' };
  throw new Error(`Standard skill asset ${path} has no supported skill media type`);
}

/**
 * A standard package's SKILL.md is instruction data, never executable code in
 * the API. The acquisition key is durable so a process crash cannot turn a
 * half-published skill into an untracked installation. The advisory lock spans
 * artifact verification, skill publication and the owner receipt; release
 * waits for that entire transition and leaves a tombstone for late replays.
 */
export class StandardSkillOwner implements StandardResourceOwner {
  private readonly publications: SkillPublicationService;

  private readonly store: StandardSkillOwnerStore;
  constructor(
    source: Pool | StandardSkillOwnerStore,
    private readonly artifacts: ArtifactService,
    private readonly skills: SkillService,
    publications?: SkillPublicationService
  ) {
    this.store =
      'withKey' in source ? source : new SqlStandardSkillOwnerStore(postgresIsolatedEngine(source));
    if (!publications && 'withKey' in source) throw new Error('Skill publications required');
    this.publications =
      publications ??
      new SkillPublicationService(
        skills,
        new SqlSkillPublicationStore(postgresEngine(source as Pool, { detached: true }))
      );
  }

  publicationOf(tenantId: string, acquisitionKey: string): Promise<string | null> {
    return this.store.publicationOf(tenantId, acquisitionKey);
  }

  async isRevisionReady(tenantId: string, revisionId: string): Promise<boolean> {
    try {
      const revision = await this.skills.getRevision(tenantId, revisionId);
      return revision.status === 'ready' && !revision.revoked;
    } catch (error) {
      if (error instanceof SkillError && error.code === 'revision_not_found') return false;
      throw error;
    }
  }

  private async verifiedInstruction(context: StandardResourceContext): Promise<Uint8Array> {
    const name = context.component.name;
    const path = context.component.descriptor['path'];
    if (
      context.component.kind !== 'agent-skill' ||
      typeof path !== 'string' ||
      path !== `skills/${name}/SKILL.md`
    )
      throw new Error('Standard skill entry declaration is invalid');
    const matches = context.assets.filter((asset) => asset.path === path);
    if (matches.length !== 1) throw new Error('Standard skill entry artifact is missing');
    const asset = matches[0]!;
    if (asset.sizeBytes > MAX_SKILL_ENTRY_BYTES)
      throw new Error('Standard skill entry exceeds its instruction limit');
    const { record, reader } = await this.artifacts.openReader(
      context.actor.tenantId,
      asset.artifactId
    );
    try {
      if (
        record.id !== asset.artifactId ||
        record.digest !== asset.digest ||
        record.sizeBytes !== asset.sizeBytes
      )
        throw new Error('Standard skill entry artifact changed');
      const chunks: Uint8Array[] = [];
      let size = 0;
      const hash = createHash('sha256');
      for (;;) {
        const chunk = await reader.next();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > MAX_SKILL_ENTRY_BYTES)
          throw new Error('Standard skill entry bytes exceed limit');
        hash.update(chunk.value);
        chunks.push(chunk.value);
      }
      if (size !== asset.sizeBytes || `sha256:${hash.digest('hex')}` !== asset.digest)
        throw new Error('Standard skill entry bytes changed');
      return Uint8Array.from(Buffer.concat(chunks));
    } finally {
      await reader.close();
    }
  }

  async acquire(context: StandardResourceContext): Promise<{
    resourceId: string;
    acquisitionKey: string;
  }> {
    return this.store.withKey(context, async (store) => {
      const row = await store.ensure(context, fingerprint(context), skillKey(context), 'preparing');
      if (row.state === 'released' || row.state === 'releasing')
        throw new Error('Standard skill acquisition has been released');
      if (row.state === 'active') {
        if (!row.skill_id || !row.revision_id)
          throw new Error('Standard skill owner receipt is incomplete');
        const revision = await this.skills.getRevision(context.actor.tenantId, row.revision_id);
        if (revision.skillId !== row.skill_id || revision.revoked || revision.status !== 'ready')
          throw new Error('Standard skill owner revision is no longer ready');
        if (!row.publication_digest)
          throw new Error('Standard skill owner publication is incomplete');
        await this.publications.resolve(context.actor.tenantId, row.publication_digest);
        return { resourceId: row.revision_id, acquisitionKey: context.acquisitionKey };
      }

      const bytes = await this.verifiedInstruction(context);
      const parsed = parseAgentSkill(bytes, context.component.name);
      const prefix = `skills/${parsed.name}/`;
      const assets: SkillAssetEntry[] = context.assets
        .filter((asset) => asset.path.startsWith(prefix))
        .map((asset) => {
          const path = asset.path.slice(prefix.length);
          return {
            path,
            ...(path === SKILL_ENTRY_PATH
              ? { kind: 'instruction' as const, mediaType: 'text/markdown' }
              : assetKind(path)),
            contentDigest: asset.digest,
            sizeBytes: asset.sizeBytes
          };
        });
      let skill;
      try {
        skill = await this.skills.getSkill(context.actor.tenantId, { key: row.skill_key });
      } catch (error) {
        if (!(error instanceof SkillError) || error.code !== 'skill_not_found') throw error;
        try {
          skill = await this.skills.createSkill({
            tenantId: context.actor.tenantId,
            key: row.skill_key,
            ...assetLocalization(
              context.component.descriptor['display'] ?? documentAssetLocalization(parsed.metadata)
            ),
            name: parsed.name,
            description: String(parsed.metadata['description']),
            actor: context.actor.subjectId
          });
        } catch (createError) {
          if (!(createError instanceof SkillError) || createError.code !== 'skill_key_conflict')
            throw createError;
          skill = await this.skills.getSkill(context.actor.tenantId, { key: row.skill_key });
        }
      }
      const manifest: SkillManifest = {
        ...assetLocalization(
          context.component.descriptor['display'] ?? documentAssetLocalization(parsed.metadata)
        ),
        entry: SKILL_ENTRY_PATH,
        assets,
        inputSchemaDigest: digest('{}'),
        outputSchemaDigest: digest('{}'),
        operations: ['execute']
      };
      const manifestDigest = canonicalSkillManifest(manifest).digest;
      await store.update(context, 'preparing', { manifest_digest: manifestDigest });
      const published = await this.skills.publishRevision({
        tenantId: context.actor.tenantId,
        skillId: skill.id,
        actor: context.actor.subjectId,
        sourceDigest: parsed.digest,
        manifest
      });
      const publication = await this.publications.capture(
        context.actor.tenantId,
        published.revision.id
      );
      await store.update(context, 'preparing', {
        state: 'active',
        skill_id: skill.id,
        revision_id: published.revision.id,
        publication_digest: publication.revisionDigest
      });
      return { resourceId: published.revision.id, acquisitionKey: context.acquisitionKey };
    });
  }

  async prepareRelease(context: StandardResourceContext): Promise<void> {
    await this.store.withKey(context, async (store) => {
      const row = await store.ensure(context, fingerprint(context), skillKey(context), 'released');
      if (row.state === 'released') return;
      await store.update(context, row.state, { state: 'releasing' });
      if (row.revision_id) {
        const activeRun = await store.activeRun(context.actor.tenantId, row.revision_id);
        if (activeRun)
          throw new StandardResourceDrainPending(
            `Standard skill revision ${row.revision_id} is still used by run ${activeRun.id}`
          );
      }
    });
  }

  async release(context: StandardResourceContext): Promise<void> {
    await this.prepareRelease(context);
    await this.store.withKey(context, async (store) => {
      const row = await store.ensure(context, fingerprint(context), skillKey(context), 'released');
      if (row.state === 'released') return;
      let skill;
      try {
        skill = await this.skills.getSkill(context.actor.tenantId, { key: row.skill_key });
      } catch (error) {
        if (!(error instanceof SkillError) || error.code !== 'skill_not_found') throw error;
      }
      if (skill) {
        const revisions = await this.skills.listRevisions(context.actor.tenantId, skill.id);
        const owned = revisions.filter(
          (revision) =>
            revision.id === row.revision_id ||
            (row.revision_id === null &&
              row.manifest_digest !== null &&
              revision.manifestDigest === row.manifest_digest)
        );
        for (const revision of owned) {
          await this.skills.revokeRevision({
            tenantId: context.actor.tenantId,
            revisionId: revision.id,
            reasonCode: 'standard_installation_released',
            actor: context.actor.subjectId
          });
        }
        if (
          revisions.every(
            (revision) => revision.revoked || owned.some((item) => item.id === revision.id)
          )
        )
          await this.skills.archiveSkill(context.actor.tenantId, skill.id);
      }
      await store.update(context, 'releasing', { state: 'released' });
    });
  }
}
