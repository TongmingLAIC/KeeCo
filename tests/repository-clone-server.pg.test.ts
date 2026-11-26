import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import {
  ContainerRepositoryCloneRunner,
  ContainerRepositoryGitRuntime
} from '@keeco/execution-plane';
import type { RepositoryCloneView } from '@keeco/contracts';
import type { RepositoryHostingTransport } from '@keeco/repository-hosting';
import { accountCookie, accountWorld } from './helpers/account-world.js';
import { mkDockerMountableDir } from './helpers/docker-mountable.js';

vi.mock('node:dns/promises', () => ({ lookup: async () => [{ address: '8.8.8.8' }] }));
const testPg = existsSync('.local/test-database.yaml') ? it : it.skip;
const execute = promisify(execFile);
testPg.each(['github', 'gitee'] as const)(
  '%s authenticated server cloning uses the managed project owner and durable API',
  async (provider) => {
    const cleanup: (() => Promise<unknown>)[] = [];
    const root = await realpath(mkDockerMountableDir('clone-server'));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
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
      await mkdir(join(source, '.vscode'));
      await writeFile(join(source, '.vscode/settings.json'), '{"managed":true}\n');
      await writeFile(join(source, 'main.ts'), 'export const complete = true;\n');
      await git(['add', '.']);
      await git(['commit', '-qm', 'Initial']);
      const token = 'isolated-server-clone-token';
      let starts = 0,
        oversized = false,
        retainedDirectory = '',
        waiting = false,
        entered!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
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
            run: async (command, network) =>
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
      const world = await accountWorld(
        cleanup,
        'clone_server',
        {
          projects: { workspacesDirectory: join(root, 'workspaces') },
          secrets: { masterKey: randomBytes(32).toString('base64') }
        },
        {
          repositoryHosting: {
            [provider]: {
              transport: {
                get: async ({
                  url,
                  token: secret
                }: Parameters<RepositoryHostingTransport['get']>[0]) => {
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
              }
            }
          },
          repositoryCloneRunner: {
            run: async (input) => {
              starts++;
              await input.validate();
              if (waiting) {
                entered();
                await delay(60_000, undefined, { signal: input.signal });
              }
              await runner.run(input);
              if (oversized) {
                retainedDirectory = input.destination;
                await writeFile(
                  join(input.destination, 'large.bin'),
                  Buffer.alloc(1024 * 1024 + 1)
                );
              }
            }
          }
        }
      );
      const requestErrors: unknown[] = [];
      const errorLog = vi.spyOn(world.app.log, 'error').mockImplementation((entry) => {
        requestErrors.push(entry);
      });
      cleanup.push(async () => errorLog.mockRestore());
      const register = async (email: string) => {
        const result = await world.app.inject({
          method: 'POST',
          url: '/api/v1/auth/register',
          payload: { email, password: 'Isolated-clone-server-123' }
        });
        expect(result.statusCode, result.body).toBe(201);
        return accountCookie(result);
      };
      const cookie = await register('owner@example.test'),
        other = await register('other@example.test');
      const post = (url: string, payload: object) =>
        world.app.inject({
          method: 'POST',
          url,
          headers: { cookie, host: 'localhost', origin: 'http://localhost' },
          payload
        });
      expect((await world.app.inject({ url: '/api/v1/repository-clones' })).statusCode).toBe(401);
      const catalog = await world.app.inject({ url: '/api/v1/connectors', headers: { cookie } });
      expect(
        catalog
          .json()
          .connectors.find((row: { connectorId: string }) => row.connectorId === provider)
          .operations.map((row: { id: string }) => row.id)
      ).toContain('clone-project');
      const connected = await post('/api/v1/connections', {
        connectorId: provider,
        account: { accessToken: token, operations: ['repositories'] }
      });
      expect(connected.statusCode, connected.body).toBe(201);
      const connectionId = connected.json().connection.connectionId;
      const input = {
        provider,
        connectionId,
        owner: 'owner',
        repo: 'app',
        name: '项目 / 克隆',
        commandKey: 'server-clone-command'
      };
      expect((await post('/api/v1/repository-clones', input)).statusCode).toBe(403);
      expect(starts).toBe(0);
      const grant = await post(`/api/v1/connections/${connectionId}/operations`, {
        operations: ['clone-project']
      });
      expect(grant.statusCode, grant.body).toBe(200);
      expect(
        (await post('/api/v1/repository-clones', { ...input, destination: '/tmp/client-chosen' }))
          .statusCode
      ).toBe(400);
      expect(
        (
          await world.app.inject({
            method: 'POST',
            url: '/api/v1/repository-clones',
            headers: { cookie, origin: 'https://other.invalid' },
            payload: input
          })
        ).statusCode
      ).toBe(403);
      const accepted = await post('/api/v1/repository-clones', input);
      expect(accepted.statusCode, accepted.body).toBe(200);
      const id = accepted.json().clone.id;
      const wait = async (jobId: string): Promise<RepositoryCloneView> => {
        const deadline = Date.now() + 30_000;
        for (;;) {
          const result = await world.app.inject({
            url: `/api/v1/repository-clones/${jobId}`,
            headers: { cookie }
          });
          expect(result.statusCode, JSON.stringify({ body: result.body, requestErrors })).toBe(200);
          const view = result.json().clone as RepositoryCloneView;
          if (!['queued', 'running', 'canceling'].includes(view.status)) return view;
          if (Date.now() > deadline) throw new Error(JSON.stringify(view));
          await delay(30);
        }
      };
      const complete = await wait(id);
      expect(complete, JSON.stringify({ complete, requestErrors })).toMatchObject({
        status: 'completed',
        destination: input.name
      });
      const file = await world.app.inject({
        url: `/api/v1/projects/${complete.projectId}/files/entry?path=.vscode/settings.json`,
        headers: { cookie }
      });
      expect(file.statusCode, file.body).toBe(200);
      expect(file.json().text).toContain('managed');
      expect((await post('/api/v1/repository-clones', input)).json().clone.id).toBe(id);
      expect(starts).toBe(1);
      expect(
        (
          await world.app.inject({
            url: `/api/v1/repository-clones/${id}`,
            headers: { cookie: other }
          })
        ).statusCode
      ).toBe(403);
      expect(
        (
          await world.app.inject({ url: '/api/v1/repository-clones', headers: { cookie: other } })
        ).json().clones
      ).toEqual([]);
      oversized = true;
      const failed = await post('/api/v1/repository-clones', {
        ...input,
        commandKey: 'server-clone-recover'
      });
      expect(failed.statusCode, failed.body).toBe(200);
      const failedId = failed.json().clone.id;
      expect((await wait(failedId)).status).toBe('failed');
      const recoveryPath = `/api/v1/repository-clones/${failedId}`;
      expect((await post(`${recoveryPath}/recovery-review`, {})).statusCode).toBe(403);
      await post(`/api/v1/connections/${connectionId}/operations`, {
        operations: ['review-clone-recovery']
      });
      const unavailable = await post(`${recoveryPath}/recovery-review`, {});
      expect(unavailable.statusCode, unavailable.body).toBe(200);
      expect(unavailable.json().recovery.revision).toBeNull();
      await rm(join(retainedDirectory, 'large.bin'));
      const review = await post(`${recoveryPath}/recovery-review`, {});
      expect(review.statusCode, review.body).toBe(200);
      const confirmation = { expectedRevision: review.json().recovery.revision, confirm: true };
      expect((await post(`${recoveryPath}/recover`, confirmation)).statusCode).toBe(403);
      await post(`/api/v1/connections/${connectionId}/operations`, {
        operations: ['recover-clone']
      });
      expect(
        (
          await world.app.inject({
            method: 'POST',
            url: `${recoveryPath}/recover`,
            headers: { cookie: other },
            payload: confirmation
          })
        ).statusCode
      ).toBe(403);
      expect(
        (
          await world.app.inject({
            method: 'POST',
            url: `${recoveryPath}/recover`,
            headers: { cookie, origin: 'https://other.invalid' },
            payload: confirmation
          })
        ).statusCode
      ).toBe(403);
      const recovered = await post(`${recoveryPath}/recover`, confirmation);
      expect(recovered.statusCode, recovered.body).toBe(200);
      expect(recovered.json()).toMatchObject({
        projectReady: true,
        clone: { id: failedId, status: 'completed' }
      });
      expect((await post(`${recoveryPath}/recover`, confirmation)).json().clone.projectId).toBe(
        recovered.json().clone.projectId
      );
      expect(starts).toBe(2);
      oversized = false;
      waiting = true;
      const pending = await post('/api/v1/repository-clones', {
        ...input,
        commandKey: 'server-clone-revoked'
      });
      expect(pending.statusCode, pending.body).toBe(200);
      await started;
      const revoked = await post(`/api/v1/connections/${connectionId}/disconnect`, {});
      expect(revoked.statusCode, revoked.body).toBe(200);
      const stopped = await wait(pending.json().clone.id);
      expect(stopped.status).toBe('failed');
      expect(stopped.projectId).toBeNull();
      expect(
        (await world.app.inject({ url: '/api/v1/projects', headers: { cookie } })).json().projects
      ).toHaveLength(2);
      expect(
        JSON.stringify((await world.pool.query('SELECT record FROM repository_clone_jobs')).rows)
      ).not.toContain(token);
    } finally {
      for (const close of cleanup.reverse()) await close();
    }
  },
  120_000
);
