import {
  hostPluginBinding,
  setHostPluginEnabled,
  stopHostPluginDuring
} from './helpers/host-plugin.js';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  mkdtemp,
  mkdir,
  realpath,
  rename,
  rm,
  writeFile,
  readFile,
  access,
  symlink,
  link,
  readdir
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { configSchema } from '@keeco/config';
import { LocalCodeExecution, type CodeSandboxPort } from '@keeco/plugins/project-files';
import { newEntityId } from '@keeco/ids';
import { createLocalCodeSandbox, createProjectFileToolsAccess } from '@keeco/execution-plane';
import { sqliteProjectFiles, sqliteProjects } from '@keeco/plugins/sessions';
import { ExternalProjectGrants } from '@keeco/plugins/external-agents';
import type { PersonalLocalRuntime } from '../apps/api/src/local-entry.js';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

const execute = promisify(execFile);
let runtime: PersonalLocalRuntime;
let root: string, directory: string, nextPath: string | null;
let headers: Record<string, string>;
let projectId: string;
let localOwner: { ownerId: string; tenantId: string; userId: string };
let chooserFailure: Error | null = null;
let chooserResponse: Promise<string | null> | undefined;
let chooserOpened: (() => void) | undefined;
let chooserCalls = 0;
const key = randomBytes(32);
const get = (url: string) => runtime.app.inject({ url, headers });
const post = (url: string, payload: object, customHeaders = headers) =>
  runtime.app.inject({ method: 'POST', url, payload, headers: customHeaders });
const git = (...args: string[]) => execute('git', args, { cwd: directory });
async function boot() {
  runtime = await startPersonalLocal(
    configSchema.parse({
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1',
        cookieName: 'isolated_folder_projects'
      },
      personal: { dataRoot: join(root, 'data'), workspaceRoot: join(root, 'workspaces') },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'silent' }
    }),
    {
      localPathSearchHome: root,
      admissionRuns: true,
      hostKey: {
        id: 'isolated-folder-key',
        state: async () => 'available',
        current: async () => ({ keyId: 'isolated-folder-key', key }),
        historical: async () => null,
        close: async () => {},
        chooseProjectDirectory: async () => {
          chooserCalls++;
          if (chooserFailure) throw chooserFailure;
          chooserOpened?.();
          return chooserResponse ?? nextPath;
        }
      }
    }
  );
  const bootstrap = await runtime.owners.bootstrap({
    ip: '127.0.0.1',
    userAgent: 'isolated-folder-projects'
  });
  localOwner = (await runtime.owners.current())!;
  headers = {
    host: '127.0.0.1',
    origin: 'http://127.0.0.1',
    cookie: `isolated_folder_projects=${bootstrap.token}`
  };
  await vi.waitFor(async () => {
    expect(!!(await hostPluginBinding(runtime, 'projects'))).toBe(true);
  });
}
beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-folder-projects-')));
  directory = join(root, 'repository');
  await mkdir(directory);
  await git('init', '-b', 'main');
  await writeFile(join(directory, 'hello.txt'), 'before\n');
  await git('add', 'hello.txt');
  await git(
    '-c',
    'user.name=Isolated Test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '-m',
    'initial'
  );
  await writeFile(join(directory, 'hello.txt'), 'after\n');
  nextPath = directory;
  await boot();
});
afterAll(async () => {
  await runtime?.close();
  if (root) await rm(root, { recursive: true, force: true });
});

it('locates names in an ungrouped local owner session without authorizing file contents', async () => {
  const { sessionId } = (
    await post('/api/v1/sessions', { title: 'Locate', commandKey: newEntityId() })
  ).json();
  const folders = runtime.runtime.context.localProjectFolders;
  const target = join(directory, 'Company');
  await mkdir(target);
  await writeFile(join(directory, 'company.txt'), 'not model-visible');
  await mkdir(join(root, '.private', 'company'), { recursive: true });
  await mkdir(join(root, 'data', 'company'), { recursive: true });
  await symlink(join(root, 'data'), join(root, 'company-link'), 'dir');
  try {
    const result = await folders.searchPaths(localOwner, sessionId, {
      name: 'company',
      kind: 'directory'
    });
    expect(result.matches).toEqual([{ path: target, kind: 'directory' }]);
    const files = await folders.searchPaths(localOwner, sessionId, {
      name: 'company.txt',
      kind: 'file'
    });
    expect(files.matches).toEqual([{ path: join(directory, 'company.txt'), kind: 'file' }]);
    expect((await get('/api/v1/sessions/' + sessionId + '/coding-folder')).json()).toEqual({
      folder: null
    });
    await expect(
      folders.searchPaths(localOwner, sessionId, { name: '../company' })
    ).rejects.toThrow();
    await expect(
      folders.searchPaths({ ...localOwner, userId: newEntityId() }, sessionId, { name: 'company' })
    ).rejects.toThrow();
    nextPath = directory;
    const token = (await post('/api/v1/session-folders/choose', {})).json().selection.token;
    expect(
      (await post('/api/v1/sessions/' + sessionId + '/coding-folder', { selectionToken: token }))
        .statusCode
    ).toBe(200);
    await expect(folders.searchPaths(localOwner, sessionId, { name: 'company' })).rejects.toThrow();
  } finally {
    for (const path of [
      target,
      join(directory, 'company.txt'),
      join(root, '.private'),
      join(root, 'data', 'company'),
      join(root, 'company-link')
    ])
      await rm(path, { recursive: true, force: true });
  }
});

it('offers folder creation only through authenticated, same-origin host selection', async () => {
  expect((await get('/api/v1/projects')).json().localFoldersAvailable).toBe(true);
  expect(
    (
      await post(
        '/api/v1/projects/local-folder/choose',
        {},
        { ...headers, origin: 'http://other.invalid' }
      )
    ).statusCode
  ).toBe(403);
  expect((await post('/api/v1/projects/local-folder/choose', { path: directory })).statusCode).toBe(
    400
  );
  nextPath = null;
  expect((await post('/api/v1/projects/local-folder/choose', {})).json()).toEqual({
    selection: null
  });
  expect((await get('/api/v1/projects')).json().projects).toHaveLength(0);
  nextPath = join(root, 'data');
  expect((await post('/api/v1/projects/local-folder/choose', {})).statusCode).toBe(403);
  nextPath = directory;
});

it('binds ordinary sessions to a shared directory without creating a project or accepting a raw path', async () => {
  const pick = async () =>
    (await post('/api/v1/session-folders/choose', {})).json().selection.token;
  const session = async () =>
    (await post('/api/v1/sessions', { title: 'Coding', commandKey: newEntityId() })).json()
      .sessionId;
  const first = '/api/v1/sessions/' + (await session()) + '/coding-folder';
  const other = '/api/v1/sessions/' + (await session()) + '/coding-folder';
  expect((await get(first)).json()).toEqual({ folder: null });
  expect((await post(first, { path: directory })).statusCode).toBe(400);
  expect(
    (
      await post(
        '/api/v1/session-folders/choose',
        {},
        { ...headers, origin: 'http://other.invalid' }
      )
    ).statusCode
  ).toBe(403);
  const selectionToken = await pick();
  const result = await post(first, { selectionToken });
  expect(result.statusCode).toBe(200);
  const { folder } = result.json();
  expect(folder.path).toBe(directory);
  const files = runtime.runtime.context.workspaceFiles;
  const tools = createProjectFileToolsAccess({
    files,
    target: async () => ({ projectId: folder.id, lifecycle: 'active' })
  });
  const args = { actor: localOwner, sessionId: first.split('/')[4]!, path: 'precondition.mjs' };
  const added = await tools.write({ ...args, content: 'const a = 1;\n', expectedVersion: 0 });
  await expect(
    tools.edit({
      ...args,
      replaceAll: false,
      oldString: 'not present',
      newString: 'updated',
      expectedVersion: added.file.version
    })
  ).rejects.toMatchObject({ code: 'DISPATCH_REFUSED' });
  await expect(
    tools.edit({
      ...args,
      replaceAll: false,
      oldString: '1',
      newString: '2',
      expectedVersion: added.file.version + 1
    })
  ).rejects.toMatchObject({ code: 'DISPATCH_REFUSED' });
  expect(await readFile(join(directory, args.path), 'utf8')).toBe('const a = 1;\n');
  await rm(join(directory, args.path));

  expect((await post(first, { selectionToken })).json().folder).toEqual(folder);
  expect((await get(other)).json()).toEqual({ folder: null });
  expect((await post(other, { selectionToken: await pick() })).json().folder).toEqual(folder);
  expect((await get('/api/v1/projects')).json().projects).toEqual([]);
  expect(
    (
      await post('/api/v1/projects/local-folder/create', {
        name: 'wrong scope',
        commandKey: newEntityId(),
        selectionToken: await pick()
      })
    ).statusCode
  ).toBe(403);
  expect(
    (
      await post('/api/v1/sessions/' + newEntityId() + '/coding-folder', {
        selectionToken: await pick()
      })
    ).statusCode
  ).toBe(409);
});

it('can read a session-selected workspace while the Projects application is disabled', async () => {
  const { sessionId } = (
    await post('/api/v1/sessions', { title: 'Folder', commandKey: newEntityId() })
  ).json();
  const projects = await hostPluginBinding(runtime, 'projects');
  try {
    await setHostPluginEnabled(runtime, projects.installationId, false);
    nextPath = directory;
    const selected = await post('/api/v1/session-folders/choose', {});
    expect(selected.statusCode, selected.body).toBe(200);
    const bound = await post('/api/v1/sessions/' + sessionId + '/coding-folder', {
      selectionToken: selected.json().selection.token
    });
    expect(bound.statusCode, bound.body).toBe(200);
    const folder = bound.json().folder;
    const workspace = runtime.runtime.context.workspaceFiles;
    expect(await workspace.read(localOwner, folder.id, 'hello.txt')).toMatchObject({
      text: 'after\n'
    });
    expect((await post('/api/v1/projects/local-folder/choose', {})).statusCode).toBe(409);
  } finally {
    await setHostPluginEnabled(runtime, projects.installationId, true);
  }
});

it('reports a recoverable chooser timeout without allocating a project and permits retry', async () => {
  chooserFailure = Object.assign(new Error('host control timeout'), {
    code: 'host_control_timeout'
  });
  try {
    const failed = await post('/api/v1/projects/local-folder/choose', {});
    expect(failed.statusCode).toBe(503);
    expect(failed.json().error.code).toBe('project_unavailable');
    expect((await get('/api/v1/projects')).json().projects).toHaveLength(0);
  } finally {
    chooserFailure = null;
  }
  expect((await post('/api/v1/projects/local-folder/choose', {})).json().selection.path).toBe(
    directory
  );
});

it('applies the real application policy to direct selection and revocation while the chooser waits', async () => {
  const folders = runtime.runtime.context.localProjectFolders;
  const actor = { tenantId: localOwner.tenantId, userId: localOwner.userId };
  const admitted = await hostPluginBinding(runtime, 'projects');
  const mode = (value: 'allow' | 'deny') =>
    setHostPluginEnabled(runtime, admitted.installationId, value === 'allow');
  let release: ((path: string | null) => void) | undefined;
  let result: Promise<unknown> | undefined;
  try {
    await mode('deny');
    const before = chooserCalls;
    await expect(folders.choose(actor)).rejects.toMatchObject({
      statusCode: 409
    });
    expect(chooserCalls).toBe(before);
    await mode('allow');
    const entered = new Promise<void>((resolve) => {
      chooserOpened = resolve;
    });
    chooserResponse = new Promise((resolve) => {
      release = resolve;
    });
    result = folders.choose(actor).then(
      () => null,
      (error: unknown) => error
    );
    await entered;
    await stopHostPluginDuring(runtime, admitted.installationId, () => release!(directory));
    expect(await result).toMatchObject({ statusCode: 409 });
    chooserResponse = undefined;
    chooserOpened = undefined;
    await mode('allow');
    expect(await folders.choose(actor)).toMatchObject({ path: directory });
    expect((await get('/api/v1/projects')).json().projects).toHaveLength(0);
  } finally {
    release?.(null);
    await result;
    chooserResponse = undefined;
    chooserOpened = undefined;
    await mode('allow');
  }
});

it('creates an authoritative project atomically, retries safely and deduplicates folders', async () => {
  const chosen = await post('/api/v1/projects/local-folder/choose', {});
  expect(chosen.statusCode, chosen.body).toBe(200);
  const selection = chosen.json().selection;
  expect(selection.path).toBe(directory);
  const body = { name: '本地代码', commandKey: 'create-folder', selectionToken: selection.token };
  const responses = await Promise.all([
    post('/api/v1/projects/local-folder/create', body),
    post('/api/v1/projects/local-folder/create', body)
  ]);
  expect(responses.map((r) => r.statusCode)).toEqual([200, 200]);
  projectId = responses[0]!.json().project.id;
  expect(projectId).toMatch(/^[0-9a-f-]{14}7[0-9a-f-]{21}$/);
  expect(responses[1]!.json().project.id).toBe(projectId);
  expect(
    (
      await post('/api/v1/projects/local-folder/create', { ...body, commandKey: 'another-command' })
    ).json().project.id
  ).toBe(projectId);
  expect(
    (
      await post('/api/v1/projects', {
        name: 'forged',
        commandKey: 'forged',
        localFolder: { path: directory }
      })
    ).statusCode
  ).toBe(400);
  expect(
    (
      await post('/api/v1/projects/local-folder/create', {
        ...body,
        selectionToken: 'x'.repeat(43)
      })
    ).statusCode
  ).toBe(403);
  expect((await get('/api/v1/projects')).json().projects).toHaveLength(1);
});

it('reads real Git status, diff and history and rejects foreign project identities', async () => {
  const status = await get(`/api/v1/projects/${projectId}/workspace`);
  expect(status.statusCode, status.body).toBe(200);
  expect(status.json().status).toMatchObject({
    branch: 'main',
    dirtyFiles: 1,
    localFolder: true,
    exitCode: 0
  });
  expect((await get(`/api/v1/projects/${projectId}/workspace/diff`)).json().patch).toContain(
    '+after'
  );
  expect((await get(`/api/v1/projects/${projectId}/workspace/log`)).json().entries[0]).toContain(
    'initial'
  );
  expect((await get(`/api/v1/projects/${newEntityId()}/workspace`)).statusCode).toBe(403);
  expect(
    (await get(`/api/v1/projects/${projectId}/workspace/diff?path=../secret`)).statusCode
  ).toBe(400);
  await expect(
    runtime.runtime.context.localProjectFolders.status(
      { tenantId: localOwner.tenantId, userId: newEntityId() },
      projectId
    )
  ).rejects.toThrow();
  expect(
    (
      await post(`/api/v1/projects/${projectId}/workspace/commit`, {
        message: 'must not commit',
        paths: ['hello.txt']
      })
    ).statusCode
  ).toBe(503);
  expect((await get(`/api/v1/projects/${projectId}/files`)).statusCode).toBe(200);
  expect(
    (
      await post(`/api/v1/projects/${projectId}/files/write`, {
        path: 'hello.txt',
        content: 'wrong-store',
        expectedVersion: 0
      })
    ).statusCode
  ).toBe(409);
});

it('returns structured literal paths and versioned untracked diffs through the real API', async () => {
  const original = 'old -> 名字.txt',
    renamed = 'new -> 名字.txt',
    untracked = 'new file[1].txt';
  await writeFile(join(directory, original), 'rename source\n');
  await writeFile(join(directory, 'literal[1].txt'), 'before\n');
  await writeFile(join(directory, 'literal1.txt'), 'before\n');
  await git('add', '--', original, 'literal[1].txt', 'literal1.txt');
  await git(
    '-c',
    'user.name=Isolated Test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '-m',
    'rename baseline'
  );
  await git('mv', '--', original, renamed);
  await writeFile(join(directory, untracked), 'untracked line\n');
  try {
    const status = (await get(`/api/v1/projects/${projectId}/workspace`)).json().status;
    expect(status.changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: renamed, originalPath: original, staged: true }),
        expect.objectContaining({ path: untracked, untracked: true })
      ])
    );
    const fresh = await get(
      `/api/v1/projects/${projectId}/workspace/diff?path=${encodeURIComponent(untracked)}`
    );
    expect(fresh.statusCode, fresh.body).toBe(200);
    expect(fresh.json()).toMatchObject({
      exitCode: 0,
      truncated: false,
      source: { path: untracked, version: 1 }
    });
    expect(fresh.json().patch).toContain('+untracked line');
    // A literal bracket pattern must not select another tracked file.
    await writeFile(join(directory, 'literal[1].txt'), 'selected change\n');
    await writeFile(join(directory, 'literal1.txt'), 'must not be included\n');
    const literal = (
      await get(`/api/v1/projects/${projectId}/workspace/diff?path=literal%5B1%5D.txt`)
    ).json().patch;
    expect(literal).toContain('+selected change');
    expect(literal).not.toContain('must not be included');
  } finally {
    await git('reset', '--', original, renamed);
    await rm(join(directory, renamed), { force: true });
    await git('checkout', '--', original, 'literal[1].txt', 'literal1.txt');
    await rm(join(directory, untracked), { force: true });
  }
});

it('returns a versioned patch beyond the first 500 status entries', async () => {
  const folder = join(directory, 'overflow');
  await mkdir(folder);
  try {
    for (let i = 0; i < 500; i++) await writeFile(join(folder, String(i)), '');
    const path = 'overflow/z[1].txt';
    await writeFile(join(directory, path), 'last entry\n');
    const url = `/api/v1/projects/${projectId}/workspace`;
    const status = (await get(url)).json().status;
    expect(status.entriesTruncated).toBe(true);
    expect(status.changes).not.toContainEqual(expect.objectContaining({ path }));
    const diff = url + '/diff?path=' + encodeURIComponent(path);
    expect((await get(diff)).json()).toMatchObject({
      patch: expect.stringContaining('+last entry'),
      source: { path, version: 1 },
      truncated: false
    });
    expect((await get(diff + '&staged=true')).json().patch).toBe('');
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

it('allows fixed Git reads with worktreeConfig only while the worktree config is absent', async () => {
  const config = join(directory, '.git', 'config.worktree');
  const url = `/api/v1/projects/${projectId}`;
  const folders = runtime.runtime.context.localProjectFolders;
  await writeFile(config, '');
  try {
    expect((await get(url + '/workspace')).json().status.exitCode).toBe(0);
    await git('config', 'extensions.worktreeConfig', 'true');
    expect((await get(url + '/files/search?query=after')).statusCode).toBe(503);
    await rm(config);
    await writeFile(join(directory, '.gitignore'), 'ignored.txt\n');
    await writeFile(join(directory, 'ignored.txt'), 'after\n');
    expect((await get(url + '/files/search?query=after')).json().hits).toMatchObject([
      { path: 'hello.txt' }
    ]);
    const snapshot = await runtime.runtime.context.workspaceFiles.snapshot(localOwner, projectId);
    const paths = snapshot.files.map((file) => file.path);
    expect(paths).toContain('hello.txt');
    expect(paths).not.toContain('ignored.txt');
    expect((await get(url + '/workspace')).json().status.exitCode).toBe(0);
    expect((await get(url + '/workspace/diff?path=hello.txt')).json().patch).toContain('+after');
    await expect(folders.withGit(localOwner, projectId, async () => true)).rejects.toMatchObject({
      code: 'project_unavailable'
    });
    await symlink(join(root, 'missing-config'), config);
    expect((await get(url + '/workspace')).statusCode).toBe(503);
  } finally {
    await rm(config, { force: true });
    await git('config', '--unset', 'extensions.worktreeConfig');
    await rm(join(directory, '.gitignore'), { force: true });
    await rm(join(directory, 'ignored.txt'), { force: true });
  }
});

it('does not invoke repository filters or follow included Git configuration', async () => {
  const marker = join(root, 'should-not-exist');
  await git('config', 'filter.unsafe.clean', `touch "${marker}"`);
  await writeFile(join(directory, '.gitattributes'), 'hello.txt filter=unsafe\n');
  const response = await get(`/api/v1/projects/${projectId}/workspace`);
  expect(response.statusCode, response.body).toBe(503);
  await expect(access(marker)).rejects.toThrow();
  await git('config', '--remove-section', 'filter.unsafe');
  await rm(join(directory, '.gitattributes'));
  await git('config', 'include.path', join(root, 'external-config'));
  expect((await get(`/api/v1/projects/${projectId}/workspace`)).statusCode).toBe(503);
  await git('config', '--remove-section', 'include');
});

it('reads a real linked worktree and rejects a forged metadata pointer', async () => {
  const worktree = join(root, 'linked-worktree');
  await git('worktree', 'add', '-b', 'isolated-worktree', worktree);
  const marker = join(worktree, '.git');
  const pointer = await readFile(marker, 'utf8');
  try {
    nextPath = worktree;
    const selection = (await post('/api/v1/projects/local-folder/choose', {})).json().selection;
    const created = await post('/api/v1/projects/local-folder/create', {
      name: '工作树',
      commandKey: 'linked-worktree',
      selectionToken: selection.token
    });
    expect(created.statusCode, created.body).toBe(200);
    const linkedId = created.json().project.id;
    await writeFile(join(worktree, 'hello.txt'), 'worktree change\n');
    const status = await get(`/api/v1/projects/${linkedId}/workspace`);
    expect(status.statusCode, status.body).toBe(200);
    expect(status.json().status).toMatchObject({ branch: 'isolated-worktree', dirtyFiles: 1 });
    expect((await get(`/api/v1/projects/${linkedId}/workspace/diff`)).json().patch).toContain(
      '+worktree change'
    );
    await writeFile(marker, `gitdir: ${join(directory, '.git')}\n`);
    expect((await get(`/api/v1/projects/${linkedId}/workspace`)).statusCode).toBe(503);
    await writeFile(marker, pointer);
    // A valid-looking worktree directory must still point back to this root.
    const metadataPath = pointer.trim().slice('gitdir: '.length);
    const backlink = await readFile(join(metadataPath, 'gitdir'), 'utf8');
    try {
      await writeFile(join(metadataPath, 'gitdir'), join(directory, '.git'));
      expect((await get(`/api/v1/projects/${linkedId}/workspace`)).statusCode).toBe(503);
    } finally {
      await writeFile(join(metadataPath, 'gitdir'), backlink);
    }
  } finally {
    nextPath = directory;
    await writeFile(marker, pointer);
    await git('worktree', 'remove', '--force', worktree);
  }
});

it('reads scoped instructions, edits original files and rejects stale writes', async () => {
  await writeFile(join(directory, 'AGENTS.md'), 'Use the native test runner.\n');
  await mkdir(join(directory, 'src'));
  await writeFile(join(directory, 'src', 'AGENTS.md'), 'Keep functions pure.\n');
  await writeFile(join(directory, 'src', 'sum.js'), 'export const sum = (a, b) => a - b;\n');
  const url = `/api/v1/projects/${projectId}/files`;
  const read = await get(`${url}/entry?path=src/sum.js`);
  expect(read.statusCode, read.body).toBe(200);
  const value = read.json();
  expect(value.instructions.map((item: { path: string }) => item.path)).toEqual([
    'AGENTS.md',
    'src/AGENTS.md'
  ]);
  const edited = await post(`${url}/edit`, {
    path: 'src/sum.js',
    oldString: 'a - b',
    newString: 'a + b',
    expectedVersion: value.file.version
  });
  expect(edited.statusCode, edited.body).toBe(200);
  expect(await readFile(join(directory, 'src', 'sum.js'), 'utf8')).toContain('a + b');
  expect(
    (
      await post(`${url}/write`, {
        path: 'src/sum.js',
        content: 'stale',
        expectedVersion: value.file.version
      })
    ).statusCode
  ).toBe(409);
  await writeFile(join(directory, 'src', 'sum.js'), 'external edit');
  expect(
    (
      await post(`${url}/write`, {
        path: 'src/sum.js',
        content: 'stale',
        expectedVersion: edited.json().file.version
      })
    ).statusCode
  ).toBe(409);
  const create = await post(`${url}/write`, {
    path: 'src/new.js',
    content: 'new code',
    expectedVersion: 0
  });
  expect(create.statusCode, create.body).toBe(200);
  const searches = await get(`${url}/search?query=new%20code`);
  expect(searches.statusCode, searches.body).toBe(200);
  expect(searches.json().hits[0].path).toBe('src/new.js');
  const names = await get(`${url}/paths`);
  expect(names.statusCode, names.body).toBe(200);
  expect(names.json().paths).toContain('src/new.js');
  expect(names.json().paths.some((path: string) => path.startsWith('.git/'))).toBe(false);
});

it('excludes secrets, metadata, links and traversal from native source access', async () => {
  await writeFile(join(directory, '.env'), 'SECRET=not-for-model');
  const outside = join(root, 'outside.txt');
  await writeFile(outside, 'outside');
  await symlink(outside, join(directory, 'linked.txt'));
  await link(outside, join(directory, 'hardlinked.txt'));
  for (const path of ['.env', '.git/config', 'linked.txt', 'hardlinked.txt', '../outside.txt']) {
    const response = await get(
      `/api/v1/projects/${projectId}/files/entry?path=${encodeURIComponent(path)}`
    );
    expect(response.statusCode, `${path}: ${response.body}`).toBe(400);
  }
  const entries = (await get(`/api/v1/projects/${projectId}/files`)).json().entries;
  expect(entries.map((entry: { name: string }) => entry.name)).not.toEqual(
    expect.arrayContaining(['.env', 'linked.txt'])
  );
  await rm(join(directory, 'hardlinked.txt'));
  await rm(join(directory, 'linked.txt'));
});

it('persists command receipts, rejects changed invocations and does not replay interrupted work', async () => {
  const files = runtime.runtime.context.workspaceFiles;
  let calls = 0;
  const sandbox: CodeSandboxPort = {
    recover: async () => {},
    run: async ({ expectedSourceDigest }) => {
      calls++;
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        canceled: false,
        durationMs: 1,
        image: 'isolated-test-image',
        ...(expectedSourceDigest ? { verifiedSourceDigest: expectedSourceDigest } : {}),
        stdout: { text: 'done', totalBytes: 4, truncated: false },
        stderr: { text: '', totalBytes: 0, truncated: false }
      };
    }
  };
  const service = new LocalCodeExecution(
    files.db,
    files,
    join(root, 'isolated-snapshots'),
    sandbox
  );
  await service.initialize();
  const input = {
    actor: { tenantId: localOwner.tenantId, userId: localOwner.userId },
    projectId,
    sessionId: newEntityId(),
    runId: newEntityId(),
    callId: 'isolated-call',
    command: ['node', '--test'],
    validate: async () => {}
  };
  const [first, second] = await Promise.all([service.run(input), service.run(input)]);
  expect(calls).toBe(1);
  expect(first.id).toBe(second.id);
  await expect(service.run({ ...input, command: ['node', '-e', 'different'] })).rejects.toThrow(
    'invocation_conflict'
  );
  expect(
    await service.verifyTestedSource(input.actor, projectId, input.sessionId, input.runId)
  ).toBe(true);
  await writeFile(join(directory, 'src', 'new.js'), 'changed after command');
  expect(
    await service.verifyTestedSource(input.actor, projectId, input.sessionId, input.runId)
  ).toBe(false);
  expect((await service.run(input)).sourceCurrent).toBe(false);
  expect((await service.review(input.actor, projectId)).executions[0]?.sourceCurrent).toBe(false);
  await files.db.query('UPDATE local_code_executions SET record=? WHERE id=?', [
    JSON.stringify({ ...first, status: 'running', completedAt: null, result: null }),
    first.id
  ]);
  await service.dispose();
  await expect(service.run({ ...input, callId: 'after-dispose' })).rejects.toThrow();
  const restarted = new LocalCodeExecution(
    files.db,
    files,
    join(root, 'isolated-snapshots'),
    sandbox
  );
  await restarted.initialize();
  const receipt = await restarted.run(input);
  expect(receipt.status).toBe('interrupted');
  expect(calls).toBe(1);
  await restarted.dispose();
});

const realSnapshotRuntime = process.env.KEECO_TEST_PROJECT_RUNTIME === '1';
it(`executes in empty directories and retains directory and legacy evidence (${realSnapshotRuntime ? 'Docker' : 'snapshot port'})`, async () => {
  const actor = { tenantId: localOwner.tenantId, userId: localOwner.userId };
  const files = runtime.runtime.context.workspaceFiles;
  await files.createDirectory(actor, projectId, { path: 'empty-build/cache/nested' });
  const snapshot = await files.snapshot(actor, projectId);
  expect(snapshot.directories).toEqual(
    expect.arrayContaining(['empty-build', 'empty-build/cache', 'empty-build/cache/nested'])
  );
  expect(snapshot.directories.some((path) => path === '.git' || path.startsWith('.git/'))).toBe(
    false
  );
  const sandbox: CodeSandboxPort = realSnapshotRuntime
    ? createLocalCodeSandbox()
    : {
        recover: async () => {},
        run: async (input) => {
          expect(await readdir(join(input.directory, input.cwd, 'nested'))).toEqual([]);
          await writeFile(join(input.directory, input.cwd, 'generated.txt'), 'sandbox only');
          return {
            exitCode: 0,
            signal: null,
            timedOut: false,
            canceled: false,
            durationMs: 1,
            image: 'snapshot-port-fixture',
            stdout: { text: `/workspace/${input.cwd}`, totalBytes: 28, truncated: false },
            stderr: { text: '', totalBytes: 0, truncated: false }
          };
        }
      };
  const stagingRoot = join(root, 'empty-snapshots');
  let calls = 0;
  let sandboxFailure: unknown;
  const service = new LocalCodeExecution(files.db, files, stagingRoot, {
    recover: sandbox.recover,
    run: async (input) => {
      calls++;
      try {
        return await sandbox.run(input);
      } catch (error) {
        sandboxFailure = error;
        throw error;
      }
    }
  });
  await service.initialize();
  const input = {
    actor,
    projectId,
    sessionId: newEntityId(),
    runId: newEntityId(),
    callId: 'empty-directory-command',
    cwd: 'empty-build/cache',
    command: [
      'node',
      '-e',
      "const fs = require('node:fs'); if(fs.readdirSync('nested').length) process.exit(2); fs.writeFileSync('generated.txt', 'sandbox only'); console.log(process.cwd());"
    ],
    validate: async () => {}
  };
  try {
    const record = await service.run(input);
    expect(sandboxFailure).toBeUndefined();
    expect(record, JSON.stringify(record)).toMatchObject({
      status: 'completed',
      sourceCurrent: true,
      sourceSnapshotVersion: 'code-tree-v2',
      result: { exitCode: 0, canceled: false, timedOut: false }
    });
    expect(record.result!.stdout.text).toContain('/workspace/empty-build/cache');
    await expect(access(join(directory, 'empty-build/cache/generated.txt'))).rejects.toThrow();
    expect((await service.run(input)).id).toBe(record.id);
    expect(calls).toBe(1);
    await files.createDirectory(actor, projectId, { path: 'empty-build/another-empty' });
    expect((await files.snapshot(actor, projectId)).digest).not.toBe(snapshot.digest);
    expect((await service.run(input)).sourceCurrent).toBe(false);
    expect(
      (await service.review(actor, projectId)).executions.find((entry) => entry.id === record.id)
        ?.sourceCurrent
    ).toBe(false);
    const changed = await files.observeNode(actor, projectId, 'empty-build/another-empty');
    await files.removeNode(actor, projectId, {
      path: changed.path,
      expectedRevision: changed.revision
    });
    expect((await files.snapshot(actor, projectId)).digest).toBe(snapshot.digest);
    const { sourceSnapshotVersion: _version, ...legacy } = record;
    await files.db.query('UPDATE local_code_executions SET record=? WHERE id=?', [
      JSON.stringify(legacy),
      record.id
    ]);
    const replay = await service.run(input);
    expect(replay.sourceCurrent).toBeNull();
    expect(
      (await service.review(actor, projectId)).executions.find((entry) => entry.id === record.id)
        ?.sourceCurrent
    ).toBeNull();
    expect(calls).toBe(1);
    expect(
      (await files.db.query('SELECT record FROM local_code_executions WHERE id=?', [record.id]))
        .rows[0]?.record
    ).toBe(JSON.stringify(legacy));
  } finally {
    await service.dispose();
    await rm(stagingRoot, { recursive: true, force: true });
  }
}, 60_000);

it('copies observed trees between local directories and database projects without overwriting either source', async () => {
  const sourcePath = 'transfer-source';
  await mkdir(join(directory, sourcePath, 'nested/empty'), { recursive: true });
  const binary = Buffer.from([0, 255, 42, 0]);
  await writeFile(join(directory, sourcePath, 'nested/data.bin'), binary);
  await writeFile(join(directory, sourcePath, 'readme.txt'), 'saved');
  const created = await post('/api/v1/projects', {
    name: '复制目标',
    commandKey: 'transfer-target'
  });
  expect(created.statusCode, created.body).toBe(200);
  const targetId = created.json().project.id;
  expect(created.json().project.workspaceSource).toBe('configured-root');
  const second = await sqliteProjects(runtime.runtime.context.sqliteDatabase).create(localOwner, {
    name: '复制目标二',
    description: '',
    commandKey: 'transfer-target-two'
  });
  expect(second.localFolder).toBeUndefined();
  const secondId = second.id;
  const observed = async (id: string, path: string) => {
    const response = await get(
      `/api/v1/projects/${id}/files/node?path=${encodeURIComponent(path)}`
    );
    expect(response.statusCode, response.body).toBe(200);
    return response.json().revision;
  };
  const copy = async (
    source: string,
    target: string,
    path: string,
    destination: string,
    expectedRevision: string
  ) =>
    post(`/api/v1/projects/${source}/files/copy-to-project`, {
      path,
      destination,
      targetProjectId: target,
      expectedRevision
    });
  try {
    const revision = await observed(projectId, sourcePath);
    const copied = await copy(projectId, targetId, sourcePath, 'saved-tree', revision);
    expect(copied.statusCode, copied.body).toBe(200);
    expect(
      (await get(`/api/v1/projects/${targetId}/files?prefix=saved-tree/nested/empty`)).json()
        .entries
    ).toEqual([]);
    expect((await copy(projectId, targetId, sourcePath, 'saved-tree', revision)).statusCode).toBe(
      409
    );
    await writeFile(join(directory, sourcePath, 'readme.txt'), 'changed after copying');
    expect((await copy(projectId, targetId, sourcePath, 'stale', revision)).statusCode).toBe(409);
    const toDatabase = await copy(
      targetId,
      secondId,
      'saved-tree',
      'second-tree',
      await observed(targetId, 'saved-tree')
    );
    expect(toDatabase.statusCode, toDatabase.body).toBe(200);
    const restored = await copy(
      secondId,
      projectId,
      'second-tree',
      'transfer-restored',
      await observed(secondId, 'second-tree')
    );
    expect(restored.statusCode, restored.body).toBe(200);
    expect(await readFile(join(directory, 'transfer-restored/nested/data.bin'))).toEqual(binary);
    expect(await readdir(join(directory, 'transfer-restored/nested/empty'))).toEqual([]);
    expect(await readFile(join(directory, 'transfer-restored/readme.txt'), 'utf8')).toBe('saved');
    expect(await readFile(join(directory, sourcePath, 'readme.txt'), 'utf8')).toBe(
      'changed after copying'
    );
    expect(
      (
        await copy(
          targetId,
          newEntityId(),
          'saved-tree',
          'denied',
          await observed(targetId, 'saved-tree')
        )
      ).statusCode
    ).toBe(403);
    const protectedWrite = await post(`/api/v1/projects/${secondId}/files/write`, {
      path: 'protected/.env',
      content: 'isolated test value',
      expectedVersion: 0
    });
    expect(protectedWrite.statusCode, protectedWrite.body).toBe(200);
    const protectedDefaultWrite = await post(`/api/v1/projects/${targetId}/files/write`, {
      path: 'protected/.env',
      content: 'isolated test value',
      expectedVersion: 0
    });
    expect(protectedDefaultWrite.statusCode).toBe(400);
    await expect(
      access(join(created.json().project.localFolder.path, 'protected/.env'))
    ).rejects.toMatchObject({ code: 'ENOENT' });
    const protectedCopy = await copy(
      secondId,
      projectId,
      'protected',
      'transfer-protected',
      await observed(secondId, 'protected')
    );
    expect(protectedCopy.statusCode).toBe(400);
    await expect(access(join(directory, 'transfer-protected'))).rejects.toMatchObject({
      code: 'ENOENT'
    });
    const archived = await post(`/api/v1/projects/${targetId}/update`, {
      name: '复制目标',
      description: '',
      lifecycle: 'archived',
      expectedRevision: created.json().project.revision
    });
    expect(archived.statusCode, archived.body).toBe(200);
    expect(
      (
        await copy(
          secondId,
          targetId,
          'second-tree',
          'blocked',
          await observed(secondId, 'second-tree')
        )
      ).statusCode
    ).toBe(403);
  } finally {
    await rm(join(directory, sourcePath), { recursive: true, force: true });
    await rm(join(directory, 'transfer-restored'), { recursive: true, force: true });
  }
});

it('pages durable execution history without repeating rows when newer records arrive and reads an older receipt by ID', async () => {
  const actor = { tenantId: localOwner.tenantId, userId: localOwner.userId };
  const files = runtime.runtime.context.workspaceFiles;
  const execution = runtime.runtime.context.workspaceExecution;
  const snapshot = await files.snapshot(actor, projectId);
  const sessionId = newEntityId();
  const seed = async () => {
    // Historical read fixtures only; no command is represented as successful.
    const record = {
      id: newEntityId(),
      projectId,
      sessionId,
      command: ['node', '--test'],
      cwd: '',
      sourceDigest: snapshot.digest,
      sourceSnapshotVersion: snapshot.version,
      excluded: [],
      status: 'interrupted',
      startedAt: new Date().toISOString(),
      completedAt: null,
      result: null,
      error: 'isolated history fixture'
    };
    await files.db.query('INSERT INTO local_code_executions VALUES(?,?,?,?,?,?,?)', [
      record.id,
      projectId,
      sessionId,
      newEntityId(),
      'history-fixture',
      'fixture',
      JSON.stringify(record)
    ]);
    return record.id;
  };
  const ids: string[] = [];
  for (let index = 0; index < 45; index++) ids.push(await seed());
  const base = `/api/v1/projects/${projectId}/workspace/executions`;
  let page = (await get(base)).json();
  expect(page.executions).toHaveLength(20);
  expect(page.nextCursor).toBe(page.executions.at(-1).id);
  const newer = await seed();
  const seen: string[] = [];
  for (let pages = 0; pages < 10; pages++) {
    seen.push(...page.executions.map((record: { id: string }) => record.id));
    if (!page.nextCursor) break;
    const response = await get(`${base}?before=${page.nextCursor}`);
    expect(response.statusCode, response.body).toBe(200);
    page = response.json();
  }
  expect(page.nextCursor).toBeNull();
  expect(new Set(seen).size).toBe(seen.length);
  expect(seen).toEqual(expect.arrayContaining(ids));
  expect(seen).not.toContain(newer);
  expect((await execution.review(actor, projectId)).executions[0]!.id).toBe(newer);
  const exact = (await get(`${base}?executionId=${ids[0]}`)).json();
  expect(exact.executions).toHaveLength(1);
  expect(exact.executions[0]).toMatchObject({ id: ids[0], sourceCurrent: true });
  expect(exact.nextCursor).toBeNull();
  expect((await get(`${base}?executionId=${newEntityId()}`)).json().executions).toEqual([]);
  expect((await get(`${base}?before=not-an-id`)).statusCode).toBe(400);
  expect((await get(`${base}?before=${ids[0]}&executionId=${ids[0]}`)).statusCode).toBe(400);
  await expect(
    execution.review({ tenantId: actor.tenantId, userId: newEntityId() }, projectId, {
      executionId: ids[0]!
    })
  ).rejects.toThrow();
  try {
    await writeFile(join(directory, 'history-source.ts'), 'changed after history snapshot');
    expect(
      (await execution.review(actor, projectId, { executionId: ids[0]! })).executions[0]!
        .sourceCurrent
    ).toBe(false);
  } finally {
    await rm(join(directory, 'history-source.ts'), { force: true });
  }
});

it.each(['default', 'database'])(
  'binds, replaces and unlinks a folder, restoring %s storage with stale-write protection',
  verifyFolderRouting
);
async function verifyFolderRouting(storage: string) {
  const input = { name: '可关联项目', description: '', commandKey: `binding-project-${storage}` };
  let project =
    storage === 'database'
      ? await sqliteProjects(runtime.runtime.context.sqliteDatabase).create(localOwner, input)
      : (await post('/api/v1/projects', input)).json().project;
  const original = project.localFolder;
  if (storage === 'default') expect(original.path).toBe(join(root, 'workspaces', input.name));
  else expect(original).toBeUndefined();
  const id = project.id;
  const url = `/api/v1/projects/${id}`;
  const first = join(root, `binding-one-${storage}`);
  const second = join(root, `binding-two-${storage}`);
  await mkdir(first);
  await mkdir(second);
  await writeFile(join(first, 'same.txt'), 'same');
  await writeFile(join(second, 'same.txt'), 'same');
  const actor = { tenantId: localOwner.tenantId, userId: localOwner.userId };
  const choose = async (path: string) => {
    nextPath = path;
    return (await post('/api/v1/projects/local-folder/choose', {})).json().selection.token;
  };
  const bind = async (token: string | null) => {
    const response = await post(`${url}/local-folder`, {
      expectedRevision: project.revision,
      selectionToken: token
    });
    expect(response.statusCode, response.body).toBe(200);
    project = response.json().project;
  };
  try {
    // The original store remains intact while explicit folders are in use.
    expect(
      (
        await post(`${url}/files/write`, {
          path: 'saved.txt',
          content: 'stored',
          expectedVersion: 0
        })
      ).statusCode
    ).toBe(200);
    const firstToken = await choose(first);
    expect(
      (
        await post(`${url}/local-folder`, {
          expectedRevision: project.revision,
          selectionToken: firstToken,
          path: second
        })
      ).statusCode
    ).toBe(400);
    expect(
      (
        await post(
          `${url}/local-folder`,
          { expectedRevision: project.revision, selectionToken: firstToken },
          { ...headers, origin: 'http://other.invalid' }
        )
      ).statusCode
    ).toBe(403);
    await bind(firstToken);
    const firstRevision = project.revision;
    const access = await runtime.runtime.context.localProjectFolders.access(actor, id);
    const old = (await get(`${url}/files/entry?path=same.txt`)).json();
    const context = runtime.runtime.context;
    const session = await context.personalLocalSessions.store.createSession({
      sessionId: newEntityId(),
      tenantId: actor.tenantId,
      workspaceId: 'default',
      ownerType: 'human',
      ownerId: actor.userId,
      title: '关联验证',
      now: new Date(),
      management: { commandKey: `binding-session-${storage}`, projectId: id }
    });
    const storedFiles = sqliteProjectFiles(context.sqliteDatabase);
    const toolFiles = createProjectFileToolsAccess({
      files: context.workspaceFiles,
      target: (who, sessionId) => storedFiles.target(who, sessionId)
    });
    const boundRead = await toolFiles.read({
      actor,
      sessionId: session.id,
      path: 'same.txt',
      offset: 0
    });
    expect(boundRead.formatClass).toBe('text');
    expect(boundRead.formatClass === 'text' ? boundRead.text : '').toBe('same');
    const grants = new ExternalProjectGrants(context.sqliteDatabase, runtime.layout.root);
    await grants.initialize();
    const grant = await grants.propose(localOwner.ownerId, 'codex', first);
    await grants.decide(localOwner.ownerId, 'codex', grant.id, true);
    const granted = await grants.resolve(localOwner.ownerId, 'codex', grant.id, session.id);
    const questionId = newEntityId();
    await context.sqliteDatabase.query(
      "INSERT INTO session_questions(tenant_id,session_id,question_id,question,blocking,status,created_at) VALUES(?,?,?,?,?,'asked',?)",
      [actor.tenantId, session.id, questionId, '等待答复', 'run', new Date().toISOString()]
    );
    expect(
      (
        await post(`${url}/local-folder`, {
          expectedRevision: project.revision,
          selectionToken: null
        })
      ).statusCode
    ).toBe(409);
    await context.sqliteDatabase.query('DELETE FROM session_questions WHERE question_id=?', [
      questionId
    ]);
    await bind(await choose(second));
    await expect(granted.validate()).rejects.toThrow('revoked');

    expect(project.id).toBe(id);
    expect(project.localFolder.path).toBe(second);
    expect(project.folderRevision).toBe(2);
    await expect(access.validate()).rejects.toThrow();
    expect(
      (await post(`${url}/local-folder`, { expectedRevision: firstRevision, selectionToken: null }))
        .statusCode
    ).toBe(409);
    expect(
      (
        await post(`${url}/files/write`, {
          path: 'same.txt',
          content: 'stale',
          expectedVersion: old.file.version
        })
      ).statusCode
    ).toBe(409);
    const current = (await get(`${url}/files/entry?path=same.txt`)).json();
    await toolFiles.write({
      actor,
      sessionId: session.id,
      path: 'same.txt',
      content: 'new root',
      expectedVersion: current.file.version
    });
    const rewrittenRead = await toolFiles.read({
      actor,
      sessionId: session.id,
      path: 'same.txt',
      offset: 0
    });
    expect(rewrittenRead.formatClass).toBe('text');
    expect(rewrittenRead.formatClass === 'text' ? rewrittenRead.text : '').toBe('new root');
    expect(await readFile(join(first, 'same.txt'), 'utf8')).toBe('same');
    expect(await readFile(join(second, 'same.txt'), 'utf8')).toBe('new root');
    // A duplicate association cannot steal another project's directory.
    const duplicate = await post(`${url}/local-folder`, {
      expectedRevision: project.revision,
      selectionToken: await choose(directory)
    });
    expect(duplicate.statusCode).toBe(409);
    await runtime.close();
    await boot();
    expect((await get(url)).json().project.localFolder.path).toBe(second);
    await bind(null);
    expect(project.localFolder).toEqual(original);
    expect((await get(`${url}/files/entry?path=saved.txt`)).json().text).toBe('stored');
    expect((await get(`${url}/files/entry?path=same.txt`)).statusCode).toBe(404);
    expect(await readFile(join(second, 'same.txt'), 'utf8')).toBe('new root');
    await runtime.close();
    await boot();
    expect((await get(url)).json().project.localFolder).toEqual(original);
    if (original) expect(await readFile(join(original.path, 'saved.txt'), 'utf8')).toBe('stored');
  } finally {
    nextPath = directory;
  }
}

it('deletes the default folder with its project unless another folder took its place', async () => {
  for (const replaced of [false, true]) {
    const { project } = (
      await post('/api/v1/projects', { name: '可删除项目', commandKey: newEntityId() })
    ).json();
    const { path } = project.localFolder;
    if (replaced) {
      await rename(path, path + '-moved');
      await mkdir(path);
      await writeFile(join(path, 'mine.txt'), 'mine');
    }
    const deleted = await post(`/api/v1/projects/${project.id}/delete`, {
      expectedRevision: project.revision
    });
    expect(deleted.json()).toMatchObject({
      removed: true,
      workspaceDirectory: { path, removed: !replaced }
    });
    if (replaced) expect(await readFile(join(path, 'mine.txt'), 'utf8')).toBe('mine');
    else await expect(access(path)).rejects.toMatchObject({ code: 'ENOENT' });
  }
});

it('refuses folder changes while a project has a running command', async () => {
  const project = (await get(`/api/v1/projects/${projectId}`)).json().project;
  const db = runtime.runtime.context.sqliteDatabase;
  const id = newEntityId();
  await db.query(
    'INSERT INTO local_code_executions(id,project_id,session_id,run_id,call_id,digest,record) VALUES(?,?,?,?,?,?,?)',
    [
      id,
      projectId,
      newEntityId(),
      newEntityId(),
      'binding-test',
      'binding-test',
      JSON.stringify({ status: 'running' })
    ]
  );
  try {
    const response = await post(`/api/v1/projects/${projectId}/local-folder`, {
      expectedRevision: project.revision,
      selectionToken: null
    });
    expect(response.statusCode, response.body).toBe(409);
    expect((await get(`/api/v1/projects/${projectId}`)).json().project.localFolder.path).toBe(
      directory
    );
  } finally {
    await db.query('DELETE FROM local_code_executions WHERE id=?', [id]);
  }
});

it('persists bindings after restart and fences replaced directories and disposed plugins', async () => {
  const previous = runtime.runtime.context.localProjectFolders;
  const code = runtime.runtime.context.workspaceFiles;
  await runtime.close();
  await expect(
    code.list({ tenantId: localOwner.tenantId, userId: localOwner.userId }, projectId)
  ).rejects.toThrow('停用');
  await expect(previous.choose({ tenantId: 'x', userId: 'y' })).rejects.toThrow();
  await boot();
  const restored = await get(`/api/v1/projects/${projectId}`);
  expect(restored.statusCode, restored.body).toBe(200);
  expect(restored.json().project.localFolder.path).toBe(directory);
  expect((await get(`/api/v1/projects/${projectId}/workspace`)).statusCode).toBe(200);
  await rename(directory, join(root, 'original'));
  await mkdir(directory);
  expect((await get(`/api/v1/projects/${projectId}/workspace`)).statusCode).toBe(503);
});
