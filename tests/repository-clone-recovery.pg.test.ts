import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm, writeFile, rename, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  ProjectRepositoryClones,
  SqlRepositoryCloneStore,
  repositoryCloneAuthorityReader
} from '@keeco/execution-plane';
import { acquireProjectWorkspaceLock } from '../packages/execution-plane/src/project-workspace-lock.js';
import { pgProjects, pgProjectFiles, projectOwnerAccount } from '@keeco/plugins/sessions';
import { accountWorld } from './helpers/account-world.js';

const testPg = existsSync('.local/test-database.yaml') ? it : it.skip;
testPg(
  'reviews retained complete downloads and atomically recovers the original project after restart without downloading again',
  async () => {
    const cleanup: (() => Promise<unknown>)[] = [];
    const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-clone-recovery-')));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    try {
      const world = await accountWorld(cleanup, 'clone_recovery');
      const register = async (email: string) => {
        const result = await world.app.inject({
          method: 'POST',
          url: '/api/v1/auth/register',
          payload: { email, password: 'Isolated-recovery-123' }
        });
        expect(result.statusCode, result.body).toBe(201);
        const user = (
          await world.pool.query('SELECT id,tenant_id FROM identity_users WHERE email=$1', [email])
        ).rows[0]!;
        return { tenantId: String(user.tenant_id), userId: String(user.id) };
      };
      const actor = await register('recovery@example.test');
      const other = await register('other@example.test');
      const accountId = (await projectOwnerAccount(pgProjects(world.pool), actor))!;
      let allowed = true,
        target = '',
        incomplete = false;
      const authority = {
        ...actor,
        accountId,
        connectionId: newEntityId(),
        lifetime: new AbortController().signal,
        revalidate: async () => {
          if (!allowed) throw new Error('revoked');
        }
      };
      const runner = {
        run: vi.fn(async ({ destination }: { destination: string }) => {
          target = destination;
          await writeFile(join(destination, 'main.ts'), 'export const answer = 42;\n');
          if (incomplete) throw new Error('download interrupted');
          await writeFile(join(destination, 'large.bin'), Buffer.alloc(1024 * 1024 + 1));
        })
      };
      const options = {
        directory: join(root, 'workspaces'),
        runner,
        authorityReader: (tx: import('@keeco/storage').StorageTransaction) =>
          repositoryCloneAuthorityReader(tx, { holdRecord: async () => undefined })
      };
      const owner = new ProjectRepositoryClones(world.pool, options);
      cleanup.push(() => owner.dispose());
      const input = {
        name: 'Retained project',
        commandKey: 'clone-recovery-original',
        token: 'never-persist',
        login: 'owner',
        authority,
        repository: {
          provider: 'github' as const,
          externalId: '42',
          owner: 'owner',
          name: 'app',
          fullName: 'owner/app',
          description: '',
          private: true,
          archived: false,
          defaultBranch: 'main',
          updatedAt: null,
          webUrl: 'https://github.com/owner/app',
          cloneUrl: 'https://github.com/owner/app.git'
        }
      };
      const job = await owner.start(input);
      const wait = async (id: string) => {
        for (let i = 0; i < 200; i++) {
          const value = await owner.get(actor, id);
          if (['failed', 'completed', 'interrupted', 'canceled'].includes(value.status))
            return value;
          await delay(10);
        }
        throw new Error('clone did not finish');
      };
      expect((await wait(job.id)).status).toBe('failed');
      const candidate = await owner.store.recoveryCandidate(actor, job.id, authority.connectionId);
      expect(candidate.identity).toBeTruthy();
      await owner.dispose();
      const restored = new ProjectRepositoryClones(world.pool, options);
      cleanup.push(() => restored.dispose());
      expect((await restored.reviewRecovery(job.id, authority)).unavailableReason).toContain(
        '1 MiB'
      );
      await rm(join(target, 'large.bin'));
      const reviewed = await restored.reviewRecovery(job.id, authority);
      expect(reviewed).toMatchObject({ jobId: job.id, fileCount: 1, unavailableReason: null });
      expect(reviewed.revision).toMatch(/^[a-f0-9]{64}$/);
      await rename(target, `${target}-retained`);
      await mkdir(target);
      await writeFile(join(target, 'main.ts'), 'export const answer = 42;\n');
      expect((await restored.reviewRecovery(job.id, authority)).unavailableReason).toContain(
        '目录已变化'
      );
      await rm(target, { recursive: true });
      await rename(`${target}-retained`, target);
      await expect(
        restored.reviewRecovery(job.id, { ...authority, ...other })
      ).rejects.toMatchObject({ code: 'project_denied' });
      await expect(
        restored.reviewRecovery(job.id, { ...authority, connectionId: newEntityId() })
      ).rejects.toMatchObject({ code: 'project_denied' });
      const lock = await acquireProjectWorkspaceLock(
        world.pool,
        `keeco-project-workspace:${actor.tenantId}:${candidate.projectId}`
      );
      try {
        await expect(restored.reviewRecovery(job.id, authority)).rejects.toMatchObject({
          code: 'project_busy'
        });
      } finally {
        await lock!.release();
      }
      await writeFile(join(target, 'main.ts'), 'export const answer = 43;\n');
      await expect(restored.recover(job.id, reviewed.revision!, authority)).rejects.toMatchObject({
        code: 'project_conflict'
      });
      expect((await pgProjects(world.pool).list(actor)).projects).toHaveLength(0);
      const current = await restored.reviewRecovery(job.id, authority);
      allowed = false;
      await expect(restored.recover(job.id, current.revision!, authority)).rejects.toThrow(
        'revoked'
      );
      allowed = true;
      const before = await restored.get(actor, job.id);
      const publish = vi.spyOn(restored.store, 'publishRecovery');
      // Inject a genuine transaction rollback after project insertion.
      publish.mockImplementationOnce((actor, id, connection, prepare, work) =>
        SqlRepositoryCloneStore.prototype.publishRecovery.call(
          restored.store,
          actor,
          id,
          connection,
          prepare,
          async (tx, holder, reservedId) => {
            await work(tx, holder, reservedId);
            throw new Error('publication refused');
          }
        )
      );
      await expect(restored.recover(job.id, current.revision!, authority)).rejects.toThrow(
        'publication refused'
      );
      expect((await pgProjects(world.pool).list(actor)).projects).toHaveLength(0);
      expect(await restored.get(actor, job.id)).toEqual(before);
      publish.mockRestore();
      const commit = restored.store.publishRecovery.bind(restored.store);
      vi.spyOn(restored.store, 'publishRecovery').mockImplementationOnce(async (...args) => {
        await commit(...args);
        throw new Error('lost commit response');
      });
      const recovered = await restored.recover(job.id, current.revision!, authority);
      expect(recovered).toMatchObject({
        id: job.id,
        status: 'completed',
        projectId: candidate.projectId
      });
      expect((await restored.recover(job.id, current.revision!, authority)).projectId).toBe(
        candidate.projectId
      );
      expect((await pgProjects(world.pool).list(actor)).projects).toHaveLength(1);
      expect(
        await pgProjectFiles(world.pool).read(actor, candidate.projectId, 'main.ts')
      ).toMatchObject({ text: 'export const answer = 43;\n' });
      expect(runner.run).toHaveBeenCalledTimes(1);
      expect(
        JSON.stringify(
          (
            await world.pool.query(
              'SELECT record,repository,download_identity FROM repository_clone_jobs'
            )
          ).rows
        )
      ).not.toContain('never-persist');
      // A failed runner never leaves a complete-download receipt, even if files exist.
      incomplete = true;
      const second = new ProjectRepositoryClones(world.pool, options);
      cleanup.push(() => second.dispose());
      const partial = await second.start({ ...input, commandKey: 'clone-recovery-incomplete' });
      expect((await wait(partial.id)).status).toBe('failed');
      expect((await second.reviewRecovery(partial.id, authority)).revision).toBeNull();
      await expect(second.recover(partial.id, current.revision!, authority)).rejects.toMatchObject({
        code: 'project_conflict'
      });
      expect(runner.run).toHaveBeenCalledTimes(2);
    } finally {
      for (const close of cleanup.reverse()) await close();
    }
  },
  60_000
);
