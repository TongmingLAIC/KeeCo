import { LocalProjectEnvironments } from '../packages/plugins/dist/modules/project-files/local-environments.js';
import { createNpmDependencyRuntime } from '@keeco/execution-plane';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import Fastify from 'fastify';
import {
  LocalCodeExecution,
  isTestCommand
} from '../packages/plugins/dist/modules/project-files/local-execution.js';
import { LocalProjectGit } from '../packages/plugins/dist/modules/project-files/local-git.js';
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
import { SqliteProjects, SqliteSessionStore } from '@keeco/plugins/sessions';
import { unavailableSessionRunPorts } from '@keeco/plugins/composition';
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
    const sessions = new SqliteSessionStore(db, unavailableSessionRunPorts().binding);
    await sessions.initialize();
    const projects = await SqliteProjects.open(db);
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
  const git = new LocalProjectGit(w.folders, w.files);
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
    await writeFile(
      join(w.repository, 'package.json'),
      JSON.stringify({ name: 'isolated-empty-package', version: '1.0.0', dependencies: {} })
    );
    await writeFile(
      join(w.repository, 'package-lock.json'),
      JSON.stringify({
        lockfileVersion: 3,
        packages: { '': { name: 'isolated-empty-package', version: '1.0.0', dependencies: {} } }
      })
    );
    await dependencies.initialize();
    const review = await dependencies.review(w.actor, w.project.id);
    const input = {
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
  } finally {
    await dependencies.dispose();
    await w.close();
  }
});
