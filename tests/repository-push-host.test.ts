import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, realpath, rm, writeFile, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { repositoryPushArguments } from '@keeco/plugins/project-files';
import type { PersonalLocalRuntime } from '../apps/api/src/local-entry.js';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

const execute = promisify(execFile);
let root: string, work: string, remote: string, host: PersonalLocalRuntime;
let headers: Record<string, string>, connectionId: string, projectId: string;
let sends = 0,
  opened = 0,
  closed = 0,
  mode: 'normal' | 'lost' | 'wait' = 'normal';
let waiting = false,
  stopped = false;
const token = 'isolated-push-token-only';
let branchResponse: 'normal' | 'wrong-name' | 'missing' | 'identity-change' = 'normal';
let remoteIdentity = 2;
const key = randomBytes(32);
const post = (url: string, payload: object, custom = headers) =>
  host.app.inject({ method: 'POST', url, payload, headers: custom });
const query = (path: string, extra: Record<string, string> = {}) =>
  host.app.inject({
    url: `/api/v1/repositories/${path}?${new URLSearchParams({ provider: 'github', connectionId, projectId, owner: 'fixture', repo: 'source', ...extra })}`,
    headers
  });
async function git(args: string[], cwd = work) {
  try {
    return {
      exitCode: 0,
      text: (
        await execute('git', args, {
          cwd,
          timeout: 10000,
          env: {
            PATH: process.env.PATH,
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_AUTHOR_NAME: 'Test',
            GIT_AUTHOR_EMAIL: 'test@example.invalid',
            GIT_COMMITTER_NAME: 'Test',
            GIT_COMMITTER_EMAIL: 'test@example.invalid',
            LC_ALL: 'C'
          }
        })
      ).stdout
    };
  } catch (error) {
    const failure = error as { code: number; stdout: string };
    return { exitCode: failure.code, text: failure.stdout ?? '' };
  }
}
async function commit(text: string) {
  await writeFile(join(work, 'main.txt'), text);
  expect((await git(['add', 'main.txt'])).exitCode).toBe(0);
  expect((await git(['commit', '-qm', text])).exitCode).toBe(0);
}
async function reviewed(branch: string, commandKey: string) {
  const response = await query('push-review', { branch });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json().review.unavailableReason).toBeNull();
  return {
    provider: 'github',
    connectionId,
    owner: 'fixture',
    repo: 'source',
    projectId,
    branch,
    commandKey,
    expectedRevision: response.json().review.revision
  };
}
async function until(check: () => Promise<boolean>) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('condition did not settle');
}
beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-push-host-')));
  work = join(root, 'source');
  remote = join(root, 'remote.git');
  await mkdir(work);
  expect((await git(['init', '-b', 'main'])).exitCode).toBe(0);
  expect((await git(['init', '--bare', remote])).exitCode).toBe(0);
  await commit('initial');
  host = await startPersonalLocal(
    configSchema.parse({
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1',
        cookieName: 'isolated_push'
      },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'silent' }
    }),
    {
      hostKey: {
        id: 'push-test',
        state: async () => 'available',
        current: async () => ({ keyId: 'push-test', key }),
        historical: async () => null,
        close: async () => {},
        chooseProjectDirectory: async () => work
      },
      repositoryHosting: {
        github: {
          transport: {
            get: async ({ url }) => {
              const path = new URL(url).pathname;
              if (path.includes('/branches/')) {
                if (branchResponse === 'missing') return { status: 404 };
                const name = decodeURIComponent(path.split('/branches/')[1]!);
                const value = await git(['rev-parse', `refs/heads/${name}`], remote);
                if (branchResponse === 'identity-change') remoteIdentity = 3;
                return {
                  status: 200,
                  json: {
                    name: branchResponse === 'wrong-name' ? 'other' : name,
                    commit: { sha: value.text.trim() }
                  }
                };
              }
              return {
                status: 200,
                json:
                  new URL(url).pathname === '/user'
                    ? { id: 1, login: 'fixture' }
                    : {
                        id: remoteIdentity,
                        name: 'source',
                        owner: { login: 'fixture' },
                        private: true,
                        default_branch: 'main'
                      }
              };
            }
          }
        }
      },
      // Real Git remote behind an explicit trusted host port; no real provider credentials.
      repositoryPushTransport: async (input) => {
        await input.validate();
        opened++;
        expect(input.token).toBe(token);
        return {
          fetch: async (branch) => {
            await input.validate();
            const received = await git([
              'fetch',
              '--no-tags',
              '--no-write-fetch-head',
              remote,
              `refs/heads/${branch}`
            ]);
            if (received.exitCode !== 0) throw Error('fixture fetch failed');
            return (await git(['rev-parse', `refs/heads/${branch}`], remote)).text.trim();
          },
          head: async (branch) => {
            await input.validate();
            const result = await git([
              'ls-remote',
              '--exit-code',
              '--refs',
              remote,
              `refs/heads/${branch}`
            ]);
            if (result.exitCode === 2) return null;
            expect(result.exitCode).toBe(0);
            return result.text.trim().split('\t')[0]!;
          },
          send: async (args) => {
            await input.validate();
            sends++;
            if (mode === 'wait') {
              waiting = true;
              await new Promise<void>((resolve, reject) => {
                const abort = () => {
                  stopped = true;
                  reject(new Error('stopped'));
                };
                if (input.signal.aborted) abort();
                else input.signal.addEventListener('abort', abort, { once: true });
              });
            }
            const result = await git(
              repositoryPushArguments(args.commit, args.branch, args.expectedRemote, remote)
            );
            if (mode === 'lost') throw new Error('lost response');
            return result;
          },
          close: async () => {
            closed++;
          }
        };
      }
    }
  );
  const bootstrap = await host.owners.bootstrap({
    ip: '127.0.0.1',
    userAgent: 'isolated-push'
  });
  headers = {
    host: '127.0.0.1',
    origin: 'http://127.0.0.1',
    cookie: `isolated_push=${bootstrap.token}`
  };
  const selected = (await post('/api/v1/projects/local-folder/choose', {})).json().selection;
  const project = await post('/api/v1/projects/local-folder/create', {
    name: '推送测试',
    commandKey: 'create-push-project',
    selectionToken: selected.token
  });
  expect(project.statusCode, project.body).toBe(200);
  projectId = project.json().project.id;
  const connection = await post('/api/v1/connections', {
    connectorId: 'github',
    account: { accessToken: token, operations: ['repository'] }
  });
  expect(connection.statusCode, connection.body).toBe(201);
  connectionId = connection.json().connection.connectionId;
});
afterAll(async () => {
  await host?.close();
  if (root) await rm(root, { recursive: true, force: true });
});

it('persists only a verified project repository target, rejects stale/foreign writes, and never grants push', async () => {
  const url = `/api/v1/projects/${projectId}/repository`;
  const read = async () =>
    (await host.app.inject({ url: `/api/v1/projects/${projectId}`, headers })).json().project;
  const initial = await read();
  const repository = {
    provider: 'github',
    connectionId,
    owner: 'fixture',
    repo: 'source',
    externalId: '2',
    branch: 'feature/中文'
  };
  expect(
    (
      await post(url, {
        expectedRevision: initial.revision,
        repository: { ...repository, externalId: 'wrong' }
      })
    ).statusCode
  ).toBe(409);
  expect((await read()).repository).toBeUndefined();
  expect(
    (
      await post(url, {
        expectedRevision: initial.revision,
        repository: { ...repository, token: 'forbidden' }
      })
    ).statusCode
  ).toBe(400);
  expect(
    (
      await post(
        url,
        { expectedRevision: initial.revision, repository },
        { ...headers, cookie: '' }
      )
    ).statusCode
  ).toBe(401);
  expect(
    (
      await post(`/api/v1/projects/${newEntityId()}/repository`, {
        expectedRevision: 1,
        repository
      })
    ).statusCode
  ).toBe(403);
  const saved = await post(url, { expectedRevision: initial.revision, repository });
  expect(saved.statusCode, saved.body).toBe(200);
  expect(saved.json().project.repository).toEqual(repository);
  expect((await read()).repository).toEqual(repository);
  expect((await query('push-review', { branch: 'main' })).statusCode).toBe(403);
  expect(sends).toBe(0);
  expect(
    (await post(url, { expectedRevision: initial.revision, repository: null })).statusCode
  ).toBe(409);
  const concurrent = await Promise.all(
    ['one', 'two'].map((branch) =>
      post(url, {
        expectedRevision: saved.json().project.revision,
        repository: { ...repository, branch }
      })
    )
  );
  expect(concurrent.map((response) => response.statusCode).sort()).toEqual([200, 409]);
  const latest = await read();
  const cleared = await post(url, { expectedRevision: latest.revision, repository: null });
  expect(cleared.statusCode, cleared.body).toBe(200);
  expect((await read()).repository).toBeUndefined();
});

it('requires independent review and push grants and rejects unauthorized targets before execution', async () => {
  expect((await query('push-review', { branch: 'main' })).statusCode).toBe(403);
  expect(opened).toBe(0);
  expect(
    (
      await post(`/api/v1/connections/${connectionId}/operations`, {
        operations: ['push-review', 'push-submissions']
      })
    ).statusCode
  ).toBe(200);
  const input = await reviewed('main', 'first-push-command');
  expect((await post('/api/v1/repositories/pushes', input)).statusCode).toBe(403);
  expect(sends).toBe(0);
  expect(
    (await post(`/api/v1/connections/${connectionId}/operations`, { operations: ['push'] }))
      .statusCode
  ).toBe(200);
  expect(
    (
      await post('/api/v1/repositories/pushes', input, {
        ...headers,
        origin: 'https://other.invalid'
      })
    ).statusCode
  ).toBe(403);
  expect(
    (await query('push-review', { branch: 'main', projectId: newEntityId() })).statusCode
  ).toBe(403);
  expect((await query('push-review', { branch: 'main', repo: 'forged' })).statusCode).toBe(409);
  expect(sends).toBe(0);
});
it('pushes one reviewed commit through authenticated HTTP and returns scoped durable records', async () => {
  const input = await reviewed('main', 'first-push-command');
  const responses = await Promise.all([
    post('/api/v1/repositories/pushes', input),
    post('/api/v1/repositories/pushes', input)
  ]);
  expect(responses.map((response) => response.statusCode)).toEqual([200, 200]);
  const result = (await post('/api/v1/repositories/pushes', input)).json().submission;
  expect(result).toMatchObject({
    status: 'succeeded',
    writeAttempt: 'reported',
    branch: 'main',
    projectId
  });
  expect(sends).toBe(1);
  expect((await query('push-submissions')).json().submissions).toEqual([result]);
  expect((await query('push-submissions', { repo: 'other' })).json().submissions).toEqual([]);
  expect(
    JSON.stringify(
      (
        await host.runtime.context.sqliteDatabase.query(
          'SELECT record FROM repository_push_submissions'
        )
      ).rows
    )
  ).not.toContain(token);
  expect(opened).toBe(closed);
});
it('refuses stale review and preserves lost-response writes without resending', async () => {
  const stale = await reviewed('main', 'stale-push-command');
  await commit('second');
  expect((await post('/api/v1/repositories/pushes', stale)).statusCode).toBe(409);
  expect(sends).toBe(1);
  const input = await reviewed('main', 'lost-push-command');
  mode = 'lost';
  const response = await post('/api/v1/repositories/pushes', input);
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json().submission.status).toBe('unknown');
  mode = 'normal';
  expect((await post('/api/v1/repositories/pushes', input)).json()).toEqual(response.json());
  expect(sends).toBe(2);
  expect((await git(['rev-parse', 'main'], remote)).text).toBe(
    (await git(['rev-parse', 'HEAD'])).text
  );
});
it('verifies a lost response through the provider read API without reopening the local Git source or rewriting the receipt', async () => {
  const input = {
    provider: 'github',
    connectionId,
    projectId,
    owner: 'fixture',
    repo: 'source',
    commandKey: 'lost-push-command'
  };
  expect((await post('/api/v1/repositories/pushes/verify', input)).statusCode).toBe(403);
  expect(
    (await post(`/api/v1/connections/${connectionId}/operations`, { operations: ['verify-push'] }))
      .statusCode
  ).toBe(200);
  const before = opened;
  const moved = work + '-moved';
  await rename(work, moved);
  try {
    const response = await post('/api/v1/repositories/pushes/verify', input);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().submission).toMatchObject({
      status: 'unknown',
      verification: { matches: true }
    });
    expect(
      (await query('push-submissions', { commandKey: input.commandKey })).json().submissions
    ).toEqual([response.json().submission]);
    expect(opened).toBe(before);
    expect(sends).toBe(2);
  } finally {
    await rename(moved, work);
  }
  for (const responseMode of ['wrong-name', 'missing', 'identity-change'] as const) {
    branchResponse = responseMode;
    const response = await post('/api/v1/repositories/pushes/verify', input);
    expect(response.statusCode).toBe(
      responseMode === 'missing' ? 404 : responseMode === 'identity-change' ? 409 : 502
    );
    remoteIdentity = 2;
  }
  branchResponse = 'normal';
  expect(
    (
      await host.runtime.context.sqliteDatabase.query(
        'SELECT id FROM repository_push_verifications'
      )
    ).rows
  ).toHaveLength(1);
  expect(sends).toBe(2);
});
it('fetches remote history through a separately authorized HTTP operation without changing HEAD or sending a push', async () => {
  const input = {
    provider: 'github',
    expectedRepositoryId: '2',
    connectionId,
    projectId,
    owner: 'fixture',
    repo: 'source',
    branch: 'main'
  };
  expect((await post('/api/v1/repositories/fetch', input)).statusCode).toBe(403);
  expect(
    (await post(`/api/v1/connections/${connectionId}/operations`, { operations: ['fetch'] }))
      .statusCode
  ).toBe(200);
  const local = (await git(['rev-parse', 'HEAD'])).text.trim();
  const tree = (await git(['rev-parse', 'HEAD^{tree}'])).text.trim();
  const next = (
    await git(['commit-tree', tree, '-p', local, '-m', 'Remote advance'], remote)
  ).text.trim();
  expect((await git(['update-ref', 'refs/heads/main', next], remote)).exitCode).toBe(0);
  const response = await post('/api/v1/repositories/fetch', input);
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json().fetched).toMatchObject({
    commit: next,
    localCommit: local,
    ahead: 0,
    behind: 1,
    related: true,
    commits: [{ commit: next, subject: 'Remote advance' }]
  });
  const comparisonInput = {
    branch: 'main',
    expectedRepositoryId: '2',
    localCommit: local,
    remoteCommit: next
  };
  expect((await query('compare', comparisonInput)).statusCode).toBe(403);
  expect(
    (await post(`/api/v1/connections/${connectionId}/operations`, { operations: ['compare'] }))
      .statusCode
  ).toBe(200);
  const transportsBeforeRead = opened;
  const compared = await query('compare', comparisonInput);
  expect(compared.statusCode, compared.body).toBe(200);
  expect(compared.json().comparison).toMatchObject({
    mode: 'incoming',
    baseCommit: local,
    files: []
  });
  const fileInput = {
    ...comparisonInput,
    path: 'missing.ts',
    expectedRevision: compared.json().comparison.revision
  };
  expect((await query('compare-file', fileInput)).statusCode).toBe(403);
  expect(
    (await post(`/api/v1/connections/${connectionId}/operations`, { operations: ['compare-file'] }))
      .statusCode
  ).toBe(200);
  expect((await query('compare-file', fileInput)).statusCode).toBe(403);
  expect((await query('compare', { ...comparisonInput, remoteCommit: local })).statusCode).toBe(
    409
  );
  expect(
    (await query('compare', { ...comparisonInput, projectId: newEntityId() })).statusCode
  ).toBe(403);
  expect(opened).toBe(transportsBeforeRead);
  expect((await git(['rev-parse', 'HEAD'])).text.trim()).toBe(local);
  expect(sends).toBe(2);
  expect(
    (await post('/api/v1/repositories/fetch', { ...input, projectId: newEntityId() })).statusCode
  ).toBe(403);
  expect((await post('/api/v1/repositories/fetch', { ...input, path: '/tmp' })).statusCode).toBe(
    400
  );
  const integrateInput = {
    ...comparisonInput,
    expectedComparisonRevision: compared.json().comparison.revision
  };
  expect((await query('integrate-review', integrateInput)).statusCode).toBe(403);
  expect(
    (
      await post(`/api/v1/connections/${connectionId}/operations`, {
        operations: ['integrate-review']
      })
    ).statusCode
  ).toBe(200);
  const integrateReview = await query('integrate-review', integrateInput);
  expect(integrateReview.statusCode, integrateReview.body).toBe(200);
  expect(integrateReview.json().review.mode).toBe('fast-forward');
  const integrateCommand = {
    ...input,
    ...integrateInput,
    expectedRevision: integrateReview.json().review.revision,
    confirm: true
  };
  expect((await post('/api/v1/repositories/integrate', integrateCommand)).statusCode).toBe(403);
  expect(
    (await post(`/api/v1/connections/${connectionId}/operations`, { operations: ['integrate'] }))
      .statusCode
  ).toBe(200);
  const integrated = await post('/api/v1/repositories/integrate', integrateCommand);
  expect(integrated.statusCode, integrated.body).toBe(200);
  expect(integrated.json().result.state).toBe('complete');
  expect((await git(['rev-parse', 'HEAD'])).text.trim()).toBe(next);
  expect((await post('/api/v1/repositories/integrate', integrateCommand)).statusCode).toBe(409);
  expect(opened).toBe(transportsBeforeRead);
  expect(sends).toBe(2);
});
it('stops a running transport when the connection is revoked and retains the uncertain receipt', async () => {
  const project = (await host.app.inject({ url: `/api/v1/projects/${projectId}`, headers })).json()
    .project;
  const link = await post(`/api/v1/projects/${projectId}/repository`, {
    expectedRevision: project.revision,
    repository: {
      provider: 'github',
      connectionId,
      externalId: '2',
      owner: 'fixture',
      repo: 'source',
      branch: 'main'
    }
  });
  expect(link.statusCode, link.body).toBe(200);
  const input = await reviewed('revoked', 'revoked-push-command');
  mode = 'wait';
  const result = post('/api/v1/repositories/pushes', input).then((value) => value);
  await until(async () => waiting);
  expect((await post(`/api/v1/connections/${connectionId}/disconnect`, {})).statusCode).toBe(200);
  await until(async () => stopped);
  const cleared = await post(`/api/v1/projects/${projectId}/repository`, {
    expectedRevision: link.json().project.revision,
    repository: null
  });
  expect(cleared.statusCode, cleared.body).toBe(200);
  expect(cleared.json().project.repository).toBeUndefined();
  expect((await result).statusCode).toBe(409);
  const rows = await host.runtime.context.sqliteDatabase.query(
    'SELECT record FROM repository_push_submissions WHERE command_key=?',
    [input.commandKey]
  );
  expect(JSON.parse(String(rows.rows[0]!.record))).toMatchObject({
    status: 'unknown',
    writeAttempt: 'may-have-started'
  });
  expect(opened).toBe(closed);
});
