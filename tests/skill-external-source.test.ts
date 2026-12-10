import { postgresEngine } from '@keeco/storage';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  SkillService,
  openSqliteSkillStore,
  SqlSkillStore,
  canonicalSkillManifest,
  sha256Digest,
  readInstructionDocument
} from '@keeco/skills';
import { skillAuthorityOf } from '@keeco/execution-plane';
import { externalWorld } from './helpers/external-publication-world.js';

it.each(['sqlite', 'pg'] as const)(
  'preserves external provenance across %s reopening and prevents ordinary authoring from laundering it',
  async (kind) => {
    const w = await externalWorld(kind, false);
    try {
      const open = async () =>
        w.db
          ? openSqliteSkillStore(w.db)
          : new SqlSkillStore(postgresEngine(w.pool!, { detached: true }));
      const store = await open();
      const skills = new SkillService(store);
      const skill = await skills.createSkill({
        tenantId: w.actor.scope.tenantId,
        actor: w.actor.scope.userId,
        key: 'external.source.fixture',
        name: 'External source'
      });
      const canonical = canonicalSkillManifest({
        instructionTemplate: 'External bytes must require their original encrypted source.',
        operations: ['execute'],
        inputSchemaDigest: sha256Digest('{}'),
        outputSchemaDigest: sha256Digest('{}')
      });
      const source = {
        schemaVersion: 1 as const,
        owner: w.owner,
        itemId: newEntityId(),
        versionId: newEntityId(),
        intakeId: newEntityId(),
        entryPath: 'skills/review/SKILL.md',
        inventoryDigest: sha256Digest('inventory').slice(7),
        sourceEvidenceDigest: sha256Digest('evidence').slice(7),
        artifactDigest: sha256Digest('artifact')
      };
      const created = await store.appendRevision({
        tenantId: skill.tenantId,
        skillId: skill.id,
        now: new Date(),
        make: () => ({
          id: newEntityId(),
          status: 'ready',
          manifest: canonical.manifest,
          manifestDigest: canonical.digest,
          sourceDigest: `sha256:${source.inventoryDigest}`,
          reasonCodes: [],
          revoked: false,
          createdBy: w.actor.scope.userId,
          createdAt: new Date(),
          ...{ externalSource: source }
        })
      });
      const reopened = new SkillService(await open());
      const restored = await reopened.getRevision(skill.tenantId, created.revision.id);
      expect(restored).toMatchObject({ externalSource: source });
      const authority = skillAuthorityOf(reopened);
      expect(await authority.getRevision(skill.tenantId, restored.id)).toMatchObject({
        sourceTrust: 'external',
        storePublication: {
          itemId: source.itemId,
          versionId: source.versionId,
          artifactDigest: source.artifactDigest
        }
      });
      await expect(
        readInstructionDocument({ tenantId: skill.tenantId, revision: restored })
      ).rejects.toMatchObject({ code: 'skill_bytes_missing' });
      await expect(reopened.readInstruction(skill.tenantId, restored.id)).rejects.toMatchObject({
        code: 'skill_bytes_missing'
      });
      await expect(
        reopened.publishRevision({
          tenantId: skill.tenantId,
          skillId: skill.id,
          actor: w.actor.scope.userId,
          manifest: { ...canonical.manifest, instructionTemplate: 'Edited without source.' }
        })
      ).rejects.toMatchObject({ code: 'invalid_revision' });
      for (const replacement of [
        undefined,
        { ...source, itemId: newEntityId() },
        { ...source, owner: { ...source.owner, id: newEntityId() } }
      ]) {
        const {
          revisionNumber: _number,
          tenantId: _tenant,
          skillId: _skill,
          externalSource: _source,
          ...row
        } = restored;
        await expect(
          store.appendRevision({
            tenantId: skill.tenantId,
            skillId: skill.id,
            now: new Date(),
            make: () => ({
              ...row,
              id: newEntityId(),
              ...(replacement ? { externalSource: replacement } : {})
            })
          })
        ).rejects.toMatchObject({ code: 'invalid_revision' });
      }
      expect(await reopened.listRevisions(skill.tenantId, skill.id)).toHaveLength(1);
      await expect(authority.getRevision(newEntityId(), restored.id)).rejects.toMatchObject({
        code: 'revision_not_found'
      });
      if (w.pool) {
        await expect(
          w.pool.query('UPDATE skill_revisions SET external_source=NULL WHERE id=$1', [restored.id])
        ).rejects.toMatchObject({ code: '23514' });
        await expect(
          w.pool.query('UPDATE skill_revisions SET manifest_digest=$2 WHERE id=$1', [
            restored.id,
            sha256Digest('changed')
          ])
        ).rejects.toMatchObject({ code: '23514' });
      }
      await reopened.revokeRevision({
        tenantId: skill.tenantId,
        revisionId: restored.id,
        actor: w.actor.scope.userId,
        reasonCode: 'withdrawn'
      });
      expect(await reopened.getRevision(skill.tenantId, restored.id)).toMatchObject({
        revoked: true,
        externalSource: source
      });
    } finally {
      await w.close();
    }
  },
  60000
);
