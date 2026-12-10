import { isolatedHostKey } from './helpers/isolated-host-key.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import type { PersonalLocalRuntime } from '../apps/api/src/local-entry.js';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

describe('personal-local identity claim view (§9.7)', () => {
  const directories: string[] = [];
  const runtimes: PersonalLocalRuntime[] = [];

  /**
   * One fresh host root per test. The SQLite owner is single-writer per data
   * root by design: two live runtimes over the SAME file make the second
   * composition fail `Plugin @keeco/storage-sqlite is not active`, which is
   * a test-isolation defect, not a product behaviour. Every sibling entry
   * test gives each runtime its own root for the same reason.
   */
  const newHostRoot = async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-claim-view-'));
    directories.push(directory);
    await writeFile(
      join(directory, 'local.yaml'),
      [
        'logging:',
        '  level: silent',
        'identity:',
        '  mode: local-default',
        '  localOrigin: http://127.0.0.1',
        '  cookieName: isolated_personal_local_identity_claim_view',
        'personal:',
        `  dataRoot: ${join(directory, 'data')}`,
        'artifacts:',
        `  directory: ${join(directory, 'attachments')}`,
        ''
      ].join('\n'),
      'utf8'
    );
    return join(directory, 'local.yaml');
  };

  afterAll(async () => {
    for (const runtime of runtimes) await runtime.close().catch(() => undefined);
    for (const directory of directories) await rm(directory, { recursive: true, force: true });
  });

  it('never renders a view for an anonymous caller', async () => {
    const config = await loadConfig(await newHostRoot());
    const runtime = await startPersonalLocal(config, { hostKey: isolatedHostKey() });
    runtimes.push(runtime);
    // The local-default boundary requires the configured origin's host; the
    // same header every sibling in-process entry test presents.
    const response = await runtime.app.inject({
      method: 'GET',
      url: '/api/v1/connections/identity-claim',
      headers: { host: '127.0.0.1' }
    });
    expect(response.statusCode).toBe(401);
    // No partial view leaks in the error body either.
    expect(response.json().state).toBeUndefined();
  });

  it('keeps the legacy account claim route unavailable to an authenticated local owner', async () => {
    const config = await loadConfig(await newHostRoot());
    const runtime = await startPersonalLocal(config, { hostKey: isolatedHostKey() });
    runtimes.push(runtime);
    const bootstrap = await runtime.owners.bootstrap({
      ip: '127.0.0.1',
      userAgent: 'claim-view-test'
    });
    const response = await runtime.app.inject({
      method: 'GET',
      url: '/api/v1/connections/identity-claim',
      headers: {
        host: '127.0.0.1',
        cookie: `isolated_personal_local_identity_claim_view=${bootstrap.token}`
      }
    });
    expect(response.statusCode).toBe(404);
    expect(response.json().error.code).toBe('NOT_FOUND');
    expect(response.json()).not.toHaveProperty('localDefaultId');
  });
});
