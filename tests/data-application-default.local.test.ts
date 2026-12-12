import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

it('browsing data tools writes neither implicit permissions nor a legacy installation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-data-default-'));
  const key = randomBytes(32);
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  try {
    host = await startPersonalLocal(
      configSchema.parse({
        identity: {
          mode: 'local-default',
          localOrigin: 'http://127.0.0.1',
          cookieName: 'isolated_data_default'
        },
        personal: { dataRoot: join(root, 'data') },
        artifacts: { directory: join(root, 'attachments') },
        logging: { level: 'silent' }
      }),
      {
        admissionRuns: true,
        userTerminalHome: join(root, 'home'),
        hostKey: {
          id: 'isolated-data',
          state: async () => 'available',
          current: async () => ({ keyId: 'isolated-data', key }),
          historical: async () => null,
          close: async () => {}
        }
      }
    );
    const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated-data' });
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: `isolated_data_default=${boot.token}`
    };
    const response = await host.app.inject({ url: '/api/v1/session-plugins', headers });
    expect(response.statusCode, response.body).toBe(200);
    const db = host.runtime.context.sqliteDatabase;
    const decisions = await db.query(
      "SELECT capability,mode FROM account_capability_settings WHERE capability LIKE 'data.%'"
    );
    expect(decisions.rows).toEqual([]);
    const events = await db.query(
      "SELECT capability FROM account_capability_setting_events WHERE capability LIKE 'data.%'"
    );
    expect(events.rows).toEqual([]);
    const packages = await db.query(
      "SELECT id FROM plugin_packages WHERE package_key = 'keeco-data' OR json_extract(manifest, '$.name') = 'keeco-data'"
    );
    expect(packages.rows).toEqual([]);
    const retired = await host.app.inject({
      method: 'POST',
      url: '/api/v1/session-plugins/lifecycle',
      headers,
      payload: { packageKey: 'keeco-data', action: 'install', controlVersion: null }
    });
    expect(retired.statusCode, retired.body).toBe(404);
  } finally {
    await host?.close();
    await rm(root, { recursive: true, force: true });
  }
});
