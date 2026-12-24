import { execFile, fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm, readFile, writeFile, realpath, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import type { RepositoryCloneView } from '@keeco/contracts';
import type { PersonalLocalRuntime } from '../apps/api/src/local-entry.js';
import type { LocalRepositoryClones } from '../packages/plugins/src/modules/project-files/local-repository-clones.js';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
const execute = promisify(execFile);
let root: string, parent: string, source: string, host: PersonalLocalRuntime;
let headers: Record<string, string>, connectionId: string;
let mode: 'clone' | 'wait' = 'clone',
  starts = 0,
  stopped = false;
let waiting: (() => void) | undefined;
const token = 'isolated-clone-token';
const key = randomBytes(32);
const post = (url: string, payload: object, custom = headers) =>
  host.app.inject({ method: 'POST', url, payload, headers: custom });
const get = (url: string) => host.app.inject({ url, headers });
async function invokeJob(operation: string, input: Record<string, unknown> = {}) {
  const owner = await host.owners.current();
  if (!owner) throw new Error('Missing local owner');
  return host.runtime.context.connections.service.invoke(
    owner.tenantId,
    owner.userId,
    {
      connectorId: 'github',
      connectionId,
      operations: ['clone-jobs', 'clone-status', 'cancel-clone']
    },
    operation,
    input
  );
}
async function startWaitingClone(name: string): Promise<string> {
  mode = 'wait';
  const ready = new Promise<void>((resolveReady) => {
    waiting = resolveReady;
  });
  const result = await post('/api/v1/repository-clones', await request(name));
  expect(result.statusCode, result.body).toBe(200);
  await ready;
  return result.json().clone.id;
}
async function terminal(id: string) {
  for (let attempt = 0; attempt < 150; attempt++) {
    const response = await get(`/api/v1/repository-clones/${id}`);
    expect(response.statusCode, response.body).toBe(200);
    const job = response.json().clone as RepositoryCloneView;
    if (!['queued', 'running', 'canceling'].includes(job.status)) return job;
    await new Promise((done) => setTimeout(done, 20));
  }
  throw new Error('clone did not reach a terminal state');
}
async function request(name: string) {
  const selected = await post('/api/v1/projects/local-folder/choose', {});
  expect(selected.statusCode, selected.body).toBe(200);
  return {
    provider: 'github',
    connectionId,
    owner: 'fixture',
    repo: 'source',
    directoryName: name,
    selectionToken: selected.json().selection.token,
    commandKey: `clone-command-${name}`
  };
}
async function openHost() {
  host = await startPersonalLocal(
    configSchema.parse({
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1',
        cookieName: 'isolated_clone'
      },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'silent' }
    }),
    {
      hostKey: {
        id: 'clone-test',
        state: async () => 'available',
        current: async () => ({ keyId: 'clone-test', key }),
        historical: async () => null,
        close: async () => {},
        chooseProjectDirectory: async () => parent
      },
      repositoryHosting: {
        github: {
          transport: {
            get: async ({ url }) => ({
              status: 200,
              json:
                new URL(url).pathname === '/user'
                  ? { id: 1, login: 'fixture' }
                  : {
                      id: 2,
                      name: 'source',
                      owner: { login: 'fixture' },
                      private: true,
                      default_branch: 'main'
                    }
            })
          }
        }
      },
      // Actual local Git fixture behind an explicit host port, not a real provider authentication test.
      repositoryCloneRunner: {
        run: async (input) => {
          starts++;
          await input.validate();
          if (mode === 'wait') {
            stopped = false;
            await new Promise<void>((_resolve, reject) => {
              const end = () =>
                setTimeout(() => {
                  stopped = true;
                  reject(new Error('stopped'));
                }, 40);
              if (input.signal.aborted) end();
              else input.signal.addEventListener('abort', end, { once: true });
              waiting?.();
              waiting = undefined;
            });
          }
          input.progress('receiving', 50);
          await execute('git', ['clone', '--', source, input.destination], {
            signal: input.signal
          });
          await execute('git', ['remote', 'set-url', 'origin', input.repository.cloneUrl], {
            cwd: input.destination
          });
          await input.validate();
        }
      }
    }
  );
}
beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-clone-tests-')));
  parent = join(root, 'clones');
  source = join(root, 'source');
  await mkdir(parent);
  await mkdir(source);
  await execute('git', ['init', '-b', 'main'], { cwd: source });
  await writeFile(join(source, 'hello.txt'), 'repository content\n');
  await execute('git', ['add', '.'], { cwd: source });
  await execute(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'initial'],
    { cwd: source }
  );
  await openHost();
  const bootstrap = await host.owners.bootstrap({
    ip: '127.0.0.1',
    userAgent: 'isolated-clone'
  });
  headers = {
    host: '127.0.0.1',
    origin: 'http://127.0.0.1',
    cookie: `isolated_clone=${bootstrap.token}`
  };
  const connection = await post('/api/v1/connections', {
    connectorId: 'github',
    account: { accessToken: token, operations: ['repositories', 'repository', 'branches'] }
  });
  expect(connection.statusCode, connection.body).toBe(201);
  connectionId = connection.json().connection.connectionId;
});
afterAll(async () => {
  await host?.close();
  if (root) await rm(root, { recursive: true, force: true });
});
it('rechecks the legacy repository owner and tenant in the running host', async () => {
  const owner = (await host.owners.current())!;
  const db = host.runtime.context.sqliteDatabase;
  const service = host.runtime.context.connections.service;
  const accountId = newEntityId();
  const lookup = () =>
    service.authorizeUse(owner.tenantId, owner.userId, {
      connectorId: 'github',
      connectionId,
      operations: ['repositories'],
      expectedOwner: { accountId }
    });
  await expect(lookup()).rejects.toThrow();
  await db.transaction([
    {
      sql: 'INSERT INTO identity_accounts(id,owner_user_id,created_at) VALUES(?,?,?)',
      params: [accountId, owner.userId, new Date().toISOString()]
    },
    {
      sql: 'INSERT INTO host_owner_legacy_accounts(account_id,owner_id,migrated_at) VALUES(?,?,?)',
      params: [accountId, owner.ownerId, new Date().toISOString()]
    }
  ]);
  try {
    expect(await lookup()).toMatchObject({ ownerId: owner.ownerId, connectionId });
    await db.query("UPDATE identity_tenants SET status='inactive' WHERE id=?", [owner.tenantId]);
    await expect(lookup()).rejects.toThrow();
    await db.query("UPDATE identity_tenants SET status='active' WHERE id=?", [owner.tenantId]);
    await db.query('DELETE FROM host_owner_legacy_accounts WHERE account_id=?', [accountId]);
    await expect(lookup()).rejects.toThrow();
  } finally {
    await db.query("UPDATE identity_tenants SET status='active' WHERE id=?", [owner.tenantId]);
    await db.query('DELETE FROM host_owner_legacy_accounts WHERE account_id=?', [accountId]);
    await db.query('DELETE FROM identity_accounts WHERE id=?', [accountId]);
  }
});

it('requires explicit clone grants and local-origin folder consent before any clone starts', async () => {
  const input = await request('complete');
  expect((await post('/api/v1/repository-clones', input)).statusCode).toBe(403);
  expect(starts).toBe(0);
  expect(
    (await post(`/api/v1/connections/${connectionId}/operations`, { operations: ['clone'] }))
      .statusCode
  ).toBe(200);
  expect(
    (
      await post('/api/v1/repository-clones', input, {
        ...headers,
        origin: 'https://other.invalid'
      })
    ).statusCode
  ).toBe(403);
  expect(
    (await post('/api/v1/repository-clones', { ...input, selectionToken: 'x'.repeat(40) }))
      .statusCode
  ).toBe(409);
  expect(starts).toBe(0);
});
it('clones real content and binds one project; retries keep the same job and no credential reaches persisted metadata', async () => {
  const input = await request('complete');
  const response = await post('/api/v1/repository-clones', input);
  expect(response.statusCode, response.body).toBe(200);
  const job = await terminal(response.json().clone.id);
  expect(job.status, job.error ?? '').toBe('completed');
  expect(job.projectId).toMatch(/^[0-9a-f-]{36}$/);
  expect(await readFile(join(parent, 'complete', 'hello.txt'), 'utf8')).toBe(
    'repository content\n'
  );
  const project = await get(`/api/v1/projects/${job.projectId}`);
  expect(project.json().project.localFolder.path).toBe(join(parent, 'complete'));
  expect(project.json().project.repository).toEqual({
    provider: 'github',
    connectionId,
    externalId: '2',
    owner: 'fixture',
    repo: 'source',
    branch: 'main'
  });
  expect((await post('/api/v1/repository-clones', input)).json().clone.id).toBe(job.id);
  expect(starts).toBe(1);
  expect((await get('/api/v1/projects')).json().projects).toHaveLength(1);
  expect(
    JSON.stringify(
      (await host.runtime.context.sqliteDatabase.query('SELECT record FROM repository_clones')).rows
    )
  ).not.toContain(token);
  const config = await readFile(join(parent, 'complete', '.git', 'config'), 'utf8');
  expect(config).not.toContain(token);
  expect(config).toContain('https://github.com/fixture/source.git');
  await expect(invokeJob('clone-status', { jobId: job.id })).rejects.toMatchObject({
    code: 'connector_scope_insufficient'
  });
  const grant = await post(`/api/v1/connections/${connectionId}/operations`, {
    operations: ['clone-jobs', 'clone-status', 'cancel-clone']
  });
  expect(grant.statusCode, grant.body).toBe(200);
  expect(await invokeJob('clone-jobs')).toMatchObject({ clones: [{ id: job.id }] });
  expect(await invokeJob('clone-status', { jobId: job.id, waitMs: 20_000 })).toMatchObject({
    clone: { id: job.id, projectId: job.projectId },
    projectReady: true,
    pending: false
  });
  expect(await invokeJob('cancel-clone', { jobId: job.id })).toMatchObject({
    clone: { status: 'completed' }
  });
  expect(starts).toBe(1);
});
it('refuses existing folders and preserves their files', async () => {
  await mkdir(join(parent, 'existing'));
  await writeFile(join(parent, 'existing', 'mine.txt'), 'keep');
  const result = await post('/api/v1/repository-clones', await request('existing'));
  const job = await terminal(result.json().clone.id);
  expect(job.status).toBe('failed');
  expect(job.error).toContain('已经存在');
  expect(await readFile(join(parent, 'existing', 'mine.txt'), 'utf8')).toBe('keep');
  expect(starts).toBe(1);
});
it('reports cancellation as pending until the runner has really stopped', async () => {
  const id = await startWaitingClone('cancel');
  const cancel = await post(`/api/v1/repository-clones/${id}/cancel`, {});
  expect(cancel.json().clone.status).toBe('canceling');
  expect(stopped).toBe(false);
  expect(await invokeJob('cancel-clone', { jobId: id })).toMatchObject({
    pending: true,
    projectReady: false
  });
  expect(await invokeJob('clone-status', { jobId: id, waitMs: 5000 })).toMatchObject({
    clone: { status: 'canceled' },
    pending: false,
    projectReady: false
  });
  expect(stopped).toBe(true);
});
it('stops after the destination directory is replaced without touching the replacement', async () => {
  const id = await startWaitingClone('replaced');
  await rename(join(parent, 'replaced'), join(parent, 'original-partial'));
  await mkdir(join(parent, 'replaced'));
  await writeFile(join(parent, 'replaced', 'mine.txt'), 'keep');
  const job = await terminal(id);
  expect(job.status).toBe('failed');
  expect(job.error).toContain('目标文件夹');
  expect(await readFile(join(parent, 'replaced', 'mine.txt'), 'utf8')).toBe('keep');
  expect(job.projectId).toBeNull();
  expect(stopped).toBe(true);
});
it('publishes project and success receipt atomically without a separate final state write', async () => {
  mode = 'clone';
  const db = host.runtime.context.sqliteDatabase;
  const original = db.query.bind(db);
  const spy = vi.spyOn(db, 'query').mockImplementation(async (sql, params) => {
    if (
      sql.startsWith('UPDATE repository_clones SET record=') &&
      JSON.parse(String(params?.[0])).status === 'completed'
    )
      throw new Error('isolated persistence failure');
    return original(sql, params);
  });
  try {
    const result = await post('/api/v1/repository-clones', await request('persist-failure'));
    const job = await terminal(result.json().clone.id);
    expect(job.status).toBe('completed');
    expect(job.projectId).toBeTruthy();
    expect(job.error).toBeNull();
    expect(await readFile(join(parent, 'persist-failure', 'hello.txt'), 'utf8')).toBe(
      'repository content\n'
    );
  } finally {
    spy.mockRestore();
    mode = 'wait';
  }
});
it('recovers a complete retained native download after reopening the host, without redownloading or leaving partial projects', async () => {
  mode = 'clone';
  const count = starts;
  const priorProjects = (await get('/api/v1/projects')).json().projects.length;
  let db = host.runtime.context.sqliteDatabase;
  const publishes = (statements: readonly { sql: string }[]) =>
    statements.some((statement) =>
      statement.sql.startsWith('UPDATE repository_clones SET record=')
    );
  const failing = { sql: 'SELECT id FROM projects WHERE 0', expectRows: 1 };
  const original = db.transaction.bind(db);
  const originalTransact = db.transact.bind(db);
  const rollbackStatements = vi
    .spyOn(db, 'transaction')
    .mockImplementation(async (statements) =>
      original(publishes(statements) ? [...statements, failing] : statements)
    );
  const rollbackTransact = vi.spyOn(db, 'transact').mockImplementation((work) =>
    originalTransact((tx) => {
      const run = tx.run.bind(tx);
      tx.run = (statements) => run(publishes(statements) ? [...statements, failing] : statements);
      return work(tx);
    })
  );
  const rollback = {
    mockRestore: () => {
      rollbackStatements.mockRestore();
      rollbackTransact.mockRestore();
    }
  };
  let id: string;
  try {
    const response = await post('/api/v1/repository-clones', await request('recover'));
    expect(response.statusCode, response.body).toBe(200);
    id = response.json().clone.id;
    const job = await terminal(id);
    expect(job.status).toBe('failed');
    expect(job.projectId).toBeNull();
    expect((await get('/api/v1/projects')).json().projects).toHaveLength(priorProjects);
    const receipt = (
      await db.query(
        'SELECT download_receipt,repository_metadata FROM repository_clones WHERE id=?',
        [id]
      )
    ).rows[0]!;
    expect(receipt.download_receipt).toBeTruthy();
    expect(JSON.stringify(receipt)).not.toContain(token);
  } finally {
    rollback.mockRestore();
  }
  expect(starts).toBe(count + 1);
  // Close and reopen the SQLite owner and all plugins. No chooser capability survives.
  await host.close();
  await openHost();
  db = host.runtime.context.sqliteDatabase;
  expect((await get(`/api/v1/repository-clones/${id!}`)).json().clone.status).toBe('failed');
  const url = `/api/v1/repository-clones/${id!}`;
  expect((await post(`${url}/recovery-review`, {})).statusCode).toBe(403);
  expect(
    (
      await post(`/api/v1/connections/${connectionId}/operations`, {
        operations: ['review-clone-recovery', 'recover-clone']
      })
    ).statusCode
  ).toBe(200);
  expect(
    (await post(`${url}/recovery-review`, {}, { ...headers, origin: 'https://other.invalid' }))
      .statusCode
  ).toBe(403);
  const response = await post(`${url}/recovery-review`, {});
  expect(response.statusCode, response.body).toBe(200);
  const review = response.json().recovery;
  expect(review).toMatchObject({
    jobId: id!,
    destinationKind: 'local-folder',
    projectName: 'source',
    unavailableReason: null
  });
  expect(review.revision).toMatch(/^[a-f0-9]{64}$/);
  const confirmation = { expectedRevision: review.revision, confirm: true };
  expect(
    (await post(`${url}/recover`, { ...confirmation, expectedRevision: 'f'.repeat(64) })).statusCode
  ).toBe(409);
  expect((await post(`${url}/recover`, { ...confirmation, path: source })).statusCode).toBe(400);
  await rename(join(parent, 'recover'), join(parent, 'retained-original'));
  await mkdir(join(parent, 'recover'));
  await writeFile(join(parent, 'recover', 'mine.txt'), 'keep');
  expect((await post(`${url}/recovery-review`, {})).json().recovery.revision).toBeNull();
  expect((await post(`${url}/recover`, confirmation)).statusCode).toBe(409);
  expect(await readFile(join(parent, 'recover', 'mine.txt'), 'utf8')).toBe('keep');
  await rm(join(parent, 'recover'), { recursive: true });
  await rename(join(parent, 'retained-original'), join(parent, 'recover'));
  const configPath = join(parent, 'recover', '.git', 'config');
  const originalConfig = await readFile(configPath, 'utf8');
  await writeFile(configPath, originalConfig + '\n# changed repository configuration\n');
  expect((await post(`${url}/recovery-review`, {})).json().recovery.revision).toBeNull();
  expect((await post(`${url}/recover`, confirmation)).statusCode).toBe(409);
  await writeFile(configPath, originalConfig);
  // Native binding retains edits made by the user after the download; it does not re-import files.
  await writeFile(join(parent, 'recover', 'hello.txt'), 'my local changes\n');
  const transaction = db.transaction.bind(db);
  const lostResponse = vi.spyOn(db, 'transaction').mockImplementation(async (statements) => {
    const result = await transaction(statements);
    if (
      statements.some((statement) =>
        statement.sql.startsWith('UPDATE repository_clones SET record=')
      )
    )
      throw new Error('isolated post-commit response loss');
    return result;
  });
  let recovered: RepositoryCloneView;
  try {
    const [result, repeated] = await Promise.all([
      post(`${url}/recover`, confirmation),
      post(`${url}/recover`, confirmation)
    ]);
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json().projectReady).toBe(true);
    recovered = result.json().clone;
    expect(recovered!.status).toBe('completed');
    expect(repeated.statusCode, repeated.body).toBe(200);
    expect(repeated.json().clone.projectId).toBe(recovered!.projectId);
    expect((await post(`${url}/recover`, confirmation)).json().clone.projectId).toBe(
      recovered!.projectId
    );
  } finally {
    lostResponse.mockRestore();
  }
  expect((await get('/api/v1/projects')).json().projects).toHaveLength(priorProjects + 1);
  const project = (await get(`/api/v1/projects/${recovered!.projectId}`)).json().project;
  expect(project.localFolder.path).toBe(join(parent, 'recover'));
  expect(project.repository).toMatchObject({ connectionId, owner: 'fixture', repo: 'source' });
  expect(await readFile(join(parent, 'recover', 'hello.txt'), 'utf8')).toBe('my local changes\n');
  expect(starts).toBe(count + 1);
  const incomplete = (await get('/api/v1/repository-clones'))
    .json()
    .clones.find((job: RepositoryCloneView) => job.status === 'canceled');
  expect(
    (await post(`/api/v1/repository-clones/${incomplete.id}/recovery-review`, {})).json().recovery
  ).toMatchObject({ revision: null, unavailableReason: expect.stringContaining('未记录完整下载') });
  mode = 'wait';
});
it('stops an in-flight clone when its connection is revoked, keeping the incomplete directory', async () => {
  const id = await startWaitingClone('revoked');
  await post(`/api/v1/connections/${connectionId}/disconnect`, {});
  const job = await terminal(id);
  expect(job.status).toBe('failed');
  expect(job.error).toContain('授权');
  expect(stopped).toBe(true);
  expect(job.projectId).toBeNull();
});
it('marks unresolved durable jobs interrupted on startup without replaying Git', async () => {
  const db = host.runtime.context.sqliteDatabase;
  const row = (
    await db.query(
      "SELECT id,record FROM repository_clones WHERE json_extract(record,'$.status')='canceled' LIMIT 1"
    )
  ).rows[0]!;
  const record = { ...JSON.parse(String(row.record)), status: 'running' };
  await db.query('UPDATE repository_clones SET record=? WHERE id=?', [
    JSON.stringify(record),
    row.id!
  ]);
  const count = starts;
  await (host.runtime.context.localRepositoryClones as LocalRepositoryClones).initialize();
  const job = await terminal(String(row.id));
  expect(job.status).toBe('interrupted');
  expect(job.error).toContain('不会自动重复克隆');
  expect(starts).toBe(count);
});
it('runs actual Git through the IPC worker and stops a worker whose host disconnects', async () => {
  const workerPath = resolve(
    'packages/plugins/dist/libraries/repository/repository-clone-process.js'
  );
  const worker = fork(workerPath, ['--keeco-git-worker'], {
    env: { PATH: process.env.PATH },
    execArgv: [],
    stdio: ['ignore', 'ignore', 'ignore', 'ipc']
  });
  const messages: unknown[] = [];
  worker.on('message', (message) => messages.push(message));
  const exit = new Promise<number | null>((done) => worker.once('exit', done));
  worker.send({
    argv: ['clone', '--', source, join(parent, 'worker')],
    cwd: parent,
    env: { PATH: process.env.PATH }
  });
  expect(await exit).toBe(0);
  expect(await readFile(join(parent, 'worker', 'hello.txt'), 'utf8')).toBe('repository content\n');
  expect(messages).toContainEqual(expect.objectContaining({ type: 'result', code: 0 }));
  if (process.platform === 'win32') return; // POSIX process-group fixture; Windows installation is a separate acceptance target.
  const shim = join(root, 'bin');
  await mkdir(shim);
  await writeFile(join(shim, 'git'), '#!/bin/sh\nexec /bin/sleep 30\n', { mode: 0o700 });
  const running = fork(workerPath, ['--keeco-git-worker'], {
    env: { PATH: shim },
    execArgv: [],
    stdio: ['ignore', 'ignore', 'ignore', 'ipc']
  });
  const runningExit = new Promise<number | null>((done) => running.once('exit', done));
  const spawned = new Promise<number>((done) =>
    running.on('message', (message: unknown) => {
      const event = message as { type: string; pid: number };
      if (event.type === 'started') done(event.pid);
    })
  );
  running.send({ argv: ['clone'], cwd: parent, env: { PATH: shim } });
  const pid = await spawned;
  expect(() => process.kill(pid, 0)).not.toThrow();
  running.disconnect();
  await runningExit;
  expect(() => process.kill(pid, 0)).toThrow();
  const idle = fork(workerPath, ['--keeco-git-worker'], {
    env: { PATH: process.env.PATH },
    execArgv: [],
    stdio: ['ignore', 'ignore', 'ignore', 'ipc']
  });
  const idleExit = new Promise<number | null>((done) => idle.once('exit', done));
  idle.disconnect();
  expect(await idleExit).toBe(1);
});
