import { isolatedHostKey } from './helpers/isolated-host-key.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import type { SqliteDatabase } from '@keeco/storage/local';
import type { PersonalLocalRuntime } from '../apps/api/src/local-entry.js';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

describe('data: personal-local session ceiling (E-CEIL wiring)', () => {
  let directory: string;
  let runtime: PersonalLocalRuntime;
  let database: SqliteDatabase;
  let token: string;
  let tenantId: string;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-session-ceiling-'));
    await writeFile(
      join(directory, 'local.yaml'),
      [
        'logging:',
        '  level: silent',
        'identity:',
        '  mode: local-default',
        '  localOrigin: http://127.0.0.1',
        '  cookieName: isolated_personal_local_session_ceiling',
        'personal:',
        `  dataRoot: ${join(directory, 'data')}`,
        'artifacts:',
        `  directory: ${join(directory, 'attachments')}`,
        ''
      ].join('\n'),
      'utf8'
    );
    const config = await loadConfig(join(directory, 'local.yaml'));
    runtime = await startPersonalLocal(config, { hostKey: isolatedHostKey() });
    const bootstrap = await runtime.owners.bootstrap({
      ip: '127.0.0.1',
      userAgent: 'session-ceiling-test'
    });
    token = bootstrap.token;
    tenantId = bootstrap.owner.tenantId;
    database = runtime.runtime.context.sqliteDatabase;
  });

  afterAll(async () => {
    await runtime?.close().catch(() => undefined);
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  const auth = () => ({
    host: '127.0.0.1',
    origin: 'http://127.0.0.1',
    cookie: `isolated_personal_local_session_ceiling=${token}`
  });

  it('serves the session surface from typed ceiling facts for the active local owner', async () => {
    const list = await runtime.app.inject({
      method: 'GET',
      url: '/api/v1/sessions',
      headers: auth()
    });
    expect(list.statusCode).toBe(200);
  });

  it('registers the shared search route on the SQLite host', async () => {
    const response = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/search/query',
      headers: auth(),
      payload: { query: '', category: 'sessions' }
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      items: [],
      unavailable: [],
      hasMore: false,
      categories: ['capabilities', 'sessions', 'projects', 'matters', 'other']
    });
  });

  it('refuses session and runtime requests while the owner scope is inactive', async () => {
    await database.query("UPDATE identity_tenants SET status='disabled' WHERE id=?", [tenantId]);
    try {
      for (const url of ['/api/v1/sessions', '/api/v1/system/local-runtime']) {
        const response = await runtime.app.inject({ url, headers: auth() });
        expect(response.statusCode).toBe(403);
        expect(response.json().error.code).toBe('local_owner_inactive');
      }
    } finally {
      await database.query("UPDATE identity_tenants SET status='active' WHERE id=?", [tenantId]);
    }
  });

  it('leaves the delegation route unmounted on a host without a run ledger', async () => {
    const delegated = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/delegation-orders',
      headers: auth(),
      payload: {}
    });
    expect(delegated.statusCode).toBe(404);
  });

  it('answers an unauthenticated 401 after owner session revocation', async () => {
    await database.query('UPDATE host_access_sessions SET revoked_at=CURRENT_TIMESTAMP');
    const refused = await runtime.app.inject({
      method: 'GET',
      url: '/api/v1/sessions',
      headers: auth()
    });
    expect(refused.statusCode).toBe(401);
    expect(refused.json().error.code).toBe('AUTHENTICATION_REQUIRED');
  });
});
