import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import {
  ContainerRepositoryGitRuntime,
  ProjectWorkspaceManager,
  type WorkspaceSyncReport
} from '@keeco/execution-plane';
import type { ProjectActor, ProjectGitIndexPort } from '@keeco/plugins/sessions';
import {
  NativeRepositoryPushTransport,
  type RepositoryGitRuntime
} from '@keeco/plugins/project-files';
import { buildApp } from '../apps/api/src/app.js';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import { mkDockerMountableDir } from './helpers/docker-mountable.js';

vi.mock('node:dns/promises', () => ({ lookup: async () => [{ address: '8.8.8.8' }] }));
const execute = promisify(execFile);
const testPg = existsSync('.local/test-database.yaml') ? it : it.skip;
testPg(
  'server repository API binds owner, grants, durable receipts, real container transport and database file synchronization',
  async () => {
    const base = await loadConfig('.local/test-database.yaml');
    if (!base.database) throw Error('Dedicated test database required');
    const schema = 'repository_' + randomBytes(8).toString('hex');
    const database = boundedTestDatabase(base.database, schema);
    const pool = createPool(database, () => {});
    const root = await realpath(mkDockerMountableDir('repository-server'));
    const workspaceRoot = join(root, 'workspaces'),
      remotePath = join(root, 'remote.git'),
      controls = join(root, 'controls');
    await mkdir(workspaceRoot);
    await mkdir(controls);
    const gitEnv = {
      PATH: process.env.PATH,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid'
    };
    const remoteGit = (args: string[], input?: string) =>
      execFileSync('git', [`--git-dir=${remotePath}`, ...args], {
        env: gitEnv,
        encoding: 'utf8',
        ...(input === undefined ? {} : { input })
      }).trim();
    await execute('git', ['init', '--bare', remotePath], { env: gitEnv });
    let api: Awaited<ReturnType<typeof buildApp>> | undefined;
    let sends = 0,
      opened = 0,
      closed = 0,
      waiting = false;
    let mode: 'normal' | 'lost' | 'wait' = 'normal';
    let lostResult: { exitCode: number | null; text: string } | undefined;
    try {
      await migrateTestSchema(pool, schema);
      api = await buildApp(
        configSchema.parse({
          database,
          projects: { workspacesDirectory: workspaceRoot },
          artifacts: { directory: join(root, 'attachments') },
          identity: { cookieName: schema },
          secrets: { masterKey: randomBytes(32).toString('base64') },
          logging: { level: 'silent' }
        }),
        {
          repositoryHosting: {
            github: {
              transport: {
                get: async ({ url }) => {
                  const path = new URL(url).pathname;
                  if (path === '/user') return { status: 200, json: { id: 1, login: 'fixture' } };
                  if (path.includes('/branches/')) {
                    const name = decodeURIComponent(path.split('/branches/')[1]!);
                    try {
                      return {
                        status: 200,
                        json: {
                          name,
                          commit: { sha: remoteGit(['rev-parse', `refs/heads/${name}`]) }
                        }
                      };
                    } catch {
                      return { status: 404 };
                    }
                  }
                  return {
                    status: 200,
                    json: {
                      id: 2,
                      owner: { login: 'fixture' },
                      name: 'source',
                      private: true,
                      default_branch: 'main'
                    }
                  };
                }
              }
            }
          },
          repositoryPushTransport: async (input) => {
            opened++;
            const container = await ContainerRepositoryGitRuntime.create({
              temporaryRoot: controls,
              objectDirectory: join(input.source.gitDir, 'objects')
            });
            let control = '';
            const runtime: RepositoryGitRuntime = {
              temporaryDirectory: async () => {
                control = await container.temporaryDirectory();
                await cp(remotePath, join(control, 'remote.git'), { recursive: true });
                return control;
              },
              run: (command) =>
                container.run({
                  ...command,
                  args: [
                    '-c',
                    'protocol.file.allow=always',
                    ...command.args.map((arg) =>
                      arg === 'https://github.com/fixture/source.git'
                        ? join(control, 'remote.git')
                        : arg
                    )
                  ]
                })
            };
            const remote = await NativeRepositoryPushTransport.open(input, runtime);
            return {
              head: (branch) => remote.head(branch),
              fetch: (branch) => remote.fetch(branch),
              send: async (command) => {
                sends++;
                if (mode === 'wait') {
                  waiting = true;
                  await new Promise<void>((_resolve, reject) => {
                    const abort = () => reject(new Error('revoked'));
                    if (input.signal.aborted) abort();
                    else input.signal.addEventListener('abort', abort, { once: true });
                  });
                }
                const result = await remote.send(command);
                if (mode === 'lost') {
                  lostResult = result;
                  throw new Error('transport result lost');
                }
                return result;
              },
              close: async () => {
                try {
                  await cp(join(control, 'remote.git'), remotePath, {
                    recursive: true,
                    force: true
                  });
                } finally {
                  await remote.close();
                  closed++;
                }
              }
            };
          }
        }
      );
      const app = api.app;
      const register = async (email: string) => {
        const response = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/register',
          payload: { email, password: 'Isolated-test-password-123' }
        });
        expect(response.statusCode, response.body).toBe(201);
        const cookies = response.headers['set-cookie'];
        const headers = {
          host: 'localhost',
          origin: 'http://localhost',
          cookie: (Array.isArray(cookies) ? cookies[0] : cookies)!.split(';')[0]!
        };
        const user = (
          await pool.query('SELECT id,tenant_id FROM identity_users WHERE email=$1', [email])
        ).rows[0]!;
        return { headers, actor: { tenantId: String(user.tenant_id), userId: String(user.id) } };
      };
      const owner = await register('repository-owner@example.test'),
        other = await register('repository-other@example.test');
      const post = (url: string, payload: object, headers = owner.headers) =>
        app.inject({ method: 'POST', url, payload, headers });
      const create = await post('/api/v1/projects', { name: '服务器仓库', commandKey: 'create' });
      expect(create.statusCode, create.body).toBe(200);
      const projectId = create.json().project.id as string;
      expect(
        (
          await post(`/api/v1/projects/${projectId}/files/write`, {
            path: 'main.txt',
            content: 'initial\n',
            expectedVersion: 0
          })
        ).statusCode
      ).toBe(200);
      const manager = ProjectWorkspaceManager.forPostgres(pool, { directory: workspaceRoot });
      const seed = await manager.withWorkspace(owner.actor, projectId, async (session) => {
        for (const argv of [
          ['git', 'config', 'user.name', 'Test'],
          ['git', 'config', 'user.email', 'test@example.invalid']
        ]) {
          const result = await session.runCommand(argv);
          expect(result.exitCode, result.stderr.text).toBe(0);
        }
        return (await session.runCommand(['git', 'rev-parse', 'HEAD'])).stdout.text.trim();
      });
      const connection = await post('/api/v1/connections', {
        connectorId: 'github',
        account: { accessToken: 'isolated-server-token', operations: ['repository'] }
      });
      expect(connection.statusCode, connection.body).toBe(201);
      const connectionId = connection.json().connection.connectionId as string;
      const target = {
        provider: 'github',
        connectionId,
        projectId,
        owner: 'fixture',
        repo: 'source',
        branch: 'main'
      };
      const query = (name: string, more: Record<string, string> = {}, headers = owner.headers) =>
        app.inject({
          url: `/api/v1/repositories/${name}?${new URLSearchParams({ ...target, ...more })}`,
          headers
        });
      const denied = await query('push-review');
      expect(denied.statusCode, denied.body).toBe(403);
      expect((await query('push-review', {}, { ...owner.headers, cookie: '' })).statusCode).toBe(
        401
      );
      expect(opened).toBe(0);
      const grant = await post(`/api/v1/connections/${connectionId}/operations`, {
        operations: [
          'push-review',
          'push-submissions',
          'verify-push',
          'fetch',
          'compare',
          'compare-file',
          'integrate-review',
          'integrate'
        ]
      });
      expect(grant.statusCode, grant.body).toBe(200);
      const foreign = await query('push-review', {}, other.headers);
      expect(foreign.statusCode, foreign.body).toBe(404);
      const foreignProject = await post(
        '/api/v1/projects',
        { name: '另一个人的项目', commandKey: 'other' },
        other.headers
      );
      expect(foreignProject.statusCode, foreignProject.body).toBe(200);
      const deniedProject = await query('push-review', {
        projectId: foreignProject.json().project.id
      });
      expect(deniedProject.statusCode, deniedProject.body).toBe(403);
      expect(opened).toBe(0);
      const projectResponse = await app.inject({
        url: `/api/v1/projects/${projectId}`,
        headers: owner.headers
      });
      const currentProject = projectResponse.json().project;
      const archived = await post(`/api/v1/projects/${projectId}/update`, {
        expectedRevision: currentProject.revision,
        name: currentProject.name,
        description: currentProject.description,
        lifecycle: 'archived'
      });
      expect(archived.statusCode, archived.body).toBe(200);
      const archivedReview = await query('push-review');
      expect(archivedReview.statusCode, archivedReview.body).toBe(403);
      expect(opened).toBe(0);
      const restored = await post(`/api/v1/projects/${projectId}/update`, {
        expectedRevision: archived.json().project.revision,
        name: currentProject.name,
        description: currentProject.description,
        lifecycle: 'active'
      });
      expect(restored.statusCode, restored.body).toBe(200);
      const reviewed = await query('push-review');
      expect(reviewed.statusCode, reviewed.body).toBe(200);
      const command = {
        ...target,
        commandKey: 'server-first',
        expectedRevision: reviewed.json().review.revision
      };
      expect((await post('/api/v1/repositories/pushes', command)).statusCode).toBe(403);
      expect(sends).toBe(0);
      expect(
        (await post(`/api/v1/connections/${connectionId}/operations`, { operations: ['push'] }))
          .statusCode
      ).toBe(200);
      mode = 'lost';
      const pushed = await post('/api/v1/repositories/pushes', command);
      expect(pushed.statusCode, pushed.body).toBe(200);
      expect(pushed.json().submission.status).toBe('unknown');
      expect(lostResult, pushed.body).toMatchObject({ exitCode: 0 });
      expect(remoteGit(['rev-parse', 'refs/heads/main'])).toBe(seed.value);
      mode = 'normal';
      expect((await post('/api/v1/repositories/pushes', command)).json().submission.id).toBe(
        pushed.json().submission.id
      );
      expect(sends).toBe(1);
      const verified = await post('/api/v1/repositories/pushes/verify', {
        provider: target.provider,
        connectionId,
        projectId,
        owner: target.owner,
        repo: target.repo,
        commandKey: command.commandKey
      });
      expect(verified.statusCode, verified.body).toBe(200);
      expect(verified.json().submission.verification.observedCommit).toBe(seed.value);
      const blob = remoteGit(['hash-object', '-w', '--stdin'], 'remote content\n');
      const largeBlob = remoteGit(['hash-object', '-w', '--stdin'], 'line\n'.repeat(18000));
      const tree = remoteGit(
        ['mktree'],
        `100644 blob ${largeBlob}\tlarge.txt\n100644 blob ${blob}\tmain.txt\n`
      );
      const next = remoteGit(['commit-tree', tree, '-p', seed.value, '-m', 'Remote update']);
      remoteGit(['update-ref', 'refs/heads/main', next, seed.value]);
      const fetched = await post('/api/v1/repositories/fetch', {
        ...target,
        expectedRepositoryId: '2'
      });
      expect(fetched.statusCode, fetched.body).toBe(200);
      expect(fetched.json().fetched.commit).toBe(next);
      const comparison = { expectedRepositoryId: '2', localCommit: seed.value, remoteCommit: next };
      const compared = await query('compare', comparison);
      expect(compared.statusCode, compared.body).toBe(200);
      const patch = await query('compare-file', {
        ...comparison,
        path: 'large.txt',
        expectedRevision: compared.json().comparison.revision
      });
      expect(patch.statusCode, patch.body).toBe(200);
      expect(patch.json().patch.length).toBeGreaterThan(65_536);
      expect(patch.json().patch.match(/^\+line$/gm)).toHaveLength(18000);
      const merging = {
        ...comparison,
        expectedComparisonRevision: compared.json().comparison.revision
      };
      const mergeReview = await query('integrate-review', merging);
      expect(mergeReview.statusCode, mergeReview.body).toBe(200);
      expect(mergeReview.json().review.mode).toBe('fast-forward');
      // The real merge and file synchronization complete, but their response is lost.
      // The host must carry the write boundary through cleanup, not report a retryable failure.
      const withGitForWrite = ProjectWorkspaceManager.prototype.withGit;
      const loseResult = vi
        .spyOn(ProjectWorkspaceManager.prototype, 'withGit')
        .mockImplementationOnce(async function <T>(
          this: ProjectWorkspaceManager,
          actor: ProjectActor,
          id: string,
          work: (source: ProjectGitIndexPort) => Promise<T>,
          signal?: AbortSignal
        ) {
          await withGitForWrite.call(this, actor, id, work, signal);
          throw Error('isolated-server-token');
        });
      try {
        const merged = await post('/api/v1/repositories/integrate', {
          ...target,
          ...merging,
          expectedRevision: mergeReview.json().review.revision,
          confirm: true
        });
        expect(merged.statusCode, merged.body).toBe(409);
        expect(merged.json().error.code).toBe('connector_effect_unknown');
        expect(merged.body).not.toContain('isolated-server-token');
      } finally {
        loseResult.mockRestore();
      }
      const file = await app.inject({
        url: `/api/v1/projects/${projectId}/files/entry?path=main.txt`,
        headers: owner.headers
      });
      expect(file.json().text).toBe('remote content\n');
      // A browser save can race the container merge; retain both versions for recovery.
      const conflictBlob = remoteGit(['hash-object', '-w', '--stdin'], 'second remote content\n');
      const conflictTree = remoteGit(
        ['mktree'],
        `100644 blob ${largeBlob}\tlarge.txt\n100644 blob ${conflictBlob}\tmain.txt\n`
      );
      const conflictHead = remoteGit([
        'commit-tree',
        conflictTree,
        '-p',
        next,
        '-m',
        'Concurrent update'
      ]);
      remoteGit(['update-ref', 'refs/heads/main', conflictHead, next]);
      const conflictFetch = await post('/api/v1/repositories/fetch', {
        ...target,
        expectedRepositoryId: '2'
      });
      expect(conflictFetch.statusCode, conflictFetch.body).toBe(200);
      const conflictComparison = {
        expectedRepositoryId: '2',
        localCommit: next,
        remoteCommit: conflictHead
      };
      const conflictCompared = await query('compare', conflictComparison);
      expect(conflictCompared.statusCode, conflictCompared.body).toBe(200);
      const conflictMerging = {
        ...conflictComparison,
        expectedComparisonRevision: conflictCompared.json().comparison.revision
      };
      const conflictReview = await query('integrate-review', conflictMerging);
      expect(conflictReview.statusCode, conflictReview.body).toBe(200);
      const withGit = ProjectWorkspaceManager.prototype.withGit;
      let savedDuringMerge = false;
      const interleave = vi
        .spyOn(ProjectWorkspaceManager.prototype, 'withGit')
        .mockImplementationOnce(function <T>(
          this: ProjectWorkspaceManager,
          actor: ProjectActor,
          id: string,
          work: (source: ProjectGitIndexPort) => Promise<T>,
          signal?: AbortSignal
        ) {
          return withGit.call(
            this,
            actor,
            id,
            (source) =>
              work({
                ...source,
                run: async (args, index, author) => {
                  const result = await source.run(args, index, author);
                  if (args.includes('merge') && result.exitCode === 0) {
                    const saved = await post(`/api/v1/projects/${projectId}/files/write`, {
                      path: 'main.txt',
                      content: 'browser content\n',
                      expectedVersion: file.json().file.version
                    });
                    expect(saved.statusCode, saved.body).toBe(200);
                    savedDuringMerge = true;
                  }
                  return result;
                }
              }),
            signal
          ) as Promise<{ value: T; sync: WorkspaceSyncReport }>;
        });
      try {
        const conflicted = await post('/api/v1/repositories/integrate', {
          ...target,
          ...conflictMerging,
          expectedRevision: conflictReview.json().review.revision,
          confirm: true
        });
        expect(conflicted.statusCode, conflicted.body).toBe(200);
        expect(conflicted.json().result.state).toBe('unknown');
        expect(savedDuringMerge).toBe(true);
      } finally {
        interleave.mockRestore();
      }
      const currentFile = await app.inject({
        url: `/api/v1/projects/${projectId}/files/entry?path=main.txt`,
        headers: owner.headers
      });
      expect(currentFile.json().text).toBe('browser content\n');
      const recovery = await manager.recoveryFile(owner.actor, projectId, 'main.txt');
      expect(recovery.execution.text).toBe('second remote content\n');
      expect(recovery.current?.text).toBe('browser content\n');
      await manager.resolveRecovery(owner.actor, projectId, {
        path: 'main.txt',
        revision: recovery.revision,
        action: 'keep-project'
      });
      const beforeRevoke = await query('push-review', { branch: 'revoked' });
      expect(beforeRevoke.statusCode, beforeRevoke.body).toBe(200);
      mode = 'wait';
      const pending = post('/api/v1/repositories/pushes', {
        ...target,
        branch: 'revoked',
        commandKey: 'server-revoked',
        expectedRevision: beforeRevoke.json().review.revision
      }).then((result) => result);
      await expect.poll(() => waiting, { timeout: 30000 }).toBe(true);
      expect((await post(`/api/v1/connections/${connectionId}/disconnect`, {})).statusCode).toBe(
        200
      );
      const canceled = await pending;
      expect(canceled.statusCode, canceled.body).toBe(409);
      expect(canceled.json().error.code).toBe('connector_effect_unknown');
      const records = (
        await pool.query(
          "SELECT record FROM repository_push_submissions WHERE command_key='server-revoked'"
        )
      ).rows;
      expect(JSON.parse(String(records[0]!.record))).toMatchObject({
        status: 'unknown',
        writeAttempt: 'may-have-started'
      });
      expect(opened).toBe(closed);
    } finally {
      try {
        await api?.app.close();
      } finally {
        try {
          await dropTestSchema(pool, schema);
        } finally {
          await pool.end();
          await rm(root, { recursive: true, force: true });
        }
      }
    }
  },
  240000
);
