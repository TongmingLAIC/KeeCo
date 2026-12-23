import type {} from '@keeco/plugins/git/local';
import { setHostPluginEnabled, hostPluginBinding } from './helpers/host-plugin.js';
// Actual Git operations in disposable repositories, through the original local
// host. Directory selection is a host protocol fixture, not a native dialog.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

// Each case migrates a complete host, performs real Git operations, then reopens the host.
it.each(['rebase', 'cherry-pick', 'revert'] as const)(
  'preserves %s authority and original repository across revoke, restart and recovery',
  async (kind) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-project-operation-policy-')));
    const repository = join(root, 'repository'),
      file = join(repository, 'original.txt');
    const gitConfig = join(root, 'git-config'),
      key = randomBytes(32);
    const author = { name: 'Isolated Owner', email: 'owner@example.invalid' };
    let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
    try {
      await mkdir(repository);
      await writeFile(gitConfig, '');
      vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
      vi.stubEnv('GIT_CONFIG_GLOBAL', gitConfig);
      const execute = promisify(execFile);
      const git = (...args: string[]) =>
        execute(
          'git',
          ['-c', `user.name=${author.name}`, '-c', `user.email=${author.email}`, ...args],
          {
            cwd: repository,
            env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: gitConfig }
          }
        );
      const commit = async (text: string, message: string) => {
        await writeFile(file, text);
        await git('add', 'original.txt');
        await git('commit', '-m', message);
        return (await git('rev-parse', 'HEAD')).stdout.trim();
      };
      await git('init', '-b', 'main');
      await commit('Original content\n', 'Original');
      await git('switch', '-c', 'incoming');
      const incoming = await commit('Incoming content\n', 'Incoming');
      await git('switch', 'main');
      const originalHead = await commit('Current content\n', 'Current');
      const startConflict = async () => {
        await expect(
          git(kind, ...(kind === 'rebase' ? ['--merge'] : []), incoming)
        ).rejects.toMatchObject({ code: 1 });
        expect((await git('ls-files', '--unmerged')).stdout).not.toBe('');
      };
      await startConflict();
      const config = configSchema.parse({
        identity: {
          mode: 'local-default',
          localOrigin: 'http://127.0.0.1',
          cookieName: 'isolated_operation'
        },
        personal: { dataRoot: join(root, 'data') },
        artifacts: { directory: join(root, 'attachments') },
        logging: { level: 'silent' }
      });
      const options = {
        admissionRuns: true,
        userTerminalHome: join(root, 'home'),
        hostKey: {
          id: 'isolated-operation',
          state: async () => 'available' as const,
          current: async () => ({ keyId: 'isolated-operation', key }),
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
        cookie: `isolated_operation=${bootstrap.token}`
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
        commandKey: 'original-operation',
        selectionToken: picked.json().selection.token
      });
      expect(created.statusCode, created.body).toBe(200);
      const project = created.json().project,
        base = `/api/v1/projects/${project.id}`;
      const operationPath = `${base}/workspace/operation`,
        conflictPath = `${base}/workspace/conflict`;
      const conflictRead = `${conflictPath}?path=original.txt`,
        readPath = `${base}/files/entry?path=original.txt`;
      const operation = await get(operationPath);
      expect(operation.statusCode, operation.body).toBe(200);
      expect(operation.json()).toMatchObject({ kind, branch: 'main', conflicts: ['original.txt'] });
      expect(operation.json().abortUnavailable).toBeUndefined();
      const abort = {
        action: 'abort' as const,
        expectedRevision: operation.json().revision,
        confirmDiscard: true as const
      };
      const state = async () => ({
        head: (await git('rev-parse', 'HEAD')).stdout.trim(),
        branchHead: (await git('rev-parse', 'main')).stdout.trim(),
        index: (await git('ls-files', '--stage')).stdout,
        text: await readFile(file, 'utf8')
      });
      const paused = await state();
      await setEnabled(false);
      expect((await get(operationPath)).statusCode).toBe(409);
      expect((await get(conflictRead)).statusCode).toBe(409);
      await expect(
        host.runtime.context.workspaceGit.operationReview(actor, project.id)
      ).rejects.toThrow();
      await setEnabled(true);
      await setEnabled(false);
      expect((await post(operationPath, abort)).statusCode).toBe(409);
      await expect(
        host.runtime.context.workspaceGit.operate(actor, project.id, abort)
      ).rejects.toThrow();
      expect(await state()).toEqual(paused);
      await host.close();
      host = await startPersonalLocal(config, options);
      expect((await post(operationPath, abort)).statusCode).toBe(409);
      expect((await get(operationPath)).statusCode).toBe(409);
      expect(await state()).toEqual(paused);
      await setEnabled(true);
      expect((await post(operationPath, { ...abort, confirmDiscard: false })).statusCode).toBe(400);
      const aborted = await post(operationPath, abort);
      expect(aborted.statusCode, aborted.body).toBe(200);
      expect(aborted.json()).toMatchObject({ state: 'complete', review: { kind: null } });
      expect((await git('rev-parse', 'HEAD')).stdout.trim()).toBe(originalHead);
      expect((await git('branch', '--show-current')).stdout.trim()).toBe('main');
      expect(await readFile(file, 'utf8')).toBe('Current content\n');
      expect((await post(operationPath, abort)).statusCode).toBe(409);

      await startConflict();
      const previous = (await get(conflictRead)).json();
      const currentFile = (await get(readPath)).json();
      const content = `Resolved ${kind} content\n`;
      const write = await post(`${base}/files/write`, {
        path: 'original.txt',
        content,
        expectedVersion: currentFile.file.version
      });
      expect(write.statusCode, write.body).toBe(200);
      expect(
        (await post(conflictPath, { path: 'original.txt', expectedRevision: previous.revision }))
          .statusCode
      ).toBe(409);
      const resolve = {
        path: 'original.txt',
        expectedRevision: (await get(conflictRead)).json().revision,
        acknowledgeMarkers: false
      };
      const unresolved = await state();
      await setEnabled(false);
      expect((await post(conflictPath, resolve)).statusCode).toBe(409);
      await expect(
        host.runtime.context.workspaceGit.resolveConflict(actor, project.id, resolve)
      ).rejects.toThrow();
      expect(await state()).toEqual(unresolved);
      await setEnabled(true);
      const resolved = await post(conflictPath, resolve);
      expect(resolved.statusCode, resolved.body).toBe(200);
      expect((await git('ls-files', '--unmerged')).stdout).toBe('');
      const readyReview = await get(operationPath);
      expect(readyReview.statusCode, readyReview.body).toBe(200);
      expect(readyReview.json().continueUnavailable).toBeUndefined();
      const continuation = {
        action: 'continue' as const,
        expectedRevision: readyReview.json().revision,
        author
      };
      const ready = await state();
      await setEnabled(false);
      expect((await post(operationPath, continuation)).statusCode).toBe(409);
      await expect(
        host.runtime.context.workspaceGit.operate(actor, project.id, continuation)
      ).rejects.toThrow();
      expect(await state()).toEqual(ready);
      await setEnabled(true);
      const continued = await post(operationPath, continuation);
      expect(continued.statusCode, continued.body).toBe(200);
      expect(continued.json()).toMatchObject({ state: 'complete', review: { kind: null } });
      expect((await git('rev-parse', 'HEAD^')).stdout.trim()).toBe(
        kind === 'rebase' ? incoming : originalHead
      );
      expect((await git('branch', '--show-current')).stdout.trim()).toBe('main');
      expect((await git('show', 'HEAD:original.txt')).stdout).toBe(content);
      expect((await get(readPath)).json().text).toBe(content);
      expect((await post(operationPath, continuation)).statusCode).toBe(409);
      expect((await git('rev-parse', 'incoming')).stdout.trim()).toBe(incoming);
      expect((await get(base)).json().project).toMatchObject({
        id: project.id,
        localFolder: { path: repository }
      });
    } finally {
      await host?.close();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  },
  120_000
);
