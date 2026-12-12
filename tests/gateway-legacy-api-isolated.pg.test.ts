import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { randomBytes, createHash, createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadConfig, configSchema } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { buildApp } from '../apps/api/src/app.js';

const describePg = existsSync('.local/test-database.yaml') ? describe : describe.skip;
describePg('legacy application and Coding tokens in the assembled API', () => {
  it('keeps original tokens usable after migration and upgrade, then enforces revocation', async () => {
    const loaded = await loadConfig('.local/test-database.yaml');
    if (!loaded.database) throw Error('Test database required');
    const schema = `legacy_keys_${randomBytes(8).toString('hex')}`;
    const directory = mkdtempSync(resolve(tmpdir(), 'keeco-legacy-keys-'));
    const database = boundedTestDatabase(loaded.database, schema);
    const pool = createPool(database, () => {});
    const pepper = randomBytes(32).toString('base64');
    let api: Awaited<ReturnType<typeof buildApp>> | undefined;
    try {
      await migrateTestSchema(pool, schema);
      api = await buildApp(
        configSchema.parse({
          database,
          artifacts: { directory },
          identity: { cookieName: `keeco_${schema}` },
          logging: { level: 'silent' },
          secrets: { masterKey: randomBytes(32).toString('base64') },
          gateway: { legacyKeyPepper: pepper }
        })
      );
      const registered = await api.app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email: 'legacy-keys@example.test', password: 'Legacy-keys-isolated-123' }
      });
      expect(registered.statusCode, registered.body).toBe(201);
      const cookies = registered.headers['set-cookie'];
      const cookie = (Array.isArray(cookies) ? cookies[0] : cookies)!.split(';')[0]!;
      for (const purpose of ['general', 'coding_agent']) {
        for (const scheme of ['legacy-sha256-hex', 'legacy-hmac-sha256-b64']) {
          const created = await api.app.inject({
            method: 'POST',
            url: '/api/self/v1/gateway/api-keys',
            headers: { cookie },
            payload: { name: `${purpose}-${scheme}`, purpose }
          });
          expect(created.statusCode, created.body).toBe(201);
          const token = `sk-tl-${randomBytes(32).toString('base64url')}`;
          const digest =
            scheme === 'legacy-sha256-hex'
              ? createHash('sha256').update(token).digest('hex')
              : `v2:${createHmac('sha256', pepper).update(token).digest('base64').replace(/=+$/, '')}`;
          const { rows } = await pool.query(
            'UPDATE gateway_api_keys SET token_hash=$1,hash_scheme=$2 WHERE token_hash=$3 RETURNING id',
            [
              digest,
              scheme,
              `v2:${createHash('sha256').update(created.json().token).digest('base64url')}`
            ]
          );
          expect(rows).toHaveLength(1);
          for (let attempt = 0; attempt < 2; attempt++) {
            const authenticated = await api.app.inject({
              url: '/api/gateway/v1/models',
              headers: { authorization: `Bearer ${token}` }
            });
            expect(authenticated.statusCode, authenticated.body).toBe(200);
          }
          const upgraded = await pool.query(
            'SELECT hash_scheme FROM gateway_api_keys WHERE id=$1',
            [rows[0].id]
          );
          expect(upgraded.rows[0].hash_scheme).toBe('sha256-b64url');
          await pool.query(
            "UPDATE gateway_api_keys SET status='revoked',revoked_at=now() WHERE id=$1",
            [rows[0].id]
          );
          const revoked = await api.app.inject({
            url: '/api/gateway/v1/models',
            headers: { authorization: `Bearer ${token}` }
          });
          expect(revoked.statusCode).toBe(401);
        }
      }
    } finally {
      await api?.app.close();
      await dropTestSchema(pool, schema);
      await pool.end();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 60_000);
});
