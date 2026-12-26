import { hostPluginBinding, setHostPluginEnabled } from './helpers/host-plugin.js';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

it.each([
  {
    key: 'projects',
    endpoint: '/api/v1/projects',
    count: 7,
    extra: { description: '' }
  },
  {
    key: 'directory',
    endpoint: '/api/v1/personal-contacts',
    count: 4,
    extra: {}
  }
])(
  'prepares $key and enforces the installed plugin state after restart',
  async ({ key: domain, endpoint, count, extra }) => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-projects-store-'));
    const key = randomBytes(32);
    const config = configSchema.parse({
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1',
        cookieName: 'isolated_projects_store'
      },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'silent' }
    });
    const options = {
      admissionRuns: true,
      userTerminalHome: join(root, 'home'),
      hostKey: {
        id: 'isolated',
        state: async () => 'available' as const,
        current: async () => ({ keyId: 'isolated', key }),
        historical: async () => null,
        close: async () => {}
      }
    };
    let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
    try {
      host = await startPersonalLocal(config, options);
      const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
      const headers = {
        host: '127.0.0.1',
        origin: 'http://127.0.0.1',
        cookie: `isolated_projects_store=${boot.token}`
      };
      const get = (url: string) => host!.app.inject({ url, headers });
      const post = (url: string, payload: object) =>
        host!.app.inject({ method: 'POST', url, headers, payload });
      if (domain === 'directory') {
        expect((await get(endpoint)).statusCode).toBe(404);
        expect(
          host!.runtime.composition
            .snapshot()
            .some((row) => row.name === '@keeco/plugins/directory')
        ).toBe(false);
        return;
      }
      const component = await hostPluginBinding(host, domain);
      const path = `/api/v1/plugins/installations/${component.installationId}/permissions`;
      const initial = await get(path);
      expect(initial.statusCode, initial.body).toBe(200);
      expect(initial.json().capabilities.map((value: { id: string }) => value.id)).toHaveLength(
        count
      );
      const created = await post(endpoint, {
        commandKey: 'first',
        name: 'Personal project',
        ...extra
      });
      expect(created.statusCode, created.body).toBe(200);
      const projectUrl =
        domain === 'projects' ? endpoint + '/' + created.json().project.id : undefined;
      const checkOriginal = async (allowed: boolean) => {
        if (!projectUrl) return;
        const detail = await get(projectUrl);
        const entry = await get(projectUrl + '/files/entry?path=original.txt');
        expect(detail.statusCode, detail.body).toBe(allowed ? 200 : 409);
        expect(entry.statusCode, entry.body).toBe(allowed ? 200 : 409);
        if (allowed) {
          expect(detail.body).toContain('Personal project');
          expect(entry.body).toContain('Desktop original file');
        }
      };
      if (projectUrl) {
        const saved = await post(projectUrl + '/files/write', {
          path: 'original.txt',
          content: 'Desktop original file',
          expectedVersion: 0
        });
        expect(saved.statusCode, saved.body).toBe(200);
        await checkOriginal(true);
      }
      await setHostPluginEnabled(host, component.installationId, false);
      expect(
        (await post(endpoint, { commandKey: 'denied', name: 'Denied', ...extra })).statusCode
      ).toBe(409);
      const denied = await get(endpoint);
      expect(denied.statusCode, denied.body).toBe(409);
      expect(denied.body).not.toContain('Personal project');
      await checkOriginal(false);
      await host.close();
      host = await startPersonalLocal(config, options);
      await expect.poll(async () => (await get(endpoint)).statusCode).toBe(409);
      await checkOriginal(false);
      await setHostPluginEnabled(host, component.installationId, true);
      await checkOriginal(true);
      await expect.poll(async () => (await get(endpoint)).statusCode).toBe(200);
      expect((await get(endpoint)).body).toContain('Personal project');
    } finally {
      await host?.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  60000
);
