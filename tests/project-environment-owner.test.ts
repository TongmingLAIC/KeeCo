import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import {
  LocalCodeExecution,
  LocalProjectEnvironments,
  type ProjectDependencyRuntimePort
} from '@keeco/plugins/project-files';
import {
  createLocalCodeSandbox,
  createNativeCodeSandbox,
  createNpmDependencyRuntime
} from '@keeco/execution-plane';
import type { PersonalLocalRuntime } from '../apps/api/src/local-entry.js';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

const exec = promisify(execFile);
let host: PersonalLocalRuntime,
  root: string,
  selection: string | null = null;
let headers: Record<string, string>, actor: { tenantId: string; userId: string };
let owner: LocalProjectEnvironments | undefined;
let archive: Buffer, integrity: string;
const post = (url: string, payload: object) =>
  host.app.inject({ method: 'POST', url, headers, payload });
beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-environment-owner-')));
  const pack = join(root, 'archive/package');
  await mkdir(pack, { recursive: true });
  await writeFile(
    join(pack, 'package.json'),
    JSON.stringify({ name: 'keeco-env-fixture', version: '1.0.0', main: 'index.js' })
  );
  await writeFile(join(pack, 'index.js'), 'module.exports = { answer: 42 };');
  await exec('tar', ['-czf', join(root, 'package.tgz'), '-C', join(root, 'archive'), 'package']);
  archive = await readFile(join(root, 'package.tgz'));
  integrity = `sha512-${createHash('sha512').update(archive).digest('base64')}`;
  const key = randomBytes(32);
  host = await startPersonalLocal(
    configSchema.parse({
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1',
        cookieName: 'isolated_env_owner'
      },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'silent' }
    }),
    {
      admissionRuns: true,
      projectDependencies: () => ({
        ...createNpmDependencyRuntime(),
        download: async ({ signal }) =>
          new Promise((_resolve, reject) => {
            const stop = () => reject(signal.reason);
            signal.addEventListener('abort', stop, { once: true });
            if (signal.aborted) stop();
          })
      }),
      userTerminalHome: join(root, 'home'),
      hostKey: {
        id: 'isolated-env-key',
        state: async () => 'available',
        current: async () => ({ keyId: 'isolated-env-key', key }),
        historical: async () => null,
        close: async () => {},
        chooseProjectDirectory: async () => selection
      }
    }
  );
  const bootstrap = await host.owners.bootstrap({
    ip: '127.0.0.1',
    userAgent: 'isolated-env-owner'
  });
  headers = {
    host: '127.0.0.1',
    origin: 'http://127.0.0.1',
    cookie: `isolated_env_owner=${bootstrap.token}`
  };
  const localOwner = (await host.owners.current())!;
  actor = { tenantId: localOwner.tenantId, userId: localOwner.userId };
});
afterEach(async () => {
  await owner?.dispose();
  owner = undefined;
});
afterAll(async () => {
  await host?.close();
  if (root) await rm(root, { recursive: true, force: true });
});

async function fixture(download?: ProjectDependencyRuntimePort['download']) {
  const directory = join(root, newEntityId());
  await mkdir(directory);
  await writeFile(
    join(directory, 'package.json'),
    JSON.stringify({ name: 'environment-test', dependencies: { 'keeco-env-fixture': '1.0.0' } })
  );
  const lock = JSON.stringify({
    lockfileVersion: 3,
    packages: {
      '': { dependencies: { 'keeco-env-fixture': '1.0.0' } },
      'node_modules/keeco-env-fixture': {
        version: '1.0.0',
        resolved: 'https://registry.npmjs.org/keeco-env-fixture/-/keeco-env-fixture-1.0.0.tgz',
        integrity
      }
    }
  });
  await writeFile(join(directory, 'package-lock.json'), lock);
  selection = directory;
  const chosen = (await post('/api/v1/projects/local-folder/choose', {})).json();
  const response = await post('/api/v1/projects/local-folder/create', {
    name: '依赖验收',
    commandKey: newEntityId(),
    selectionToken: chosen.selection.token
  });
  expect(response.statusCode, response.body).toBe(200);
  const projectId = response.json().project.id as string;
  const files = host.runtime.context.workspaceFiles;
  const requests = vi.fn(async () => [{ bytes: archive, integrity }]);
  const base = createNpmDependencyRuntime();
  const runtime: ProjectDependencyRuntimePort = { ...base, download: download ?? requests };
  const cache = join(root, `cache-${projectId}`);
  owner = new LocalProjectEnvironments(files.db, files, cache, runtime);
  await owner.initialize();
  const review = await owner.review(actor, projectId);
  const input = {
    actor,
    projectId,
    expectedDigest: review.digest,
    runId: newEntityId(),
    callId: 'prepare',
    validate: async () => {}
  };
  return { directory, projectId, files, cache, runtime, requests, input, lock };
}

describe('durable project dependency owner', () => {
  it('clears shared archive references without deleting sources or execution evidence and requires explicit preparation again', async () => {
    const f = await fixture();
    const first = await owner!.prepare(f.input);
    await owner!.prepare({ ...f.input, callId: 'reuse' });
    expect(await owner!.cache(actor, f.projectId)).toMatchObject({
      bytes: archive.length,
      archives: 1,
      preparing: []
    });
    await expect(owner!.clear({ ...actor, userId: newEntityId() }, f.projectId)).rejects.toThrow();
    expect((await owner!.clear(actor, f.projectId)).bytes).toBe(0);
    expect(await readdir(f.cache)).toEqual([]);
    expect((await owner!.review(actor, f.projectId)).record?.status).toBe('cleared');
    await expect(
      owner!.forCommand(actor, f.projectId, '', await f.files.snapshot(actor, f.projectId))
    ).rejects.toThrow('尚未准备');
    expect((await owner!.prepare(f.input)).id).toBe(first.id);
    expect((await owner!.prepare({ ...f.input, callId: 'after-clear' })).status).toBe('prepared');
    expect(f.requests).toHaveBeenCalledTimes(2);
    expect(await readFile(join(f.directory, 'package-lock.json'), 'utf8')).toBe(f.lock);
  });

  it('refuses allocations above the host budget without writing an archive', async () => {
    const f = await fixture();
    await owner!.dispose();
    owner = new LocalProjectEnvironments(f.files.db, f.files, f.cache, f.runtime, 1);
    await owner.initialize();
    const result = await owner.prepare(f.input);
    expect(result.status).toBe('failed');
    expect(result.error).toContain('空间不足');
    expect(await readdir(f.cache)).toEqual([]);
  });

  it('finishes interrupted cache cleanup on restart and invalidates every shared reference', async () => {
    const f = await fixture();
    const first = await owner!.prepare(f.input);
    await owner!.prepare({ ...f.input, callId: 'shared' });
    await f.files.db.query(
      "UPDATE local_project_environments SET record=json_set(record,'$.status','cleared') WHERE project_id=?",
      [f.projectId]
    );
    await owner!.dispose();
    owner = new LocalProjectEnvironments(f.files.db, f.files, f.cache, f.runtime);
    await owner.initialize();
    expect(await readdir(f.cache)).toEqual([]);
    expect((await owner.cache(actor, f.projectId)).bytes).toBe(0);
    expect((await owner.prepare(f.input)).id).toBe(first.id);
    await expect(
      owner.forCommand(actor, f.projectId, '', await f.files.snapshot(actor, f.projectId))
    ).rejects.toThrow('尚未准备');
  });

  it('starts, polls and cancels manual preparation over the authenticated API without inventing agent runs', async () => {
    const f = await fixture();
    const url = `/api/v1/projects/${f.projectId}/workspace/environment`;
    const denied = await host.app.inject({
      method: 'POST',
      url: `${url}/prepare`,
      payload: { expectedDigest: f.input.expectedDigest, commandKey: 'manual' }
    });
    expect(denied.statusCode).toBeGreaterThanOrEqual(400);
    expect(
      (
        await post(`${url}/prepare`, {
          expectedDigest: f.input.expectedDigest,
          commandKey: 'manual',
          runId: newEntityId()
        })
      ).statusCode
    ).toBe(400);
    const reviewed = await host.app.inject({ url, headers });
    expect(reviewed.statusCode).toBe(200);
    expect(reviewed.json().root).toBe('');
    const started = await post(`${url}/prepare`, {
      root: reviewed.json().root,
      expectedDigest: reviewed.json().digest,
      commandKey: 'manual'
    });
    expect(started.statusCode, started.body).toBe(202);
    const id = started.json().id as string;
    const row = (
      await f.files.db.query(
        'SELECT run_id,call_id,command_key FROM local_project_environments WHERE id=?',
        [id]
      )
    ).rows[0];
    expect(row).toMatchObject({ run_id: null, call_id: null, command_key: 'manual' });
    expect((await host.app.inject({ url: `${url}/cache`, headers })).json().preparing[0].id).toBe(
      id
    );
    expect((await post(`${url}/clear`, {})).statusCode).toBe(503);
    expect((await post(`${url}/cancel`, { id })).json().requested).toBe(true);
    await vi.waitFor(async () =>
      expect(
        (await host.runtime.context.workspaceEnvironments.review(actor, f.projectId)).record?.status
      ).toBe('interrupted')
    );
    const replay = await post(`${url}/prepare`, {
      expectedDigest: f.input.expectedDigest,
      commandKey: 'manual'
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toMatchObject({ id, status: 'interrupted' });
    expect((await post(`${url}/clear`, {})).json().bytes).toBe(0);
    await writeFile(join(f.directory, 'package-lock.json'), '{invalid');
    const invalid = await host.app.inject({ url, headers });
    expect(invalid.statusCode).toBe(422);
    expect(invalid.json().error.code).toBe('project_environment_invalid');
  });

  it('binds the authoritative local owner, replays a preparation once, and reuses verified cache across new calls', async () => {
    const f = await fixture();
    const first = await owner!.prepare(f.input);
    expect(first.status, first.error ?? '').toBe('prepared');
    expect((await owner!.prepare(f.input)).id).toBe(first.id);
    expect(f.requests).toHaveBeenCalledTimes(1);
    const next = await owner!.prepare({ ...f.input, callId: 'prepare-again' });
    expect(next.status).toBe('prepared');
    expect(f.requests).toHaveBeenCalledTimes(1);
    expect(await readdir(f.cache)).toEqual([first.id]);
    const stored = (
      await f.files.db.query('SELECT owner_id FROM local_project_environments WHERE id=?', [
        first.id
      ])
    ).rows[0]!;
    const project = (
      await f.files.db.query('SELECT owner_id FROM projects WHERE id=?', [f.projectId])
    ).rows[0]!;
    expect(stored.owner_id).toBe(project.owner_id);
    expect(stored.owner_id).toBe((await host.owners.current())!.ownerId);
    const bound = await owner!.forCommand(
      actor,
      f.projectId,
      '',
      await f.files.snapshot(actor, f.projectId)
    );
    expect(bound?.archives[0]?.bytes).toEqual(archive);
    await expect(owner!.review({ ...actor, userId: newEntityId() }, f.projectId)).rejects.toThrow();
    await expect(
      owner!.review({ ...actor, tenantId: newEntityId() }, f.projectId)
    ).rejects.toThrow();
  });

  it('marks changed manifests stale and repairs a damaged cache only on explicit preparation', async () => {
    const f = await fixture();
    const prepared = await owner!.prepare(f.input);
    await writeFile(join(f.directory, 'package-lock.json'), `${f.lock}\n`);
    expect((await owner!.review(actor, f.projectId)).current).toBe(false);
    await expect(
      owner!.forCommand(actor, f.projectId, '', await f.files.snapshot(actor, f.projectId))
    ).rejects.toThrow('已变化');
    await expect(owner!.prepare(f.input)).rejects.toThrow('已变化');
    expect(f.requests).toHaveBeenCalledTimes(1);
    await writeFile(join(f.directory, 'package-lock.json'), f.lock);
    await writeFile(join(f.cache, prepared.id, '0.tgz'), 'corrupt');
    await expect(
      owner!.forCommand(actor, f.projectId, '', await f.files.snapshot(actor, f.projectId))
    ).rejects.toThrow('已损坏');
    expect((await owner!.review(actor, f.projectId)).record?.status).toBe('failed');
    expect(f.requests).toHaveBeenCalledTimes(1);
    expect((await owner!.prepare({ ...f.input, callId: 'repair' })).status).toBe('prepared');
    expect(f.requests).toHaveBeenCalledTimes(2);
  });

  it('aborts active work when authorization is revoked, records interruption and removes partial cache', async () => {
    let begin!: () => void;
    const began = new Promise<void>((resolve) => {
      begin = resolve;
    });
    const f = await fixture(async ({ signal }) => {
      begin();
      await new Promise<void>((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      );
      return [];
    });
    let revoked = false;
    const job = owner!.prepare({
      ...f.input,
      validate: async () => {
        if (revoked) throw Error('revoked');
      }
    });
    await began;
    revoked = true;
    expect((await job).status).toBe('interrupted');
    expect(await readdir(f.cache)).toEqual([]);
  });

  it('reopens prepared archives and marks crash leftovers interrupted without downloading again', async () => {
    const f = await fixture();
    const prepared = await owner!.prepare(f.input);
    await owner!.dispose();
    const crashId = newEntityId();
    const crash = {
      ...prepared,
      id: crashId,
      root: 'unfinished',
      status: 'preparing',
      completedAt: null
    };
    const ownerId = (
      await f.files.db.query('SELECT owner_id FROM projects WHERE id=?', [f.projectId])
    ).rows[0]!.owner_id!;
    await f.files.db.query(
      'INSERT INTO local_project_environments(id,project_id,tenant_id,owner_id,root,run_id,call_id,record,packages) VALUES(?,?,?,?,?,?,?,?,?)',
      [
        crashId,
        f.projectId,
        actor.tenantId,
        ownerId,
        'unfinished',
        newEntityId(),
        'crash',
        JSON.stringify(crash),
        '[]'
      ]
    );
    await mkdir(join(f.cache, crashId));
    await writeFile(join(f.cache, crashId, '0.tgz'), 'partial');
    owner = new LocalProjectEnvironments(f.files.db, f.files, f.cache, f.runtime);
    await owner.initialize();
    const row = (
      await f.files.db.query('SELECT record FROM local_project_environments WHERE id=?', [crashId])
    ).rows[0]!;
    expect(JSON.parse(String(row.record)).status).toBe('interrupted');
    expect(await readdir(f.cache)).toEqual([prepared.id]);
    expect(
      (await owner.forCommand(actor, f.projectId, '', await f.files.snapshot(actor, f.projectId)))
        ?.digest
    ).toBe(prepared.digest);
    expect(f.requests).toHaveBeenCalledTimes(1);
  });

  for (const [name, available, provider] of [
    ['Docker', process.env.KEECO_TEST_PROJECT_RUNTIME === '1', createLocalCodeSandbox],
    [
      'native',
      process.platform === 'darwin' ||
        (process.platform === 'linux' && existsSync('/usr/bin/bwrap')),
      createNativeCodeSandbox
    ]
  ] as const)
    it.runIf(available)(
      'runs the normal durable execution service using prepared dependencies offline on ' + name,
      async () => {
        const f = await fixture();
        const prepared = await owner!.prepare(f.input);
        const service = new LocalCodeExecution(
          f.files.db,
          f.files,
          join(root, 'executions'),
          provider(),
          owner
        );
        await service.initialize();
        try {
          const result = await service.run({
            actor,
            projectId: f.projectId,
            sessionId: newEntityId(),
            runId: newEntityId(),
            callId: 'execute',
            command: ['node', '-e', 'console.log(require("keeco-env-fixture").answer)'],
            validate: async () => {}
          });
          expect(result, result.error ?? result.result?.stderr.text).toMatchObject({
            status: 'completed',
            sourceCurrent: true,
            result: { exitCode: 0, dependencySnapshot: { digest: prepared.digest } }
          });
          expect(result.result?.stdout.text).toContain('42');
          expect(f.requests).toHaveBeenCalledTimes(1);
        } finally {
          await service.dispose();
        }
      }
    );
});
