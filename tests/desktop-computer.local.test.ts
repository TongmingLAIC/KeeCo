import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema } from '@keeco/config';
import { expect, it } from 'vitest';
import {
  hostPluginBinding,
  setHostPluginEnabled,
  stopHostPluginDuring
} from './helpers/host-plugin.js';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { isolatedHostKey } from './helpers/isolated-host-key.js';

it.skipIf(process.platform !== 'darwin')(
  'revokes an in-flight app list and the attached desktop when the installed Mac plugin stops',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-computer-installation-'));
    const binaryPath = join(root, 'fixture.cjs');
    const source = `#!${process.execPath}
const fs = require('node:fs')
require('node:readline').createInterface({input:process.stdin}).on('line', async line => {
  const {tool} = JSON.parse(line)
  fs.appendFileSync(__dirname + '/calls', tool + '\\n')
  if (tool === 'list_apps') {
    while (!fs.existsSync(__dirname + '/resume')) await new Promise(resolve => setTimeout(resolve, 10))
  }
  const out = {
    check_permissions:{accessibility:true,screen_recording:true},
    list_apps:{apps:[{bundle_id:'test.fixture',name:'Private fixture'}]}
  }
  process.stdout.write(JSON.stringify(out[tool] ?? {}) + '\\n')
})
`;
    let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
    const resume = () => writeFileSync(join(root, 'resume'), '');
    try {
      await writeFile(binaryPath, source, { mode: 0o700 });
      const local = await startPersonalLocal(
        configSchema.parse({
          identity: {
            mode: 'local-default',
            localOrigin: 'http://127.0.0.1',
            cookieName: 'isolated_computer'
          },
          personal: { dataRoot: join(root, 'data') },
          artifacts: { directory: join(root, 'attachments') },
          logging: { level: 'silent' }
        }),
        {
          hostProfile: 'desktop',
          admissionRuns: true,
          userTerminalHome: join(root, 'home'),
          hostKey: {
            ...isolatedHostKey(),
            nativeComputer: async () => ({
              binaryPath,
              sha256: createHash('sha256').update(source).digest('hex'),
              controllerPid: process.pid
            })
          }
        }
      );
      host = local;
      const boot = await local.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
      const headers = {
        host: '127.0.0.1',
        origin: 'http://127.0.0.1',
        cookie: 'isolated_computer=' + boot.token
      };
      const base = '/api/v1/interactions/';
      const get = (path: string) => local.app.inject({ url: base + path, headers });
      const post = (path: string, payload: Record<string, unknown>) =>
        local.app.inject({ method: 'POST', url: base + path, headers, payload });
      const status = async () => (await get('computer-use/status')).json();
      const initial = await status();
      expect(initial).toMatchObject({
        composed: true,
        capabilities: { providerId: 'keeco-macos' }
      });
      const { installationId } = await hostPluginBinding(local, 'macos-computer');
      const grant = { enabled: true, revision: initial.setting.revision };
      for (const [options, code] of [
        [{ headers: { host: headers.host, origin: headers.origin } }, 401],
        [{ headers: { host: headers.host, cookie: headers.cookie } }, 403],
        [{ headers: { ...headers, origin: 'https://other.example' } }, 403],
        [{ headers: { ...headers, 'x-keeco-credential-audience': 'management' } }, 403],
        [{ headers: { ...headers, 'x-forwarded-for': '192.0.2.5' } }, 403],
        [{ headers, remoteAddress: '192.0.2.5' }, 403]
      ] as const) {
        const denied = await local.app.inject({
          method: 'POST',
          url: base + 'computer-use/enabled',
          payload: grant,
          ...options
        });
        expect(denied.statusCode, denied.body).toBe(code);
      }
      const permission = await post('computer-use/enabled', grant);
      expect(permission.statusCode, permission.body).toBe(200);
      const connect = () => post('resources', { kind: 'computer', desktop: true });
      const connected = await connect();
      expect(connected.statusCode, connected.body).toBe(201);
      const { resourceId } = connected.json();
      const claim = () => post(resourceId + '/controller-token', {});
      expect((await claim()).statusCode).toBe(200);

      const calls = () => readFile(join(root, 'calls'), 'utf8');
      const listing = get('computer-use/apps').then((response) => response);
      await expect.poll(calls, { timeout: 5000 }).toContain('list_apps');
      await stopHostPluginDuring(local, installationId, resume);
      const late = await listing;
      expect(late.statusCode, late.body).toBe(403);
      expect(late.body).not.toContain('Private fixture');
      await expect.poll(calls).toContain('detach_desktop');
      const stopped = await calls();
      expect(await status()).toMatchObject({
        composed: false,
        capabilities: null,
        setting: { enabled: true }
      });
      expect((await claim()).statusCode).toBe(403);
      expect((await connect()).statusCode).toBe(403);
      expect((await get('computer-use/apps')).statusCode).toBe(403);
      expect(await calls()).toBe(stopped);

      await setHostPluginEnabled(local, installationId, true);
      expect((await claim()).statusCode).toBe(403);
      const fresh = await connect();
      expect(fresh.statusCode, fresh.body).toBe(201);
      expect(fresh.json().resourceId).not.toBe(resourceId);
    } finally {
      resume();
      await host?.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  120_000
);
