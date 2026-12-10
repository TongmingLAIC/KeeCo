import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine, postgresIsolatedEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import {
  SqlSkillStore,
  SkillService,
  SkillPublicationService,
  SqlSkillPublicationStore,
  sha256Digest
} from '@keeco/skills';
import {
  SqlCreatorStore,
  CreatorRegistry,
  CreatorService,
  creatorDigest,
  type CreatorJob
} from '@keeco/creator-runtime';
import { createCreatorSkillDomain, skillCreatorContribution } from '@keeco/skill-creator';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

it.skipIf(!existsSync('.local/test-database.yaml'))(
  'persists Creator checkpoints and serializes two owners over an isolated schema',
  async () => {
    const config = await loadConfig('.local/test-database.yaml');
    const schema = `creator_store_${randomBytes(8).toString('hex')}`;
    const pool = createPool({ ...config.database!, schema }, () => {});
    try {
      await migrateTestSchema(pool, schema);
      const first = new SqlCreatorStore(postgresIsolatedEngine(pool));
      const second = new SqlCreatorStore(postgresIsolatedEngine(pool));
      const actor = { tenantId: newEntityId(), userId: newEntityId(), sessionId: newEntityId() };
      const job: CreatorJob = {
        ...actor,
        id: newEntityId(),
        requestKey: 'create',
        requestDigest: creatorDigest('create'),
        capability: 'skill.create',
        command: 'skill-creator',
        input: {},
        generation: 1,
        version: 0,
        state: 'draft',
        pins: {},
        usedCapabilities: [],
        artifacts: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      await first.create(job);
      expect((await second.create({ ...job, id: newEntityId() })).id).toBe(job.id);
      await expect(
        second.create({ ...job, requestDigest: creatorDigest('different') })
      ).rejects.toThrow('creator_request_conflict');
      await Promise.all(
        [first, second].map((store) =>
          store.locked(actor, job.id, async (current, checkpoint) => {
            current.version += 1;
            await checkpoint();
          })
        )
      );
      expect((await first.get(actor, job.id))?.version).toBe(2);
      await expect(
        first.locked(actor, job.id, async (current, checkpoint) => {
          current.state = 'testing';
          await checkpoint();
          throw new Error('simulated process interrupted after durable checkpoint');
        })
      ).rejects.toThrow('simulated process');
      expect((await second.get(actor, job.id))?.state).toBe('testing');
      expect(await second.get({ ...actor, userId: newEntityId() }, job.id)).toBeNull();

      await first.locked(actor, job.id, async (current, checkpoint) => {
        await checkpoint({ kind: 'test', artifactKey: 'skill', operationKey: 'inflight' });
        // A separate DB connection must write the fence while the worker still holds its advisory lock.
        const cancelled = await second.requestCancellation(actor, job.id, {
          actorUserId: actor.userId,
          requestedAt: new Date().toISOString(),
          source: { kind: 'button', id: newEntityId() }
        });
        expect(cancelled.state).toBe('cancelling');
        expect(await second.tryLocked(actor, job.id, async () => 'must not enter')).toBeUndefined();
        current.state = 'tested';
        await checkpoint(null);
        expect(current.state).toBe('cancelled');
        expect(current.cancellation).toEqual(cancelled.cancellation);
        expect(current.version).toBeGreaterThan(cancelled.version);
        await expect(
          checkpoint({ kind: 'publish', artifactKey: 'skill', operationKey: 'forbidden' })
        ).rejects.toThrow('creator_cancelled');
      });
      expect((await second.get(actor, job.id))?.state).toBe('cancelled');
      expect(await second.tryLocked(actor, job.id, async (current) => current.state)).toBe(
        'cancelled'
      );
      await first.locked(actor, job.id, async (current, checkpoint) => {
        const stoppedVersion = current.version;
        current.generation++;
        current.state = 'draft';
        await checkpoint(null, {
          expectedVersion: stoppedVersion,
          source: { kind: 'button', id: newEntityId() }
        });
        expect((await second.get(actor, job.id))?.cancellation).toBeUndefined();
        expect(current.resumptions).toHaveLength(1);
        await expect(
          checkpoint(null, {
            expectedVersion: stoppedVersion,
            source: { kind: 'button', id: newEntityId() }
          })
        ).rejects.toThrow('creator_version_conflict');
        // A new cancellation after resumption still wins over the running worker.
        await second.requestCancellation(actor, job.id, {
          requestedAt: new Date().toISOString(),
          actorUserId: actor.userId,
          source: { kind: 'button', id: newEntityId() }
        });
        await expect(
          checkpoint({ kind: 'test', artifactKey: 'skill', operationKey: 'new-cancel' })
        ).rejects.toThrow('creator_cancelled');
      });
      await expect(
        second.requestCancellation({ ...actor, userId: newEntityId() }, job.id, {
          actorUserId: actor.userId,
          requestedAt: new Date().toISOString(),
          source: { kind: 'button', id: newEntityId() }
        })
      ).rejects.toThrow('creator_not_found');

      const skills = new SkillService(new SqlSkillStore(postgresEngine(pool, { detached: true })));
      const skill = await skills.createSkill({
        tenantId: actor.tenantId,
        actor: actor.userId,
        name: '个人技能',
        key: 'session-created'
      });
      const input = {
        tenantId: actor.tenantId,
        skillId: skill.id,
        ownerUserId: actor.userId,
        sessionId: actor.sessionId,
        sourceDigest: sha256Digest('source'),
        content: '# 初稿',
        expectedContentDigest: null
      };
      const draft = await skills.putSessionDraft(input);
      const edits = await Promise.allSettled(
        ['版本甲', '版本乙'].map((content) =>
          skills.putSessionDraft({ ...input, content, expectedContentDigest: draft.contentDigest })
        )
      );
      expect(edits.filter((entry) => entry.status === 'fulfilled')).toHaveLength(1);
      expect(edits.filter((entry) => entry.status === 'rejected')).toHaveLength(1);
      expect((await skills.getSkill(actor.tenantId, { id: skill.id })).latestRevisionId).toBeNull();

      // Recover using a fresh service/store after the real domain transaction committed
      // but its response was lost. No private in-memory state may supply the draft.
      const registry = new CreatorRegistry();
      registry.register(skillCreatorContribution());
      const makeService = () => {
        const domain = createCreatorSkillDomain({
          skills,
          publications: new SkillPublicationService(
            skills,
            new SqlSkillPublicationStore(postgresEngine(pool, { detached: true }))
          ),
          authorize: async () => {},
          model: async () => {
            throw new Error('recovery must not resolve a model');
          },
          test: async () => {
            throw new Error('recovery must not test');
          }
        });
        return new CreatorService({
          registry,
          store: new SqlCreatorStore(postgresIsolatedEngine(pool)),
          authorize: async () => {},
          domains: { skill: domain, agent: domain }
        });
      };
      const firstService = makeService();
      const write = skills.putSessionDraft.bind(skills);
      const calls = vi.spyOn(skills, 'putSessionDraft').mockImplementationOnce(async (input) => {
        await write(input);
        throw new Error('lost committed draft response');
      });
      await expect(
        firstService.create(
          actor,
          'skill-creator',
          {
            name: '待恢复草稿',
            description: '隔离恢复验证',
            instruction: '保留已经写入的内容。',
            examples: [{ input: '检查', expectation: '保留' }]
          },
          'recover-after-restart'
        )
      ).rejects.toThrow('lost committed draft response');
      const failed = (await firstService.list(actor)).find(
        (entry) => entry.requestKey === 'recover-after-restart'
      )!;
      const restarted = makeService();
      await restarted.cancel(actor, failed.id);
      const recovered = await restarted.get(actor, failed.id);
      expect(recovered.state).toBe('cancelled');
      expect(recovered.activeStep).toBeUndefined();
      expect(recovered.artifacts).toHaveLength(1);
      expect(calls).toHaveBeenCalledTimes(1);
      expect(
        (
          await skills.getDraft(
            actor.tenantId,
            recovered.artifacts[0]!.draft.entityId,
            actor.userId
          )
        )?.content
      ).toBe('保留已经写入的内容。');
      expect(
        await skills.listRevisions(actor.tenantId, recovered.artifacts[0]!.draft.entityId)
      ).toHaveLength(0);
      calls.mockRestore();
    } finally {
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  },
  90_000
);
