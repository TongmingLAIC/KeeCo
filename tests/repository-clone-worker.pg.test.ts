import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Context } from '@keeco/cordis';
import { expect, it, vi } from 'vitest';
import { configSchema } from '@keeco/config';
import { PgRunStore, type ExecutionPrincipal, type ModelClient } from '@keeco/agent-runtime';
import {
  composeExecutionWorker,
  ContainerRepositoryCloneRunner,
  ContainerRepositoryGitRuntime
} from '@keeco/execution-plane';
import { pgProjectFiles, pgProjects } from '@keeco/plugins/sessions';
import type { RepositoryCloneView } from '@keeco/contracts';
import type { RepositoryHostingOptions } from '@keeco/repository-hosting';
import { accountCookie, accountWorld } from './helpers/account-world.js';
import { mkDockerMountableDir } from './helpers/docker-mountable.js';
import { permissionControl } from './helpers/permission-policy.js';

vi.mock('node:dns/promises', () => ({ lookup: async () => [{ address: '8.8.8.8' }] }));
const testPg = existsSync('.local/test-database.yaml') ? it : it.skip;
const execute = promisify(execFile);
const operations = ['clone-project', 'clone-jobs', 'clone-status', 'cancel-clone'];

testPg.each(
  (['github', 'gitee'] as const).flatMap((provider) =>
    (['completed', 'canceled'] as const).map((outcome) => ({ provider, outcome }))
  )
)(
  '$provider worker observes and recovers a $outcome clone without restarting it',
  async ({ provider, outcome }) => {
    const cleanup: (() => Promise<unknown>)[] = [];
    const root = await realpath(mkDockerMountableDir('clone-worker'));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    let worker: Awaited<ReturnType<typeof composeExecutionWorker>> | undefined;
    try {
      const source = join(root, 'source');
      await mkdir(source);
      const env = {
        PATH: process.env.PATH,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 'Fixture',
        GIT_AUTHOR_EMAIL: 'fixture@example.test',
        GIT_COMMITTER_NAME: 'Fixture',
        GIT_COMMITTER_EMAIL: 'fixture@example.test'
      };
      const git = (args: string[]) => execute('git', args, { cwd: source, env });
      await git(['init', '-b', 'main']);
      await writeFile(join(source, 'main.ts'), 'export const fromRepository = true;\n');
      await git(['add', '.']);
      await git(['commit', '-qm', 'Initial']);
      const runner = new ContainerRepositoryCloneRunner({
        runtime: async (destination) => {
          const runtime = await ContainerRepositoryGitRuntime.create({
            temporaryRoot: destination,
            objectDirectory: destination,
            maximumTimeoutMs: 600_000
          });
          let control = '';
          return {
            temporaryDirectory: async () => {
              control = await runtime.temporaryDirectory();
              await cp(source, join(control, 'fixture'), { recursive: true });
              return control;
            },
            run: (command, network) =>
              runtime.run(
                {
                  ...command,
                  args: [
                    '-c',
                    'protocol.file.allow=always',
                    ...command.args.map((arg) =>
                      arg === `https://${provider}.com/owner/app.git` &&
                      command.args.includes('clone')
                        ? join(control, 'fixture')
                        : arg
                    )
                  ]
                },
                network
              )
          };
        }
      });
      const token = 'isolated-worker-clone-token';
      const transport: NonNullable<RepositoryHostingOptions['transport']> = {
        get: async ({ url, token: secret }) => {
          expect(secret).toBe(token);
          return {
            status: 200,
            json: new URL(url).pathname.endsWith('/user')
              ? { id: 1, login: 'owner' }
              : {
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
        'clone_worker',
        {
          projects: { workspacesDirectory: join(root, 'workspaces') },
          secrets: { masterKey: randomBytes(32).toString('base64') }
        },
        { repositoryHosting: { [provider]: { transport } } }
      );
      const registered = await world.app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email: 'clone-worker@example.test', password: 'Isolated-clone-worker-123' }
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
      const connectionId: string = (
        await post('/api/v1/connections', {
          connectorId: provider,
          account: { accessToken: token, operations }
        })
      ).connection.connectionId;
      const catalogProvider = (
        await post('/api/v1/model-providers?scope=own', {
          providerKey: 'clone-worker',
          name: 'Clone worker fixture',
          baseUrl: 'https://fixture.invalid/v1',
          apiKey: 'isolated-model-key'
        })
      ).data;
      const model = (
        await post('/api/v1/models?scope=own', {
          providerId: catalogProvider.id,
          modelId: 'clone-worker-model',
          upstreamModelId: 'clone-worker-model',
          name: 'Clone worker fixture'
        })
      ).data;
      const user = (
        await world.pool.query(
          "SELECT id,tenant_id FROM identity_users WHERE email='clone-worker@example.test'"
        )
      ).rows[0]!;
      const actor = { tenantId: String(user.tenant_id), userId: String(user.id) };
      const principal: ExecutionPrincipal = {
        tenantId: actor.tenantId,
        workspaceId: world.config.runtime.workspaceId,
        subject: { kind: 'user', id: actor.userId },
        source: 'http-session',
        delegatedBy: null
      };
      let release: (() => void) | undefined,
        starts = 0,
        recovering = false;
      let jobId = '',
        projectId: string | null = null;
      const issued: string[] = [];
      const modelClient: ModelClient = {
        id: 'clone-worker-protocol-fixture',
        async generate(input) {
          const results = input.transcript.filter((entry) => entry.role === 'tool');
          const invoke = (operation: string, args: object) => {
            issued.push(operation);
            return {
              content: null,
              toolCalls: [
                {
                  id: `clone-${issued.length}`,
                  name: `connector.${provider}.${operation}`,
                  arguments: JSON.stringify(args)
                }
              ]
            };
          };
          if (!results.length)
            return recovering
              ? invoke('clone-jobs', {})
              : invoke('clone-project', {
                  owner: 'owner',
                  repo: 'app',
                  projectName: 'Worker clone',
                  commandKey: 'worker-clone-command'
                });
          const last = JSON.parse(results.at(-1)!.content!);
          if (recovering) {
            if (results.length === 1) {
              expect(last.clones.map((job: RepositoryCloneView) => job.id)).toEqual([jobId]);
              return invoke('clone-status', { jobId, waitMs: 20_000 });
            }
          } else if (results.length === 1) {
            jobId = last.clone.id;
            expect(last).toMatchObject({ projectReady: false, pending: true });
            return invoke('clone-status', { jobId });
          } else if (results.length === 2) {
            expect(last).toMatchObject({
              clone: { id: jobId },
              projectReady: false,
              pending: true
            });
            if (outcome === 'canceled') return invoke('cancel-clone', { jobId });
            await vi.waitFor(() => expect(release).toBeDefined());
            release!();
            return invoke('clone-status', { jobId, waitMs: 20_000 });
          } else if (outcome === 'canceled' && results.length === 3) {
            expect(['canceling', 'canceled']).toContain(last.clone.status);
            expect(last).toMatchObject({
              pending: last.clone.status === 'canceling',
              projectReady: false
            });
            return invoke('clone-status', { jobId, waitMs: 20_000 });
          }
          expect(last).toMatchObject({
            clone: { id: jobId, status: outcome },
            pending: false,
            projectReady: outcome === 'completed'
          });
          projectId = last.clone.projectId;
          return {
            content: outcome === 'completed' ? 'Project is ready.' : 'Clone has stopped.',
            toolCalls: []
          };
        }
      };
      await world.app.close();
      const config = configSchema.parse({ ...world.config, artifacts: null });
      const openWorker = () =>
        composeExecutionWorker({
          permissionControl,
          context: new Context(),
          config,
          pool: world.pool,
          modelClient,
          repositoryHosting: { [provider]: { transport } },
          repositoryCloneRunner: {
            run: async (input) => {
              starts++;
              await new Promise<void>((resolve, reject) => {
                const stop = () => {
                  input.signal.removeEventListener('abort', stop);
                  reject(input.signal.reason);
                };
                release = () => {
                  input.signal.removeEventListener('abort', stop);
                  resolve();
                };
                if (input.signal.aborted) stop();
                else input.signal.addEventListener('abort', stop, { once: true });
              });
              await runner.run(input);
            }
          }
        });
      worker = await openWorker();
      const store = new PgRunStore(world.pool);
      const task = async (key: string) => {
        const submitted = await worker!.service.submit(
          {
            idempotencyKey: key,
            prompt: recovering ? 'Inspect the previous clone.' : 'Clone and observe the project.',
            approvalMode: 'full_access',
            budget: { maxCalls: 12, maxAttemptsPerCall: 2, runDeadlineMs: 90_000 }
          },
          {
            principal,
            model: { identifier: model.id },
            deferInitialization: true,
            connectors: [{ connectorId: provider, connectionId, operations }]
          }
        );
        expect(submitted.outcome).toBe('created');
        if (submitted.outcome !== 'created') throw Error('Admission refused');
        await expect
          .poll(
            async () => {
              await worker!.runOnce();
              const status = (await store.getRun(submitted.run.id))?.status;
              return status === 'succeeded' || status === 'failed' || status === 'canceled';
            },
            { timeout: 60_000, interval: 25 }
          )
          .toBe(true);
        const calls = (await store.listCalls(submitted.run.id)).filter(
          (call) => call.kind === 'tool'
        );
        expect(
          (await store.getRun(submitted.run.id))?.status,
          JSON.stringify(
            calls.map((call) => ({ capability: call.capabilityId, error: call.error }))
          )
        ).toBe('succeeded');
        expect(calls.every((call) => call.status === 'succeeded')).toBe(true);
        expect(JSON.stringify(calls)).not.toContain(token);
      };
      await task('clone-task');
      expect(starts).toBe(1);
      if (outcome === 'completed') {
        expect(projectId).not.toBeNull();
        const file = await pgProjectFiles(world.pool).read(actor, projectId!, 'main.ts');
        expect('text' in file && file.text).toBe('export const fromRepository = true;\n');
      } else expect((await pgProjects(world.pool).list(actor)).projects).toHaveLength(0);
      await worker.close();
      recovering = true;
      worker = await openWorker();
      await task('clone-observe-after-restart');
      expect(starts).toBe(1);
      expect(issued.filter((operation) => operation === 'clone-project')).toHaveLength(1);
      expect(issued.slice(-2)).toEqual(['clone-jobs', 'clone-status']);
    } finally {
      await worker?.close();
      for (const close of cleanup.reverse()) await close();
    }
  },
  120_000
);
