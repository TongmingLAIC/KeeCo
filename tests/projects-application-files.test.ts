import type {} from '@keeco/plugins/git/local';
import { LocalProjectEnvironments } from '../packages/plugins/dist/modules/project-files/local-environments.js';
import { createNativeCodeSandbox, createNpmDependencyRuntime } from '@keeco/execution-plane';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import Fastify from 'fastify';
import {
  LocalCodeExecution,
  isTestCommand
} from '../packages/plugins/dist/modules/project-files/local-execution.js';
import { LocalWorkspaceGit } from '../packages/plugins/dist/modules/git/local-git.js';
import { link, mkdtemp, mkdir, realpath, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import { configSchema } from '@keeco/config';
import { openComposition } from '@keeco/plugins/composition';
import { personalWorkspaceRegistrations } from '../apps/api/src/local-workspace-profile.js';
import { newEntityId } from '@keeco/ids';
import { projectSourceLimits } from '@keeco/contracts';
import { SqliteDatabase } from '@keeco/storage';
import { openSqliteProjects, openSqliteSessionStore } from '@keeco/plugins/sessions';
import { LocalProjectFolders } from '@keeco/plugins/projects';
import { LocalCodeFiles } from '../packages/plugins/dist/modules/project-files/local-files.js';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { registerProjectRoutes } from '../apps/api/src/projects.js';

async function world(submodule = false) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-project-files-policy-')));
  const data = join(root, 'data');
  const repository = submodule ? join(root, 'superproject', 'child') : join(root, 'repository');
  await mkdir(data);
  await mkdir(repository, { recursive: true });
  await writeFile(join(repository, 'private.txt'), 'private source');
  const db = await SqliteDatabase.open(join(data, 'test.db'));
  try {
    const owner = await ensureTestLocalOwner(db);
    const actor = { tenantId: owner.tenantId, userId: owner.userId };
    await openSqliteSessionStore(db);
    const projects = await openSqliteProjects(db);
    const folders = new LocalProjectFolders(projects, data, async () => repository);
    const selected = await folders.choose(actor);
    const project = await folders.create(
      actor,
      { commandKey: newEntityId(), name: 'Repository', description: '' },
      selected!.token
    );
    const files = new LocalCodeFiles(db, folders);
    await files.initialize();
    const denied = new Set<string>();
    folders.attachApplicationGuard({
      async withPermissions<T>(
        _actor: typeof actor,
        permissions: readonly string[],
        task: () => Promise<T>
      ): Promise<T> {
        if (permissions.some((permission) => denied.has(permission)))
          throw Object.assign(new Error('project application denied'), {
            applicationPublicMessage: '项目权限已拒绝'
          });
        return task();
      }
    });
    return {
      ownerId: owner.ownerId,
      db,
      actor,
      folders,
      project,
      projects,
      files,
      denied,
      repository,
      close: async () => {
        files.dispose();
        folders.dispose();
        await db.close();
        await rm(root, { recursive: true, force: true });
      }
    };
  } catch (error) {
    await db.close();
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

it('browses all pages of a wide local directory without opening its children', async () => {
  const w = await world();
  const app = Fastify();
  try {
    app.decorateRequest('localActor', null);
    app.addHook('preHandler', async (request) => {
      request.localActor = { ...w.actor, ownerId: w.ownerId };
    });
    registerProjectRoutes(app, { projects: w.projects, files: w.files });
    const directory = join(w.repository, 'large');
    await mkdir(directory);
    await mkdir(join(directory, 'nested'));
    await writeFile(join(directory, 'nested', 'not-a-sibling.txt'), 'nested file');
    await symlink(join(w.repository, 'private.txt'), join(directory, 'symlink.txt'));
    await link(join(w.repository, 'private.txt'), join(directory, 'hardlink.txt'));
    const files = Array.from(
      { length: 2300 },
      (_, index) => `file-${String(index).padStart(5, '0')}.txt`
    );
    for (let index = 0; index < files.length; index += 64)
      await Promise.all(
        files.slice(index, index + 64).map((name) => writeFile(join(directory, name), name))
      );

    const path = `/api/v1/projects/${w.project.id}/files`;
    const list = async (cursor?: string) => {
      const query = new URLSearchParams({ prefix: 'large', page: '1' });
      if (cursor) query.set('cursor', cursor);
      const response = await app.inject(`${path}?${query}`);
      expect(response.statusCode, response.body).toBe(200);
      return response.json<import('@keeco/contracts').ProjectFileDirectory>();
    };
    let page = await list();
    const cursorFile = files[254]!;
    expect(page.entries).toHaveLength(256);
    expect(page.entries[0]).toMatchObject({ name: 'nested', kind: 'directory' });
    expect(page.nextCursor).toBe(`f:${cursorFile}`);
    const listed = page.entries.map((entry) => entry.name);
    await rm(join(directory, cursorFile));
    for (let index = 0; page.nextCursor && index < 9; index++) {
      page = await list(page.nextCursor);
      listed.push(...page.entries.map((entry) => entry.name));
    }
    expect(page.nextCursor).toBeUndefined();
    expect(listed).toEqual(['nested', ...files]);
    const indexResponse = await app.inject(`${path}/paths`);
    expect(indexResponse.statusCode, indexResponse.body).toBe(200);
    const index = indexResponse.json<import('@keeco/contracts').ProjectFilePathIndex>();
    expect(index.truncated).toBe(false);
    expect(index.paths).toContain(`large/${files.at(-1)}`);
    expect(index.paths).toContain('large/nested/not-a-sibling.txt');
  } finally {
    await app.close();
    await w.close();
  }
});

it('mounts file and Git providers without a process runner and withdraws Git independently', async () => {
  const w = await world();
  const ctx = new Context();
  const registrations = personalWorkspaceRegistrations(configSchema.parse({}), w.repository).filter(
    ({ id }) => ['local-workspace-files', 'local-workspace-git'].includes(id)
  );
  const profile = openComposition(
    ctx,
    registrations.map(({ id, name }) => ({ id, name }))
  );
  try {
    await ctx.plugin({
      provide: ['sqliteDatabase', 'localProjectFolders'],
      apply(host) {
        host.provide('sqliteDatabase', w.db);
        host.provide('localProjectFolders', w.folders);
      }
    });
    await profile.mountAll(registrations);
    expect(ctx.get('workspaceExecution')).toBeUndefined();
    expect(ctx.get('codingSandbox')).toBeUndefined();
    expect(ctx.get('workspaceEnvironments')).toBeUndefined();
    await promisify(execFile)('git', ['init', '-q'], { cwd: w.repository });
    const git = ctx.workspaceGit;
    expect((await git.diff(w.actor, w.project.id, 'private.txt')).patch).toContain(
      '+private source'
    );
    await profile.setEnabled('local-workspace-git', false);
    expect(ctx.get('workspaceGit')).toBeUndefined();
    await expect(git.diff(w.actor, w.project.id, 'private.txt')).rejects.toThrow('已停用');
    expect(await ctx.workspaceFiles.read(w.actor, w.project.id, 'private.txt')).toMatchObject({
      text: 'private source'
    });
    await profile.setEnabled('local-workspace-git', true);
    expect((await ctx.workspaceGit.diff(w.actor, w.project.id, 'private.txt')).patch).toContain(
      '+private source'
    );
  } finally {
    await profile.dispose();
    await ctx.fiber.dispose();
    await w.close();
  }
});

it('searches the authorized subtree without snapshotting unrelated files', async () => {
  const w = await world();
  try {
    await mkdir(join(w.repository, 'src'));
    await writeFile(join(w.repository, 'src', 'entry.ts'), 'first\r\nexport const match = 1;\r\n');
    await writeFile(join(w.repository, 'huge.txt'), Buffer.alloc(1_048_577));
    const search = (prefix?: string) =>
      w.files.search(w.actor, w.project.id, { query: 'match', ...(prefix ? { prefix } : {}) });
    expect(await search('src/')).toMatchObject({
      hits: [{ path: 'src/entry.ts', line: 2, column: 14 }],
      scannedFiles: 1,
      truncated: false
    });
    expect(await search('missing')).toEqual({ hits: [], scannedFiles: 0, truncated: false });
    expect(await search()).toMatchObject({ hits: [{ path: 'src/entry.ts' }], truncated: true });
    w.denied.add('projects.files.read');
    await expect(search('src')).rejects.toThrow('project application denied');
  } finally {
    await w.close();
  }
});

it('revalidates project file read permission on an already acquired folder handle', async () => {
  const w = await world();
  try {
    const access = await w.folders.access(w.actor, w.project.id);
    w.denied.add('projects.files.read');
    await expect(access.validate()).rejects.toThrow('project application denied');
    await expect(w.files.read(w.actor, w.project.id, 'private.txt')).rejects.toThrow(
      'project application denied'
    );
    w.denied.clear();
    expect(await w.files.read(w.actor, w.project.id, 'private.txt')).toMatchObject({
      text: 'private source'
    });
  } finally {
    await w.close();
  }
});

it('refuses text and tree mutations while preserving the original file', async () => {
  const w = await world();
  try {
    const read = await w.files.read(w.actor, w.project.id, 'private.txt');
    const node = await w.files.observeNode(w.actor, w.project.id, 'private.txt');
    w.denied.add('projects.files.write');
    await expect(
      w.files.write(w.actor, w.project.id, {
        path: 'private.txt',
        content: 'changed',
        expectedVersion: read.file.version
      })
    ).rejects.toThrow('project application denied');
    await expect(
      w.files.move(w.actor, w.project.id, {
        path: 'private.txt',
        destination: 'moved.txt',
        expectedRevision: node.revision
      })
    ).rejects.toThrow('project application denied');
    expect(await readFile(join(w.repository, 'private.txt'), 'utf8')).toBe('private source');
    w.denied.clear();
    await w.files.write(w.actor, w.project.id, {
      path: 'private.txt',
      content: 'restored',
      expectedVersion: read.file.version
    });
    expect(await readFile(join(w.repository, 'private.txt'), 'utf8')).toBe('restored');
  } finally {
    await w.close();
  }
});

it('refuses Git index changes without the Git application permission', async () => {
  const w = await world();
  const git = new LocalWorkspaceGit(w.folders, w.files);
  try {
    await promisify(execFile)('git', ['init', '-q'], { cwd: w.repository });
    const review = await git.indexReview(w.actor, w.project.id);
    w.denied.add('projects.git');
    await expect(
      git.updateIndex(w.actor, w.project.id, {
        action: 'stage',
        paths: ['private.txt'],
        expectedRevision: review.revision
      })
    ).rejects.toThrow('project application denied');
    const staged = await promisify(execFile)('git', ['diff', '--cached', '--name-only'], {
      cwd: w.repository
    });
    expect(staged.stdout).toBe('');
  } finally {
    git.dispose();
    await w.close();
  }
});

it('denies new command dispatch before allocating an execution when execute is revoked', async () => {
  const w = await world();
  const execution = new LocalCodeExecution(
    w.db,
    w.files,
    join(w.repository, 'execution-snapshots'),
    {
      recover: async () => {},
      run: async () => {
        throw new Error('sandbox must never be reached');
      }
    }
  );
  try {
    await execution.initialize();
    w.denied.add('projects.execute');
    await expect(
      execution.run({
        actor: w.actor,
        projectId: w.project.id,
        sessionId: newEntityId(),
        runId: newEntityId(),
        callId: newEntityId(),
        command: ['node', '--version'],
        validate: async () => {}
      })
    ).rejects.toThrow('project application denied');
    expect((await w.db.query('SELECT id FROM local_code_executions')).rows).toHaveLength(0);
  } finally {
    await execution.dispose();
    await w.close();
  }
});

it.runIf(
  process.platform === 'darwin' || (process.platform === 'linux' && existsSync('/usr/bin/bwrap'))
)(
  'uses a native test failure to edit the reported source line and rerun the same scoped command',
  async () => {
    const w = await world();
    const sandbox = createNativeCodeSandbox();
    const execution = new LocalCodeExecution(
      w.db,
      w.files,
      join(dirname(w.repository), 'staging'),
      sandbox
    );
    try {
      await execution.initialize();
      await mkdir(join(w.repository, 'client'));
      await mkdir(join(w.repository, 'lib'));
      await writeFile(
        join(w.repository, 'lib/format.cjs'),
        "exports.label = value => {\n  return Math.rond(value / 1000) + 'K';\n};\n"
      );
      await writeFile(
        join(w.repository, 'client/label.test.cjs'),
        `const { label } = require('../lib/format.cjs');
const assert = require('node:assert/strict');
require('node:test')('label', () => {
  assert.equal(require('node:fs').existsSync('../private.txt'), false);
  assert.equal(label(131072), '131K');
});\n`
      );
      const input = {
        actor: w.actor,
        projectId: w.project.id,
        sessionId: newEntityId(),
        runId: newEntityId(),
        cwd: 'client',
        sourcePaths: ['client', 'lib/format.cjs'],
        command: ['node', '--test', 'label.test.cjs'],
        validate: async () => {}
      };
      const failed = await execution.run({ ...input, callId: 'first' });
      expect(failed.result?.exitCode, failed.error).toBe(1);
      const repeated = await execution.run({
        ...input,
        callId: 'repeat',
        sourcePaths: ['lib/format.cjs', 'client', 'client/label.test.cjs']
      });
      expect(repeated.retry).toEqual({
        previousExecutionId: failed.id,
        inputsChanged: false,
        outcome: 'same-failure'
      });
      const location = failed.diagnostics?.locations.find(({ path }) => path === 'lib/format.cjs');
      if (!location) throw Error(failed.result?.stdout.text);
      expect(location).toMatchObject({ line: 2, version: 1 });
      const line = await w.files.read(w.actor, w.project.id, location.path, 0, location.version, {
        start: location.line,
        count: 1
      });
      if (line.formatClass !== 'text') throw Error('expected a readable source line');
      await w.files.edit(w.actor, w.project.id, {
        path: location.path,
        expectedVersion: line.file.version,
        oldString: line.text,
        newString: line.text.replace('Math.rond', 'Math.round'),
        replaceAll: false
      });
      const fixed = await execution.run({ ...input, callId: 'retry' });
      expect(fixed.sourceDigest).not.toBe(failed.sourceDigest);
      expect(fixed, fixed.error ?? fixed.result?.stdout.text).toMatchObject({
        status: 'completed',
        sourceCurrent: true,
        retry: { previousExecutionId: repeated.id, inputsChanged: true, outcome: 'passed' },
        result: { exitCode: 0, verifiedSourceDigest: fixed.sourceDigest }
      });
    } finally {
      await execution.dispose();
      sandbox.readiness.close();
      await w.close();
    }
  }
);

it('records a check rejected before sandbox startup and keeps edited work unverified', async () => {
  const w = await world();
  const execution = new LocalCodeExecution(w.db, w.files, join(w.repository, 'staging'), {
    recover: async () => {},
    run: async () => {
      throw Error('unexpected sandbox startup');
    }
  });
  try {
    await execution.initialize();
    const sessionId = newEntityId(),
      runId = newEntityId();
    const verify = (required = false) =>
      execution.verifyTestedSource(w.actor, w.project.id, sessionId, runId, required);
    expect(await verify()).toBe(true);
    expect(await verify(true)).toBe(false);
    await writeFile(
      join(w.repository, 'large.bin'),
      Buffer.alloc(projectSourceLimits.fileBytes + 1)
    );
    const input = {
      actor: w.actor,
      projectId: w.project.id,
      sessionId,
      runId,
      callId: 'check',
      command: ['npm', 'run', 'check'],
      validate: async () => {}
    };
    const record = await execution.run(input);
    expect(record.status).toBe('failed');
    expect(record.error).toContain('"large.bin"');
    expect(record.error).not.toContain(w.repository);
    expect(record.result).toBeNull();
    expect(
      (await execution.review(w.actor, w.project.id, { executionId: record.id })).executions
    ).toMatchObject([{ id: record.id, status: 'failed', sourceCurrent: null }]);
    expect(await verify()).toBe(false);
    expect((await execution.run(input)).id).toBe(record.id);
  } finally {
    await execution.dispose();
    await w.close();
  }
});

it('checks the original input scope on replay and review without scanning unrelated archives', async () => {
  const w = await world();
  let calls = 0;
  const execution = new LocalCodeExecution(w.db, w.files, join(dirname(w.repository), 'staging'), {
    recover: async () => {},
    run: async ({ expectedSourceDigest }) => {
      calls++;
      return {
        exitCode: 0,
        timedOut: false,
        canceled: false,
        signal: null,
        durationMs: 1,
        image: 'test',
        ...(expectedSourceDigest ? { verifiedSourceDigest: expectedSourceDigest } : {}),
        stdout: { text: '', totalBytes: 0, truncated: false },
        stderr: { text: '', totalBytes: 0, truncated: false }
      };
    }
  });
  try {
    await execution.initialize();
    await mkdir(join(w.repository, 'pkg'));
    await writeFile(join(w.repository, 'pkg/test.cjs'), 'test');
    await writeFile(
      join(w.repository, 'large.bin'),
      Buffer.alloc(projectSourceLimits.fileBytes + 1)
    );
    const input = {
      actor: w.actor,
      projectId: w.project.id,
      sessionId: newEntityId(),
      runId: newEntityId(),
      callId: 'scoped',
      command: ['node', '--test'],
      cwd: 'pkg',
      sourcePaths: ['pkg/test.cjs', 'pkg', 'pkg'],
      validate: async () => {}
    };
    const verify = (required: boolean) =>
      execution.verifyTestedSource(w.actor, w.project.id, input.sessionId, input.runId, required);
    const missing = await execution.run({
      ...input,
      callId: 'bad-input',
      sourcePaths: ['missing']
    });
    expect(missing).toMatchObject({ status: 'failed', failureStage: 'snapshot', result: null });
    const checks = (required = false) =>
      execution.reviewTestedSource(w.actor, w.project.id, input.sessionId, input.runId, required);
    expect((await checks()).issues).toEqual([{ reason: 'inputs', executionId: missing.id }]);
    const first = await execution.run(input);
    expect(first).toMatchObject({ sourceCurrent: true, sourcePaths: ['pkg'] });
    expect(await verify(false)).toBe(true);
    expect(await checks(true)).toEqual({
      ok: false,
      issues: [{ reason: 'missing-full' }],
      verifiedExecutionIds: []
    });
    await expect(execution.run({ ...input, sourcePaths: ['pkg/test.cjs'] })).rejects.toThrow(
      'invocation_conflict'
    );
    await writeFile(join(w.repository, 'private.txt'), 'unrelated change');
    expect((await execution.run(input)).sourceCurrent).toBe(true);
    expect(calls).toBe(1);
    const shared = await execution.run({
      ...input,
      callId: 'shared',
      sourcePaths: ['pkg', 'private.txt']
    });
    await writeFile(join(w.repository, 'private.txt'), 'changed dependency');
    expect((await checks()).issues).toEqual([{ reason: 'stale', executionId: shared.id }]);
    const review = await execution.review(w.actor, w.project.id);
    expect(review.executions.find(({ id }) => id === first.id)?.sourceCurrent).toBe(true);
    expect(review.executions.find(({ id }) => id === shared.id)?.sourceCurrent).toBe(false);
    await writeFile(join(w.repository, 'pkg/new.cjs'), 'additional input');
    expect((await execution.run(input)).sourceCurrent).toBe(false);
    await rm(join(w.repository, 'pkg'), { recursive: true });
    expect(
      (await execution.review(w.actor, w.project.id, { executionId: first.id })).executions[0]
        ?.sourceCurrent
    ).toBe(false);
    expect(calls).toBe(2);
  } finally {
    await execution.dispose();
    await w.close();
  }
});

it('tracks each distinct suite across file changes and accepts only current full verification IDs', async () => {
  const w = await world();
  let exitCode = 0;
  let canceled = false;
  const execution = new LocalCodeExecution(w.db, w.files, join(dirname(w.repository), 'staging'), {
    recover: async () => {},
    run: async ({ expectedSourceDigest }) => ({
      exitCode,
      signal: null,
      timedOut: false,
      canceled,
      durationMs: 1,
      image: 'test',
      ...(expectedSourceDigest ? { verifiedSourceDigest: expectedSourceDigest } : {}),
      stdout: { text: '', totalBytes: 0, truncated: false },
      stderr: { text: '', totalBytes: 0, truncated: false }
    })
  });
  try {
    await execution.initialize();
    await mkdir(join(w.repository, 'client'));
    await mkdir(join(w.repository, 'server'));
    const sessionId = newEntityId(),
      runId = newEntityId();
    const verify = () =>
      execution.verifyTestedSource(w.actor, w.project.id, sessionId, runId, true);
    const checks = () =>
      execution.reviewTestedSource(w.actor, w.project.id, sessionId, runId, true);
    const probe = {
      actor: w.actor,
      projectId: w.project.id,
      sessionId,
      runId,
      callId: newEntityId(),
      command: ['node', 'client/check.js'],
      verifyBehavior: 'Check client entry point',
      validate: async () => {}
    };
    const verified = await execution.run(probe);
    expect(await checks()).toMatchObject({
      issues: [{ reason: 'missing-full' }],
      verifiedExecutionIds: []
    });
    await expect(
      execution.run({ ...probe, verifyBehavior: 'Changed expectation' })
    ).rejects.toThrow('execution_invocation_conflict');
    const run = async (cwd: string, file: string, code = 0, sourcePaths?: string[]) => {
      exitCode = code;
      const record = await execution.run({
        actor: w.actor,
        projectId: w.project.id,
        sessionId,
        runId,
        callId: newEntityId(),
        command: ['node', '--test', file],
        ...(sourcePaths ? { sourcePaths } : {}),
        cwd,
        validate: async () => {}
      });
      expect(record.result?.exitCode).toBe(code);
      return record.id;
    };
    const failed = await run('client', 'a.js', 1);
    const earlierPass = await run('client', 'b.js');
    expect((await checks()).issues).toEqual([{ reason: 'failed', executionId: failed }]);
    expect(await verify()).toBe(false);
    await run('server', 'a.js');
    expect(await verify()).toBe(false);
    await run('client', 'a.js');
    expect(await verify()).toBe(true);

    await writeFile(join(w.repository, 'client', 'index.js'), 'export default 1');
    await run('server', 'a.js', 1);
    const server = await run('server', 'a.js');
    expect(await verify()).toBe(false);
    const client = await run('client', 'a.js');
    const pending = await checks();
    expect(pending.ok).toBe(false);
    expect(pending.issues).toEqual([
      { reason: 'stale', executionId: verified.id },
      { reason: 'stale', executionId: earlierPass }
    ]);
    expect(pending.verifiedExecutionIds.sort()).toEqual([client, server].sort());
    await execution.run({ ...probe, callId: newEntityId() });
    await run('client', 'b.js');
    expect(await verify()).toBe(true);
    await run('client', 'a.js', 1);
    expect(await verify()).toBe(false);
    await run('client', 'a.js', 0, ['client']);
    expect(await verify()).toBe(false);
    await run('client', 'a.js');
    await run('client', 'a.js', 1, ['client', 'server']);
    await run('client', 'a.js', 0, ['client']);
    expect(await verify()).toBe(false);
    await run('client', 'a.js', 0, ['server', 'client']);
    expect(await verify()).toBe(true);
    canceled = true;
    const stopped = await run('client', 'a.js');
    expect((await checks()).issues).toEqual([{ reason: 'unknown', executionId: stopped }]);
    canceled = false;
    await run('client', 'a.js');
    await w.db.query(
      "UPDATE local_code_executions SET record=json_remove(record, '$.folderRevision') WHERE id=?",
      [server]
    );
    expect(await verify()).toBe(true);
    const selected = await w.folders.choose(w.actor);
    await w.folders.update(w.actor, w.project.id, w.project.revision, selected!.token);
    expect((await checks()).verifiedExecutionIds).toEqual([]);
    expect(await verify()).toBe(false);
  } finally {
    await execution.dispose();
    await w.close();
  }
});

it.each([
  [true, ['python', '-m', 'unittest', 'discover']],
  [true, ['python3', '-m', 'pytest']],
  [true, ['npm', '-w', '@keeco/client', 'test']],
  [true, ['sh', '-c', 'npm --workspace=@keeco/client run test:unit']],
  [false, ['npm', 'exec', 'test']],
  [false, ['python', '-c', 'unittest']],
  [false, ['sh', '-c', 'npm test || true']]
] as const)('classifies a suite invocation (%s, %j)', (expected, command) => {
  expect(isTestCommand([...command])).toBe(expected);
});

it('searches and snapshots a selected Git submodule using its own index and ignore rules', async () => {
  const w = await world(true);
  try {
    const git = (cwd: string, ...args: string[]) => promisify(execFile)('git', args, { cwd });
    const parent = dirname(w.repository);
    await git(parent, 'init', '-q');
    await git(w.repository, 'init', '-q');
    await git(w.repository, 'add', 'private.txt');
    await git(
      w.repository,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      'init'
    );
    await git(parent, 'submodule', 'add', './child', 'child');
    await git(parent, 'submodule', 'absorbgitdirs', 'child');
    await writeFile(join(w.repository, '.gitignore'), '*.txt\n');
    await writeFile(join(w.repository, 'ignored.txt'), 'private output');
    const snapshot = await w.files.snapshot(w.actor, w.project.id);
    expect(snapshot.files.map((file) => file.path)).toContain('private.txt');
    expect(snapshot.files.map((file) => file.path)).not.toContain('ignored.txt');
    const search = await w.files.search(w.actor, w.project.id, { query: 'private' });
    expect(search.hits.map((hit) => hit.path)).toContain('private.txt');
    expect(search.hits.map((hit) => hit.path)).not.toContain('ignored.txt');
    await expect(
      w.folders.withGit(w.actor, w.project.id, (port) => port.run(['status']))
    ).rejects.toThrow();
    await git(parent, '--git-dir=.git/modules/child', 'config', 'core.worktree', '../other');
    await expect(w.files.snapshot(w.actor, w.project.id)).rejects.toThrow();
  } finally {
    await w.close();
  }
});

it('includes large tracked files and untracked source while omitting Git-ignored build outputs', async () => {
  const w = await world();
  try {
    const git = (...args: string[]) => promisify(execFile)('git', args, { cwd: w.repository });
    await git('init', '-q');
    await writeFile(join(w.repository, 'asset.bin'), Buffer.alloc(2 ** 20 + 1));
    await git('add', 'asset.bin');
    await writeFile(join(w.repository, '.gitignore'), '*.bin\nbuild/\n');
    await mkdir(join(w.repository, 'build'));
    await writeFile(join(w.repository, 'build', 'generated.js'), 'ignored');
    const snapshot = await w.files.snapshot(w.actor, w.project.id);
    expect(snapshot.files.map((f) => f.path)).toEqual(
      expect.arrayContaining(['asset.bin', 'private.txt'])
    );
    expect(snapshot.files.some((f) => f.path.includes('generated.js'))).toBe(false);
    expect(
      await w.files.search(w.actor, w.project.id, { query: 'ignored', prefix: 'build/' })
    ).toMatchObject({ hits: [], scannedFiles: 0 });
  } finally {
    await w.close();
  }
});

it('does not disclose cached file bytes after revocation during the final metadata lookup', async () => {
  const w = await world();
  const query = w.db.query.bind(w.db);
  try {
    w.db.query = async (...args: Parameters<SqliteDatabase['query']>) => {
      const result = await query(...args);
      if (args[0] === 'SELECT id FROM local_code_files WHERE project_id=? AND path=?')
        w.denied.add('projects.files.read');
      return result;
    };
    await expect(w.files.readBytes(w.actor, w.project.id, 'private.txt')).rejects.toThrow(
      'project application denied'
    );
  } finally {
    w.db.query = query;
    await w.close();
  }
});

it.each(['create', 'bind'] as const)(
  'rechecks project creation on a delayed clone %s capability',
  async (operation) => {
    const w = await world();
    try {
      const token = await w.folders.choose(w.actor);
      const prepared = await w.folders.prepareChild(w.actor, token!.token, 'child-repository');
      if (operation === 'create') {
        w.denied.add('projects.create');
        await expect(prepared.create()).rejects.toThrow('project application denied');
      } else {
        const child = await prepared.create();
        w.denied.add('projects.create');
        await expect(
          child.bind({ commandKey: newEntityId(), name: 'Unauthorized child', description: '' })
        ).rejects.toThrow('project application denied');
      }
      expect((await w.db.query('SELECT id FROM projects')).rows).toHaveLength(1);
    } finally {
      await w.close();
    }
  }
);

it('keeps resource ownership checks available to cancel dependency work after read revocation', async () => {
  const w = await world();
  try {
    w.denied.add('projects.files.read');
    expect(await w.files.ownerId(w.actor, w.project.id)).toBe(w.ownerId);
    await expect(w.files.read(w.actor, w.project.id, 'private.txt')).rejects.toThrow(
      'project application denied'
    );
  } finally {
    await w.close();
  }
});

it('checks execute permission for dependency preparation and restores the original request', async () => {
  const w = await world();
  const dependencies = new LocalProjectEnvironments(
    w.db,
    w.files,
    join(w.repository, '..', 'dependency-cache'),
    createNpmDependencyRuntime()
  );
  try {
    await mkdir(join(w.repository, 'client'));
    await writeFile(
      join(w.repository, 'unrelated.bin'),
      Buffer.alloc(projectSourceLimits.fileBytes + 1)
    );
    await writeFile(
      join(w.repository, 'client', 'package.json'),
      JSON.stringify({ name: 'isolated-empty-package', version: '1.0.0', dependencies: {} })
    );
    await writeFile(
      join(w.repository, 'client', 'package-lock.json'),
      JSON.stringify({
        lockfileVersion: 3,
        packages: { '': { name: 'isolated-empty-package', version: '1.0.0', dependencies: {} } }
      })
    );
    await dependencies.initialize();
    const root = 'client';
    const review = await dependencies.review(w.actor, w.project.id, { root });
    const input = {
      root,
      actor: w.actor,
      projectId: w.project.id,
      expectedDigest: review.digest,
      runId: newEntityId(),
      callId: newEntityId(),
      validate: async () => {}
    };
    w.denied.add('projects.execute');
    await expect(dependencies.prepare(input)).rejects.toThrow('project application denied');
    expect((await w.db.query('SELECT id FROM local_project_environments')).rows).toHaveLength(0);
    w.denied.clear();
    expect((await dependencies.prepare(input)).status).toBe('prepared');
    await writeFile(join(w.repository, root, 'npm-shrinkwrap.json'), '{}');
    await expect(dependencies.review(w.actor, w.project.id, { root })).rejects.toThrow(
      'npm-shrinkwrap'
    );
    await expect(w.files.snapshot(w.actor, w.project.id)).rejects.toMatchObject({
      code: 'project_file_too_large'
    });
  } finally {
    await dependencies.dispose();
    await w.close();
  }
});
