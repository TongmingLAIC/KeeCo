import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Context } from '@keeco/cordis';
import { expect, it, vi } from 'vitest';
import { configSchema } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { PgRunStore, type ExecutionPrincipal, type ModelClient } from '@keeco/agent-runtime';
import type { Pool } from 'pg';
import type { RemoteRepositoryView } from '@keeco/contracts';
import type { RepositoryHostingOptions } from '@keeco/repository-hosting';
import {
  composeExecutionWorker,
  ProjectWorkspaceManager,
  type WorkspaceSyncReport
} from '@keeco/execution-plane';
import {
  pgProjectFiles,
  type ProjectActor,
  type ProjectGitIndexPort
} from '@keeco/plugins/sessions';
import { repositoryTrackingRef } from '@keeco/plugins/project-files';
import { accountCookie, accountWorld } from './helpers/account-world.js';
import { mkDockerMountableDir } from './helpers/docker-mountable.js';
import { permissionControl } from './helpers/permission-policy.js';

const testPg = existsSync('.local/test-database.yaml') ? it : it.skip;
const operations = ['compare', 'compare-file', 'integrate-review', 'integrate'];

testPg.each(
  (['github', 'gitee'] as const).flatMap((provider) =>
    (['complete', 'lost-response'] as const).map((outcome) => ({ provider, outcome }))
  )
)(
  '$provider authenticated worker preserves $outcome repository tasks across restart',
  async ({ provider: repositoryProvider, outcome }) => {
    const cleanup: (() => Promise<unknown>)[] = [];
    const root = await realpath(mkDockerMountableDir('repository-worker'));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    let worker: Awaited<ReturnType<typeof composeExecutionWorker>> | undefined;
    let restore: (() => void) | undefined;
    try {
      const token = 'isolated-worker-repository-token';
      const transport: NonNullable<RepositoryHostingOptions['transport']> = {
        get: async ({ url, token: credential }) => {
          expect(credential).toBe(token);
          const path = new URL(url).pathname.replace(/^\/api\/v5/, '');
          if (path === '/user') return { status: 200, json: { id: 1, login: 'owner' } };
          expect(path).toBe('/repos/owner/app');
          return {
            status: 200,
            json: {
              id: 42,
              owner: { login: 'owner' },
              name: 'app',
              private: true,
              default_branch: 'main'
            }
          };
        }
      };
      const world = await accountWorld(
        cleanup,
        'repository_worker',
        {
          projects: { workspacesDirectory: join(root, 'workspaces') },
          secrets: { masterKey: randomBytes(32).toString('base64') }
        },
        { repositoryHosting: { [repositoryProvider]: { transport } } }
      );
      const registered = await world.app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email: 'worker-repository@example.test', password: 'Isolated-worker-test-123' }
      });
      expect(registered.statusCode, registered.body).toBe(201);
      const headers = {
        host: 'localhost',
        origin: 'http://localhost',
        cookie: accountCookie(registered)
      };
      const post = async (url: string, payload: object) => {
        const response = await world.app.inject({ method: 'POST', url, headers, payload });
        expect(response.statusCode, response.body).toBeLessThan(300);
        return response.json();
      };
      const user = (
        await world.pool.query('SELECT id,tenant_id FROM identity_users WHERE email=$1', [
          'worker-repository@example.test'
        ])
      ).rows[0]!;
      const actor = { tenantId: String(user.tenant_id), userId: String(user.id) };
      const principal: ExecutionPrincipal = {
        tenantId: actor.tenantId,
        workspaceId: world.config.runtime.workspaceId,
        subject: { kind: 'user', id: actor.userId },
        source: 'http-session',
        delegatedBy: null
      };
      const projectId: string = (
        await post('/api/v1/projects', { name: 'Worker repository', commandKey: 'project' })
      ).project.id;
      await post(`/api/v1/projects/${projectId}/files/write`, {
        path: 'main.txt',
        content: 'initial\n',
        expectedVersion: 0
      });
      const connectionId: string = (
        await post('/api/v1/connections', {
          connectorId: repositoryProvider,
          account: { accessToken: token, operations }
        })
      ).connection.connectionId;
      const provider = (
        await post('/api/v1/model-providers?scope=own', {
          providerKey: 'repository-worker',
          name: 'Repository worker fixture',
          baseUrl: 'https://fixture.invalid/v1',
          apiKey: 'isolated-worker-model-key'
        })
      ).data;
      const model = (
        await post('/api/v1/models?scope=own', {
          providerId: provider.id,
          modelId: 'repository-worker-model',
          upstreamModelId: 'repository-worker-model',
          name: 'Repository worker fixture'
        })
      ).data;
      await post('/api/self/v1/models/default', {
        modelScope: 'personal',
        defaultModelId: model.id
      });
      const repository = {
        provider: repositoryProvider,
        externalId: '42',
        owner: 'owner',
        name: 'app',
        fullName: 'owner/app'
      } as RemoteRepositoryView;
      const manager = ProjectWorkspaceManager.forPostgres(world.pool, {
        directory: join(root, 'workspaces')
      });
      // Seed a fetched observation using actual container Git. Network fetch is
      // covered separately; this case proves the worker's task and file owners.
      const seeded = await manager.withWorkspace(actor, projectId, async (session) => {
        const run = async (...args: string[]) => {
          const result = await session.runCommand(args);
          expect(result.exitCode, result.stderr.text).toBe(0);
          return result.stdout.text.trim();
        };
        await run('git', 'config', 'user.name', 'Worker fixture');
        await run('git', 'config', 'user.email', 'worker@example.invalid');
        const localCommit = await run('git', 'rev-parse', 'HEAD');
        await run('node', '-e', "require('fs').writeFileSync('main.txt', 'remote content\\n')");
        await run('git', 'add', 'main.txt');
        await run('git', 'commit', '-qm', 'Remote update');
        const remoteCommit = await run('git', 'rev-parse', 'HEAD');
        await run('git', 'update-ref', repositoryTrackingRef(repository, 'main'), remoteCommit);
        await run('git', 'reset', '--hard', localCommit);
        return { localCommit, remoteCommit };
      });
      const request = {
        projectId,
        owner: 'owner',
        repo: 'app',
        branch: 'main',
        expectedRepositoryId: '42',
        ...seeded.value
      };
      let generations = 0,
        merges = 0;
      const issued: string[] = [];
      const modelClient: ModelClient = {
        id: 'repository-worker-protocol-fixture',
        async generate(input) {
          generations++;
          const toolResults = input.transcript.filter((entry) => entry.role === 'tool');
          const result = (index: number, name: string) => {
            const message = toolResults[index];
            expect(message, `Missing ${name} receipt in the model transcript`).toBeDefined();
            return JSON.parse(message!.content!);
          };
          const invoke = (name: string, args: object) => {
            issued.push(name);
            return {
              content: null,
              toolCalls: [
                {
                  id: `repository-${issued.length}`,
                  name: `connector.${repositoryProvider}.${name}`,
                  arguments: JSON.stringify(args)
                }
              ]
            };
          };
          if (!toolResults.length) return invoke('compare', request);
          const comparison = result(0, 'compare').comparison;
          expect(comparison.files.map((file: { path: string }) => file.path)).toEqual(['main.txt']);
          if (toolResults.length === 1)
            return invoke('compare-file', {
              ...request,
              path: 'main.txt',
              expectedRevision: comparison.revision
            });
          const patch = result(1, 'compare-file').patch;
          expect(patch).toContain('-initial');
          expect(patch).toContain('+remote content');
          const reviewInput = { ...request, expectedComparisonRevision: comparison.revision };
          if (toolResults.length === 2) return invoke('integrate-review', reviewInput);
          const review = result(2, 'integrate-review').review;
          expect(review.mode).toBe('fast-forward');
          if (toolResults.length === 3)
            return invoke('integrate', {
              ...reviewInput,
              expectedRevision: review.revision,
              confirm: true
            });
          expect(result(3, 'integrate').result.state).toBe('complete');
          return { content: 'Reviewed change integrated.', toolCalls: [] };
        }
      };
      const withGit = ProjectWorkspaceManager.prototype.withGit;
      const observed = vi
        .spyOn(ProjectWorkspaceManager.prototype, 'withGit')
        .mockImplementation(function <T>(
          this: ProjectWorkspaceManager,
          owner: ProjectActor,
          id: string,
          work: (source: ProjectGitIndexPort) => Promise<T>,
          signal?: AbortSignal
        ) {
          let wrote = false;
          const result = withGit.call(
            this,
            owner,
            id,
            (source) =>
              work({
                ...source,
                run: async (args, index, author) => {
                  const output = await source.run(args, index, author);
                  if (args.includes('merge') && output.exitCode === 0) {
                    merges++;
                    wrote = true;
                  }
                  return output;
                }
              }),
            signal
          ) as Promise<{ value: T; sync: WorkspaceSyncReport }>;
          return result.then((value) => {
            if (wrote && outcome === 'lost-response') throw Error(token);
            return value;
          });
        });
      restore = () => observed.mockRestore();
      // Keep the API-owned pool alive; no API requests are issued after this
      // point, while the restarted worker uses its own independent pool.
      const config = configSchema.parse({ ...world.config, artifacts: null });
      let workerPool: Pool | undefined;
      const openWorker = () => {
        const pool = createPool(world.config.database!, () => {});
        workerPool = pool;
        cleanup.push(() => pool.end());
        return composeExecutionWorker({
          context: new Context(),
          config,
          pool,
          permissionControl,
          modelClient,
          repositoryHosting: { [repositoryProvider]: { transport } }
        });
      };
      worker = await openWorker();
      const submitted = await worker.service.submit(
        {
          idempotencyKey: 'repository-task',
          prompt: 'Review and integrate the fetched change.',
          approvalMode: 'full_access',
          budget: { maxCalls: 12, maxAttemptsPerCall: 2, runDeadlineMs: 90_000 }
        },
        {
          principal,
          model: { identifier: model.id },
          deferInitialization: true,
          connectors: [{ connectorId: repositoryProvider, connectionId, operations }]
        }
      );
      expect(submitted.outcome, JSON.stringify(submitted)).toBe('created');
      if (submitted.outcome !== 'created') throw Error('Worker admission refused');
      expect(submitted.run.binding).not.toBeNull();
      expect(JSON.stringify(submitted.run.binding)).not.toContain(token);
      expect(generations).toBe(0);
      const runId = submitted.run.id;
      await worker.close();
      worker = await openWorker();
      const store = new PgRunStore(workerPool!);
      let failure: unknown = null;
      await expect
        .poll(
          async () => {
            await worker!.runOnce();
            const run = await store.getRun(runId);
            failure = run?.failure;
            return run?.status;
          },
          { timeout: 60_000, interval: 25 }
        )
        .toBe(outcome === 'complete' ? 'succeeded' : 'failed')
        // A run that failed early names why; the status alone hides it.
        .catch((error: unknown) => {
          throw new Error(`${String(error)} :: ${JSON.stringify(failure)}`);
        });
      expect(issued).toEqual(operations);
      expect(merges).toBe(1);
      expect(generations).toBe(outcome === 'complete' ? 5 : 4);
      const calls = (await store.listCalls(runId)).filter((call) => call.kind === 'tool');
      expect(calls.map((call) => call.status)).toEqual([
        'succeeded',
        'succeeded',
        'succeeded',
        outcome === 'complete' ? 'succeeded' : 'unknown'
      ]);
      if (outcome !== 'complete') {
        expect((await store.getRun(runId))?.failure?.code).toBe('unknown_side_effect');
        expect(calls.at(-1)?.error?.code).toBe('connector_effect_unknown');
      }
      expect(JSON.stringify(calls)).not.toContain(token);
      const files = pgProjectFiles(workerPool!);
      const file = await files.read(actor, projectId, 'main.txt');
      expect('text' in file && file.text).toBe('remote content\n');
      await worker.close();
      worker = await openWorker();
      await worker.runOnce();
      expect(generations).toBe(outcome === 'complete' ? 5 : 4);
      expect(merges).toBe(1);
      expect(
        (await pgProjectFiles(workerPool!).read(actor, projectId, 'main.txt')).file.version
      ).toBe(file.file.version);
    } finally {
      try {
        await worker?.close();
      } finally {
        restore?.();
        for (const close of cleanup.reverse()) await close();
      }
    }
  },
  180_000
);
