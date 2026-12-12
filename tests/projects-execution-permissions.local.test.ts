import { hostPluginBinding, setHostPluginEnabled } from './helpers/host-plugin.js';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, realpath, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkDockerMountableDir } from './helpers/docker-mountable.js';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import type { PersonalLocalRuntime } from '../apps/api/src/local-entry.js';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { projectWorkspaceLabel } from '../packages/execution-plane/src/project-sandbox.js';

const exec = promisify(execFile);
// Real host, plugin availability, SQLite and Docker. No model is invoked.
describe.runIf(process.env.KEECO_TEST_PROJECT_RUNTIME === '1')(
  'project execution plugin availability in real Docker',
  () => {
    let root: string, repository: string, projectId: string;
    let host: PersonalLocalRuntime;
    let headers: Record<string, string>;
    let actor: { tenantId: string; userId: string };
    let stop: AbortController;
    const request = (url: string, payload?: object) =>
      host.app.inject({ url, headers, ...(payload ? { method: 'POST' as const, payload } : {}) });
    let installationId: string;
    const setEnabled = (enabled: boolean) => setHostPluginEnabled(host, installationId, enabled);
    const input = (script: string) => ({
      actor,
      projectId,
      sessionId: newEntityId(),
      runId: newEntityId(),
      callId: newEntityId(),
      command: ['node', '-e', script],
      timeoutMs: 15000,
      signal: stop.signal,
      validate: async () => {}
    });
    const recordFor = async (runId: string) => {
      const row = (
        await host.runtime.context.sqliteDatabase.query(
          'SELECT record FROM local_code_executions WHERE run_id=?',
          [runId]
        )
      ).rows[0];
      return row ? (JSON.parse(String(row.record)) as { id: string; status: string }) : null;
    };
    const containers = async (id: string) =>
      (
        await exec(
          'docker',
          [
            'ps',
            '-aq',
            '--filter',
            `label=${projectWorkspaceLabel(join(root, 'data', 'coding-snapshots', `run-${id}`))}`
          ],
          { timeout: 5000 }
        )
      ).stdout.trim();
    beforeEach(async () => {
      root = await realpath(mkDockerMountableDir('keeco-project-execution-policy'));
      // The authority rejects hidden paths, including .local. Only execution
      // snapshots need Docker-shared storage; the selected source is separate.
      repository = await realpath(await mkdtemp(join(tmpdir(), 'keeco-project-repository-')));
      await writeFile(join(repository, 'original.txt'), 'original source');
      const key = randomBytes(32);
      stop = new AbortController();
      host = await startPersonalLocal(
        configSchema.parse({
          identity: {
            mode: 'local-default',
            localOrigin: 'http://127.0.0.1',
            cookieName: 'isolated_project_execution'
          },
          // This contract inspects Docker containers; do not select the native provider.
          personal: { dataRoot: join(root, 'data'), codingSandbox: 'docker' },
          artifacts: { directory: join(root, 'attachments') },
          logging: { level: 'silent' }
        }),
        {
          admissionRuns: true,
          userTerminalHome: join(root, 'home'),
          hostKey: {
            id: 'isolated-project-key',
            state: async () => 'available',
            current: async () => ({ keyId: 'isolated-project-key', key }),
            historical: async () => null,
            close: async () => {},
            chooseProjectDirectory: async () => repository
          }
        }
      );
      expect(host.runtime.context.codingSandbox.backend).toBe('docker');
      const boot = await host.owners.bootstrap({
        ip: '127.0.0.1',
        userAgent: 'isolated-project-execution'
      });
      const owner = (await host.owners.current())!;
      expect(host.runtime.context.codingSandbox.backend).toBe('docker');
      actor = { tenantId: owner.tenantId, userId: owner.userId };
      headers = {
        host: '127.0.0.1',
        origin: 'http://127.0.0.1',
        cookie: `isolated_project_execution=${boot.token}`
      };
      const chosen = await request('/api/v1/projects/local-folder/choose', {});
      expect(chosen.statusCode, chosen.body).toBe(200);
      const created = await request('/api/v1/projects/local-folder/create', {
        name: 'Isolated execution',
        commandKey: 'create-execution-project',
        selectionToken: chosen.json().selection.token
      });
      expect(created.statusCode, created.body).toBe(200);
      projectId = created.json().project.id;
      installationId = (await hostPluginBinding(host, 'projects')).installationId;
    });
    afterEach(async () => {
      stop?.abort();
      vi.restoreAllMocks();
      await host?.close();
      if (root) await rm(root, { recursive: true, force: true });
      if (repository) await rm(repository, { recursive: true, force: true });
    });
    it('refuses dispatch when the project plugin stops during the original dependency preparation', async () => {
      const { workspaceExecution, workspaceEnvironments: dependencies } = host.runtime.context;
      const prepare = dependencies.forCommand.bind(dependencies);
      vi.spyOn(dependencies, 'forCommand').mockImplementationOnce(async (...args) => {
        const result = await prepare(...args);
        await setEnabled(false);
        return result;
      });
      const dispatch = vi.spyOn(host.runtime.context.codingSandbox, 'run');
      const command = input("console.log('must not run')");
      const result = await workspaceExecution.run(command);
      expect(result).toMatchObject({
        result: null,
        error: '项目暂不可用，请重试。'
      });
      // Revocation can be observed by the dispatch check or the in-flight poll.
      expect(['failed', 'interrupted']).toContain(result.status);
      expect(dispatch).not.toHaveBeenCalled();
      expect(await containers(result.id)).toBe('');
      await setEnabled(true);
      expect((await workspaceExecution.run(command)).id).toBe(result.id);
      expect((await recordFor(command.runId))?.status).toBe(result.status);
      expect(dispatch).not.toHaveBeenCalled();
      const fresh = await workspaceExecution.run(input("console.log('restored')"));
      expect(fresh).toMatchObject({
        status: 'completed',
        result: { exitCode: 0, canceled: false }
      });
      expect(fresh.result!.stdout.text).toContain('restored');
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(await containers(fresh.id)).toBe('');
    });
    it('stops a running container after the project plugin stops and preserves its receipt without replay', async () => {
      const execution = host.runtime.context.workspaceExecution;
      const command = input("console.log('permission-test-running'); setInterval(() => {}, 1000)");
      const job = execution.run(command);
      void job.catch(() => {});
      let id: string | undefined;
      await expect
        .poll(
          async () => {
            id = (await recordFor(command.runId))?.id;
            if (!id) return '';
            const container = await containers(id);
            return container
              ? (await exec('docker', ['logs', container], { timeout: 5000 })).stdout
              : '';
          },
          { timeout: 10000, interval: 100 }
        )
        .toContain('permission-test-running');
      await setEnabled(false);
      const stopped = await job;
      expect(stopped).toMatchObject({
        id,
        status: 'interrupted',
        result: { canceled: true, timedOut: false, exitCode: null }
      });
      expect(await containers(stopped.id)).toBe('');
      expect(await readFile(join(repository, 'original.txt'), 'utf8')).toBe('original source');
      expect(await readdir(join(root, 'data', 'coding-snapshots'))).not.toContain(
        `run-${stopped.id}`
      );
      await setEnabled(true);
      const replay = await execution.run(command);
      expect(replay).toMatchObject({
        id: stopped.id,
        status: 'interrupted',
        result: { canceled: true }
      });
      expect(await containers(stopped.id)).toBe('');
      const fresh = await execution.run(input("console.log('new authorized command')"));
      expect(fresh).toMatchObject({
        status: 'completed',
        result: { exitCode: 0, canceled: false }
      });
      expect(await containers(fresh.id)).toBe('');
    });
  }
);
