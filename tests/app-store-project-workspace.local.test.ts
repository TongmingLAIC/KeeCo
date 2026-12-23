import type {} from '@keeco/plugins/git/local';
import { setHostPluginEnabled, hostPluginBinding } from './helpers/host-plugin.js';
// Real isolated host, files and Git. The chooser callback is a host protocol
// input, not verification of a native OS dialog or installed desktop package.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

it('preserves original Git and file authority across revoke, restart and restoration', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-project-workspace-policy-')));
  const repository = join(root, 'repository');
  const gitConfig = join(root, 'git-config');
  const file = join(repository, 'original.txt');
  const key = randomBytes(32);
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  try {
    await mkdir(repository);
    await writeFile(gitConfig, '');
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv('GIT_CONFIG_GLOBAL', gitConfig);
    const execute = promisify(execFile);
    const git = (...args: string[]) =>
      execute('git', args, {
        cwd: repository,
        env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: gitConfig }
      });
    await git('init', '-b', 'main');
    await writeFile(file, 'Original committed content\n');
    await git('add', 'original.txt');
    await git(
      '-c',
      'user.name=Isolated Owner',
      '-c',
      'user.email=owner@example.invalid',
      'commit',
      '-m',
      'Original revision'
    );
    const originalCommit = (await git('rev-parse', 'HEAD')).stdout.trim();
    await writeFile(file, 'Original working content\n');
    const config = configSchema.parse({
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1',
        cookieName: 'isolated_workspace_policy'
      },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'silent' }
    });
    const options = {
      admissionRuns: true,
      userTerminalHome: join(root, 'home'),
      hostKey: {
        id: 'isolated-workspace-policy',
        state: async () => 'available' as const,
        current: async () => ({ keyId: 'isolated-workspace-policy', key }),
        historical: async () => null,
        close: async () => {},
        chooseProjectDirectory: async () => repository
      }
    };
    host = await startPersonalLocal(config, options);
    const bootstrap = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
    const owner = (await host.owners.current())!;
    const actor = { tenantId: owner.tenantId, userId: owner.userId };
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: `isolated_workspace_policy=${bootstrap.token}`
    };
    const get = (url: string) => host!.app.inject({ url, headers });
    const post = (url: string, payload: object) =>
      host!.app.inject({ method: 'POST', url, headers, payload });
    const admitted = await hostPluginBinding(host, 'projects');
    expect(admitted).not.toBeNull();
    const setEnabled = (enabled: boolean) =>
      setHostPluginEnabled(host!, admitted.installationId, enabled);
    const picked = await post('/api/v1/projects/local-folder/choose', {});
    expect(picked.statusCode, picked.body).toBe(200);
    const created = await post('/api/v1/projects/local-folder/create', {
      name: 'Original repository',
      commandKey: 'original-repository',
      selectionToken: picked.json().selection.token
    });
    expect(created.statusCode, created.body).toBe(200);
    const project = created.json().project;
    const base = `/api/v1/projects/${project.id}`;
    const readPath = `${base}/files/entry?path=original.txt`;
    const paths = [
      `${base}/files`,
      readPath,
      `${base}/workspace`,
      `${base}/workspace/diff`,
      `${base}/workspace/log`,
      `${base}/workspace/index`,
      `${base}/workspace/branches`,
      `${base}/workspace/commit-preview`
    ];
    const originalRead = await get(readPath);
    expect(originalRead.statusCode, originalRead.body).toBe(200);
    const originalFile = originalRead.json().file;
    expect(originalRead.json().text).toBe('Original working content\n');
    expect(
      await host.runtime.context.workspaceFiles.read(actor, project.id, 'original.txt')
    ).toMatchObject({ text: 'Original working content\n' });
    expect((await get(`${base}/workspace`)).json().status).toMatchObject({
      branch: 'main',
      dirtyFiles: 1
    });
    const patch = (await get(`${base}/workspace/diff`)).json().patch;
    expect(patch).toContain('+Original working content');
    expect((await get(`${base}/workspace/log`)).json().entries.join('\n')).toContain(
      'Original revision'
    );
    const write = () =>
      post(`${base}/files/write`, {
        path: 'original.txt',
        content: 'Authorized updated content\n',
        expectedVersion: originalFile.version
      });
    await setEnabled(false);
    const expectDenied = async () => {
      for (const path of paths) {
        const denied = await get(path);
        expect(denied.statusCode, `${path}: ${denied.body}`).toBe(409);
        expect(denied.body).not.toContain('Original working content');
        expect(denied.body).not.toContain('Original revision');
      }
      expect((await write()).statusCode).toBe(409);
      await expect(
        host!.runtime.context.workspaceFiles.read(actor, project.id, 'original.txt')
      ).rejects.toThrow();
      await expect(
        host!.runtime.context.localProjectFolders.status(actor, project.id)
      ).rejects.toThrow();
      await expect(host!.runtime.context.workspaceGit.diff(actor, project.id)).rejects.toThrow();
      await expect(
        host!.runtime.context.localProjectFolders.log(actor, project.id, 20)
      ).rejects.toThrow();
      expect(await readFile(file, 'utf8')).toBe('Original working content\n');
    };
    await expectDenied();
    await host.close();
    host = await startPersonalLocal(config, options);
    await expectDenied();
    await setEnabled(true);
    expect((await get(base)).json().project).toMatchObject({
      id: project.id,
      localFolder: { path: repository }
    });
    expect((await get(readPath)).json().file).toMatchObject(originalFile);
    expect((await get(readPath)).json().text).toBe('Original working content\n');
    expect((await get(`${base}/workspace/diff`)).json().patch).toBe(patch);
    expect((await host.runtime.context.workspaceGit.diff(actor, project.id)).patch).toBe(patch);
    expect(
      await host.runtime.context.workspaceFiles.read(actor, project.id, 'original.txt')
    ).toMatchObject({ text: 'Original working content\n' });
    expect((await get(`${base}/workspace/log`)).json().entries.join('\n')).toContain(
      'Original revision'
    );
    const saved = await write();
    expect(saved.statusCode, saved.body).toBe(200);
    expect(await readFile(file, 'utf8')).toBe('Authorized updated content\n');
    expect((await write()).statusCode).toBe(409);
    expect((await git('rev-parse', 'HEAD')).stdout.trim()).toBe(originalCommit);

    const indexPath = `${base}/workspace/index`;
    const branchesPath = `${base}/workspace/branches`;
    const commitPath = `${base}/workspace/commit-staged`;
    const originalIndex = (await get(indexPath)).json();
    expect(originalIndex.stagePaths).toContain('original.txt');
    const stage = {
      action: 'stage' as const,
      paths: ['original.txt'],
      expectedRevision: originalIndex.revision
    };
    const branch = {
      action: 'create' as const,
      name: 'codex/isolated-branch',
      expectedRevision: (await get(branchesPath)).json().revision
    };
    await setEnabled(false);
    const expectGitDenied = async () => {
      expect((await post(indexPath, stage)).statusCode).toBe(409);
      expect((await post(branchesPath, branch)).statusCode).toBe(409);
      await expect(
        host!.runtime.context.workspaceGit.updateIndex(actor, project.id, stage)
      ).rejects.toThrow();
      await expect(
        host!.runtime.context.workspaceGit.changeBranch(actor, project.id, branch)
      ).rejects.toThrow();
      expect((await get(indexPath)).statusCode).toBe(409);
      expect((await git('diff', '--cached', '--name-only')).stdout.trim()).toBe('');
      expect((await git('rev-parse', 'HEAD')).stdout.trim()).toBe(originalCommit);
      expect((await git('branch', '--list', branch.name)).stdout.trim()).toBe('');
      expect(await readFile(file, 'utf8')).toBe('Authorized updated content\n');
    };
    await expectGitDenied();
    await host.close();
    host = await startPersonalLocal(config, options);
    await expectGitDenied();
    await setEnabled(true);
    const staged = await post(indexPath, stage);
    expect(staged.statusCode, staged.body).toBe(200);
    expect((await git('diff', '--cached', '--name-only')).stdout.trim()).toBe('original.txt');
    expect((await post(indexPath, stage)).statusCode).toBe(409);
    const unstage = {
      action: 'unstage' as const,
      paths: ['original.txt'],
      expectedRevision: (await get(indexPath)).json().revision
    };
    await setEnabled(false);
    expect((await post(indexPath, unstage)).statusCode).toBe(409);
    await expect(
      host.runtime.context.workspaceGit.updateIndex(actor, project.id, unstage)
    ).rejects.toThrow();
    expect((await git('diff', '--cached', '--name-only')).stdout.trim()).toBe('original.txt');
    await setEnabled(true);
    const unstaged = await post(indexPath, unstage);
    expect(unstaged.statusCode, unstaged.body).toBe(200);
    expect((await git('diff', '--cached', '--name-only')).stdout.trim()).toBe('');
    expect((await post(indexPath, unstage)).statusCode).toBe(409);
    const restaged = await post(indexPath, {
      ...stage,
      expectedRevision: (await get(indexPath)).json().revision
    });
    expect(restaged.statusCode, restaged.body).toBe(200);
    const preview = await get(`${base}/workspace/commit-preview`);
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json().paths).toEqual(['original.txt']);
    const commit = {
      expectedRevision: preview.json().revision,
      message: 'Authorized isolated revision',
      author: { name: 'Isolated Owner', email: 'owner@example.invalid' }
    };
    await setEnabled(false);
    expect((await post(commitPath, commit)).statusCode).toBe(409);
    await expect(
      host.runtime.context.workspaceGit.commit(actor, project.id, commit)
    ).rejects.toThrow();
    expect((await git('rev-parse', 'HEAD')).stdout.trim()).toBe(originalCommit);
    await setEnabled(true);
    const committed = await post(commitPath, commit);
    expect(committed.statusCode, committed.body).toBe(200);
    const newCommit = (await git('rev-parse', 'HEAD')).stdout.trim();
    expect(committed.json().commit).toBe(newCommit);
    expect(newCommit).not.toBe(originalCommit);
    expect((await git('rev-parse', 'HEAD^')).stdout.trim()).toBe(originalCommit);
    expect((await git('show', 'HEAD:original.txt')).stdout).toBe('Authorized updated content\n');
    expect((await post(commitPath, commit)).statusCode).toBe(409);
    const branches = (await get(branchesPath)).json();
    const changed = await post(branchesPath, { ...branch, expectedRevision: branches.revision });
    expect(changed.statusCode, changed.body).toBe(200);
    expect((await git('branch', '--show-current')).stdout.trim()).toBe(branch.name);
    expect((await git('rev-parse', 'HEAD')).stdout.trim()).toBe(newCommit);
    expect(
      (await post(branchesPath, { ...branch, expectedRevision: branches.revision })).statusCode
    ).toBe(409);
    const switchBack = {
      action: 'switch' as const,
      name: 'main',
      expectedRevision: (await get(branchesPath)).json().revision
    };
    await setEnabled(false);
    expect((await post(branchesPath, switchBack)).statusCode).toBe(409);
    await expect(
      host.runtime.context.workspaceGit.changeBranch(actor, project.id, switchBack)
    ).rejects.toThrow();
    expect((await git('branch', '--show-current')).stdout.trim()).toBe(branch.name);
    await setEnabled(true);
    const switched = await post(branchesPath, switchBack);
    expect(switched.statusCode, switched.body).toBe(200);
    expect((await git('branch', '--show-current')).stdout.trim()).toBe('main');
    expect((await git('rev-parse', 'HEAD')).stdout.trim()).toBe(newCommit);
    expect((await post(branchesPath, switchBack)).statusCode).toBe(409);

    // Prepare a real merge conflict in this disposable repository. All product
    // reads, resolution, continuation and abort still use the original host.
    const fixtureCommit = async (text: string, message: string) => {
      await writeFile(file, text);
      await git('add', 'original.txt');
      await git(
        '-c',
        'user.name=Isolated Owner',
        '-c',
        'user.email=owner@example.invalid',
        'commit',
        '-m',
        message
      );
      return (await git('rev-parse', 'HEAD')).stdout.trim();
    };
    await git('switch', '-c', 'fixture/incoming');
    const incoming = await fixtureCommit('Incoming branch content\n', 'Incoming change');
    await git('switch', 'main');
    const mainHead = await fixtureCommit('Current branch content\n', 'Current change');
    const startConflict = async () => {
      await expect(
        git(
          '-c',
          'user.name=Isolated Owner',
          '-c',
          'user.email=owner@example.invalid',
          'merge',
          'fixture/incoming'
        )
      ).rejects.toMatchObject({ code: 1 });
      expect((await git('rev-parse', 'MERGE_HEAD')).stdout.trim()).toBe(incoming);
    };
    await startConflict();
    const conflictPath = `${base}/workspace/conflict`;
    const operationPath = `${base}/workspace/operation`;
    const conflictRead = `${conflictPath}?path=original.txt`;
    const conflict = await get(conflictRead);
    expect(conflict.statusCode, conflict.body).toBe(200);
    expect(conflict.json()).toMatchObject({
      base: { text: 'Authorized updated content\n' },
      current: { text: 'Current branch content\n' },
      incoming: { text: 'Incoming branch content\n' }
    });
    const operation = await get(operationPath);
    expect(operation.statusCode, operation.body).toBe(200);
    expect(operation.json()).toMatchObject({ kind: 'merge', conflicts: ['original.txt'] });
    const abort = {
      action: 'abort' as const,
      expectedRevision: operation.json().revision,
      confirmDiscard: true as const
    };
    const pausedState = async () => ({
      head: (await git('rev-parse', 'HEAD')).stdout.trim(),
      mergeHead: (await git('rev-parse', 'MERGE_HEAD')).stdout.trim(),
      index: (await git('ls-files', '--stage')).stdout,
      text: await readFile(file, 'utf8')
    });
    const originalConflict = await pausedState();
    await setEnabled(false);
    expect((await get(conflictRead)).statusCode).toBe(409);
    expect((await get(operationPath)).statusCode).toBe(409);
    await expect(
      host.runtime.context.workspaceGit.conflict(actor, project.id, 'original.txt')
    ).rejects.toThrow();
    await expect(
      host.runtime.context.workspaceGit.operationReview(actor, project.id)
    ).rejects.toThrow();
    await setEnabled(true);
    await setEnabled(false);
    expect((await post(operationPath, abort)).statusCode).toBe(409);
    await expect(
      host.runtime.context.workspaceGit.operate(actor, project.id, abort)
    ).rejects.toThrow();
    expect(await pausedState()).toEqual(originalConflict);
    await host.close();
    host = await startPersonalLocal(config, options);
    expect((await post(operationPath, abort)).statusCode).toBe(409);
    expect((await get(operationPath)).statusCode).toBe(409);
    expect(await pausedState()).toEqual(originalConflict);
    await setEnabled(true);
    expect((await post(operationPath, { ...abort, confirmDiscard: false })).statusCode).toBe(400);
    expect(await pausedState()).toEqual(originalConflict);
    const aborted = await post(operationPath, abort);
    expect(aborted.statusCode, aborted.body).toBe(200);
    expect(aborted.json()).toMatchObject({ state: 'complete', review: { kind: null } });
    expect((await git('rev-parse', 'HEAD')).stdout.trim()).toBe(mainHead);
    expect(await readFile(file, 'utf8')).toBe('Current branch content\n');
    expect((await git('ls-files', '--unmerged')).stdout).toBe('');
    expect((await post(operationPath, abort)).statusCode).toBe(409);

    await startConflict();
    const beforeResolve = (await get(conflictRead)).json();
    const conflictedFile = (await get(readPath)).json();
    const resolvedWrite = await post(`${base}/files/write`, {
      path: 'original.txt',
      content: 'Resolved merge content\n',
      expectedVersion: conflictedFile.file.version
    });
    expect(resolvedWrite.statusCode, resolvedWrite.body).toBe(200);
    expect(
      (
        await post(conflictPath, {
          path: 'original.txt',
          expectedRevision: beforeResolve.revision
        })
      ).statusCode
    ).toBe(409);
    const resolve = {
      path: 'original.txt',
      acknowledgeMarkers: false,
      expectedRevision: (await get(conflictRead)).json().revision
    };
    const unresolved = await pausedState();
    await setEnabled(false);
    expect((await post(conflictPath, resolve)).statusCode).toBe(409);
    await expect(
      host.runtime.context.workspaceGit.resolveConflict(actor, project.id, resolve)
    ).rejects.toThrow();
    expect(await pausedState()).toEqual(unresolved);
    await setEnabled(true);
    const resolved = await post(conflictPath, resolve);
    expect(resolved.statusCode, resolved.body).toBe(200);
    expect((await git('ls-files', '--unmerged')).stdout).toBe('');
    const continuation = {
      action: 'continue' as const,
      expectedRevision: (await get(operationPath)).json().revision,
      author: { name: 'Isolated Owner', email: 'owner@example.invalid' }
    };
    const ready = await pausedState();
    await setEnabled(false);
    expect((await post(operationPath, continuation)).statusCode).toBe(409);
    await expect(
      host.runtime.context.workspaceGit.operate(actor, project.id, continuation)
    ).rejects.toThrow();
    expect(await pausedState()).toEqual(ready);
    await setEnabled(true);
    const continued = await post(operationPath, continuation);
    expect(continued.statusCode, continued.body).toBe(200);
    expect(continued.json()).toMatchObject({ state: 'complete', review: { kind: null } });
    expect((await git('rev-parse', 'HEAD^1')).stdout.trim()).toBe(mainHead);
    expect((await git('rev-parse', 'HEAD^2')).stdout.trim()).toBe(incoming);
    expect((await git('show', 'HEAD:original.txt')).stdout).toBe('Resolved merge content\n');
    expect((await get(readPath)).json().text).toBe('Resolved merge content\n');
    expect((await post(operationPath, continuation)).statusCode).toBe(409);
    expect((await get(base)).json().project).toMatchObject({
      id: project.id,
      localFolder: { path: repository }
    });
    expect(
      (await get('/api/v1/projects')).json().projects.map((value: { id: string }) => value.id)
    ).toEqual([project.id]);
  } finally {
    await host?.close();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 180_000);
