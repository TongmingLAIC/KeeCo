import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import type { RemoteRepositoryView } from '@keeco/contracts';
import { SqlRepositoryCloneStore, type RepositoryCloneAdmission } from '@keeco/execution-plane';
import { postgresEngine } from '@keeco/storage';
import {
  createImportedProject,
  pgProjectFiles,
  pgProjects,
  projectOwnerAccount,
  type ProjectActor,
  type ProjectOwner,
  type ProjectTreeTransfer
} from '@keeco/plugins/sessions';
import { accountWorld } from './helpers/account-world.js';

const testPg = existsSync('.local/test-database.yaml') ? it : it.skip;
testPg(
  'clone ledger fences duplicate and expired owners, coordinates cancellation and atomically publishes project files',
  async () => {
    const cleanup: (() => Promise<unknown>)[] = [];
    try {
      const world = await accountWorld(cleanup, 'clone_store', {
        secrets: { masterKey: randomBytes(32).toString('base64') }
      });
      const register = async (email: string): Promise<ProjectActor> => {
        const result = await world.app.inject({
          method: 'POST',
          url: '/api/v1/auth/register',
          payload: { email, password: 'Isolated-clone-store-123' }
        });
        expect(result.statusCode, result.body).toBe(201);
        const user = (
          await world.pool.query('SELECT id,tenant_id FROM identity_users WHERE email=$1', [email])
        ).rows[0]!;
        return { tenantId: String(user.tenant_id), userId: String(user.id) };
      };
      const actor = await register('clone-owner@example.test');
      const other = await register('clone-other@example.test');
      const accountId = (await projectOwnerAccount(pgProjects(world.pool), actor))!;
      const store = () =>
        new SqlRepositoryCloneStore(
          postgresEngine(world.pool, { detached: true }),
          pgProjects(world.pool)
        );
      const first = store();
      const second = store();
      const repository: RemoteRepositoryView = {
        provider: 'github',
        externalId: '42',
        owner: 'owner',
        name: 'app',
        fullName: 'owner/app',
        description: 'Fixture',
        private: true,
        archived: false,
        defaultBranch: 'main',
        updatedAt: null,
        webUrl: 'https://github.com/owner/app',
        cloneUrl: 'https://github.com/owner/app.git'
      };
      const input: RepositoryCloneAdmission = {
        actor,
        accountId,
        repository,
        connectionId: newEntityId(),
        commandKey: 'clone-command',
        name: 'Cloned project',
        validate: vi.fn(async () => {})
      };
      const claims = await Promise.all([first.claim(input), second.claim(input)]);
      expect(claims.filter((claim) => claim.created)).toHaveLength(1);
      expect(new Set(claims.map((claim) => claim.record.id)).size).toBe(1);
      expect(new Set(claims.map((claim) => claim.projectId)).size).toBe(1);
      const owner = claims[0]!.created ? first : second;
      const observer = owner === first ? second : first;
      const claimed = claims.find((claim) => claim.created)!;
      expect(claimed.projectId).not.toBe(claimed.record.id);
      expect((await pgProjects(world.pool).list(actor)).projects).toEqual([]);
      expect(await observer.list(other)).toEqual([]);
      await expect(observer.get(other, claimed.record.id)).rejects.toMatchObject({
        code: 'project_denied'
      });
      await expect(observer.claim({ ...input, name: 'Changed' })).rejects.toMatchObject({
        code: 'project_conflict'
      });
      const binding = { ...claimed.record, status: 'running' as const, phase: 'binding' as const };
      await owner.save(binding);
      await expect(observer.save(binding)).rejects.toMatchObject({ code: 'project_unavailable' });
      const snapshot: ProjectTreeTransfer = {
        source: 'repository',
        nodes: [
          { path: 'repository', kind: 'directory', mode: 0o755 },
          { path: 'repository/empty', kind: 'directory', mode: 0o755 },
          { path: 'repository/src', kind: 'directory', mode: 0o755 },
          {
            path: 'repository/src/main.ts',
            kind: 'file',
            mode: 0o644,
            content: Buffer.from('export const answer = 42;\n')
          },
          {
            path: 'repository/image.bin',
            kind: 'file',
            mode: 0o644,
            content: Buffer.from([0, 1, 2])
          }
        ]
      };
      const publish = (
        tx: Parameters<typeof createImportedProject>[0],
        projectOwner: ProjectOwner,
        projectId: string,
        files = snapshot,
        commandKey = input.commandKey
      ) =>
        createImportedProject(tx, projectOwner, actor, {
          id: projectId,
          name: input.name,
          description: repository.description,
          commandKey,
          repository: {
            provider: repository.provider,
            connectionId: input.connectionId,
            externalId: repository.externalId,
            owner: repository.owner,
            repo: repository.name,
            branch: repository.defaultBranch
          },
          snapshot: files
        });
      let entered!: () => void, release!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const publishing = owner.publish(actor, claimed.record.id, async (tx, holder, projectId) => {
        await publish(tx, holder, projectId);
        entered();
        await gate;
      });
      try {
        await Promise.race([started, publishing]);
        expect((await pgProjects(world.pool).list(actor)).projects).toEqual([]);
        expect((await pgProjects(world.pool).list(other)).projects).toEqual([]);
      } finally {
        release();
      }
      const completed = await publishing;
      expect(completed).toMatchObject({ status: 'completed', projectId: claimed.projectId });
      expect((await observer.get(actor, claimed.record.id)).status).toBe('completed');
      expect((await observer.cancel(actor, claimed.record.id)).status).toBe('completed');
      const projects = await pgProjects(world.pool).list(actor);
      expect(projects.projects.map((project) => project.id)).toEqual([claimed.projectId]);
      const files = pgProjectFiles(world.pool);
      expect(
        (await files.list(actor, claimed.projectId)).entries.map((entry) => entry.name).sort()
      ).toEqual(['empty', 'image.bin', 'src']);
      const main = await files.read(actor, claimed.projectId, 'src/main.ts');
      expect('text' in main && main.text).toContain('answer = 42');
      expect(main.file.version).toBe(1);
      expect((await files.read(actor, claimed.projectId, 'image.bin')).formatClass).toBe('binary');
      await expect(owner.save(binding)).rejects.toMatchObject({ code: 'project_unavailable' });
      expect((await owner.claim(input)).created).toBe(false);

      const cancelClaim = await first.claim({ ...input, commandKey: 'cancel-command' });
      await first.save({ ...cancelClaim.record, status: 'running', phase: 'binding' });
      expect((await second.cancel(actor, cancelClaim.record.id)).status).toBe('canceling');
      expect(await first.heartbeat(cancelClaim.record.id)).toEqual({ canceled: true });
      const neverPublish = vi.fn(async () => {});
      await expect(first.publish(actor, cancelClaim.record.id, neverPublish)).rejects.toMatchObject(
        { code: 'project_busy' }
      );
      expect(neverPublish).not.toHaveBeenCalled();
      await first.save({ ...cancelClaim.record, status: 'canceled' });
      expect((await second.get(actor, cancelClaim.record.id)).status).toBe('canceled');

      const expired = await first.claim({ ...input, commandKey: 'expired-command' });
      await world.pool.query(
        "UPDATE repository_clone_jobs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",
        [expired.record.id]
      );
      await expect(first.heartbeat(expired.record.id)).rejects.toMatchObject({
        code: 'project_unavailable'
      });
      await expect(first.save({ ...expired.record, status: 'running' })).rejects.toMatchObject({
        code: 'project_unavailable'
      });
      const interrupted = await second.get(actor, expired.record.id);
      expect(interrupted.status).toBe('interrupted');
      expect(interrupted.error).toContain('结果尚未确认');
      const retry = await second.claim({ ...input, commandKey: 'expired-command' });
      expect(retry).toMatchObject({
        created: false,
        projectId: expired.projectId,
        record: { status: 'interrupted' }
      });

      const failed = await first.claim({ ...input, commandKey: 'failed-import-command' });
      await first.save({ ...failed.record, status: 'running', phase: 'binding' });
      const invalid: ProjectTreeTransfer = {
        source: snapshot.source,
        nodes: [
          ...snapshot.nodes,
          {
            path: 'repository/large.txt',
            kind: 'file',
            mode: 0o644,
            content: Buffer.alloc(1_048_577)
          }
        ]
      };
      await expect(
        first.publish(actor, failed.record.id, async (tx, holder, id) => {
          await publish(tx, holder, id, invalid, 'failed-import-command');
        })
      ).rejects.toMatchObject({ code: 'project_file_too_large' });
      expect((await first.get(actor, failed.record.id)).status).toBe('running');
      expect((await pgProjects(world.pool).list(actor)).projects).toHaveLength(1);
      expect(
        (
          await world.pool.query('SELECT id FROM project_files WHERE project_id=$1', [
            failed.projectId
          ])
        ).rowCount
      ).toBe(0);
      await expect(first.publish(actor, failed.record.id, async () => {})).rejects.toThrow(
        '尚未完成创建'
      );
      await first.save({ ...failed.record, status: 'failed', error: 'Import rejected' });
      expect((await first.get(actor, failed.record.id)).status).toBe('failed');
    } finally {
      for (const close of cleanup.reverse()) await close();
    }
  },
  120_000
);
