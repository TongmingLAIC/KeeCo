import { itWithExternalScanner as it } from './helpers/real-external-scanner.js';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect } from 'vitest';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

import { externalPackage } from './helpers/app-store-external.js';

it('retains private bytes, scans real engines and publishes a skill through the local root; replay survives restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-external-root-'));
  const key = randomBytes(32);
  const config = configSchema.parse({
    server: { host: '127.0.0.1', port: 4310 },
    identity: {
      mode: 'local-default',
      localOrigin: 'http://127.0.0.1',
      cookieName: 'isolated_external_store'
    },
    personal: { dataRoot: join(root, 'data') },
    artifacts: { directory: join(root, 'attachments') },
    logging: { level: 'silent' },
    appStoreScanner: {
      toolDirectory: resolve('.local/app-store-scanner/tools'),
      tempDirectory: root
    }
  });
  const options = {
    admissionRuns: true,
    userTerminalHome: join(root, 'terminal'),
    hostKey: {
      id: 'isolated-external-store',
      state: async () => 'available' as const,
      current: async () => ({ keyId: 'isolated', key }),
      historical: async () => null,
      close: async () => {}
    }
  };
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  try {
    host = await startPersonalLocal(config, options);
    const headers = { host: '127.0.0.1', origin: 'http://127.0.0.1' };
    const boot = await host.app.inject({
      method: 'POST',
      url: '/api/v1/auth/local-host',
      headers: {
        ...headers,
        'x-keeco-local-bootstrap': '1',
        'x-keeco-local-proof': host.issueLocalBootstrapProof()
      }
    });
    expect(boot.statusCode, boot.body).toBe(200);
    const authorized = { ...headers, cookie: String(boot.headers['set-cookie']).split(';')[0]! };
    const response = await host.app.inject({
      method: 'POST',
      url: '/api/v1/plugin-resources/external-publications',
      headers: authorized,
      payload: externalPackage()
    });
    expect(response.statusCode, response.body).toBe(202);
    expect(response.json().retainedFiles).toBe(2);
    const id = response.json().id;
    let done = response.json();
    for (let i = 0; i < 300 && done.status !== 'published' && done.status !== 'blocked'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const current = await host.app.inject({
        method: 'GET',
        url: '/api/v1/plugin-resources/external-publications/' + id,
        headers: authorized
      });
      expect(current.statusCode, current.body).toBe(200);
      done = current.json();
    }
    expect(done.status, JSON.stringify(done)).toBe('published');
    expect(done.scan.status).toBe('passed');
    expect(done.visibility).toBe('owner');
    await host.close();
    host = await startPersonalLocal(config, options);
    const replay = await host.app.inject({
      method: 'POST',
      url: '/api/v1/plugin-resources/external-publications',
      headers: authorized,
      payload: externalPackage()
    });
    expect(replay.statusCode, replay.body).toBe(202);
    expect(replay.json()).toEqual(done);
    const forged = await host.app.inject({
      method: 'POST',
      url: '/api/v1/plugin-resources/external-publications',
      headers: authorized,
      payload: { ...externalPackage(), scan: { status: 'passed' } }
    });
    expect(forged.statusCode).toBe(400);
  } finally {
    await host?.close();
    await rm(root, { recursive: true, force: true });
  }
}, 60000);
