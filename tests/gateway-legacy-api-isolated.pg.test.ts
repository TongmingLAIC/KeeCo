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
import { newEntityId } from '@keeco/ids';
import { createPool } from '@keeco/storage';
import { buildApp } from '../apps/api/src/app.js';

const describePg = existsSync('.local/test-database.yaml') ? describe : describe.skip;
describePg('model grants in the assembled API', () => {
  it('rejects purpose-only requests and unbound legacy credentials', async () => {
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
          expect(created.statusCode).toBe(400);
          const token = `sk-tl-${randomBytes(32).toString('base64url')}`;
          const digest =
            scheme === 'legacy-sha256-hex'
              ? createHash('sha256').update(token).digest('hex')
              : `v2:${createHmac('sha256', pepper).update(token).digest('base64').replace(/=+$/, '')}`;
          await pool.query(
            "INSERT INTO gateway_api_keys(id,tenant_id,name,token_preview,token_hash,hash_scheme) VALUES ($1,'tenant','test','masked',$2,$3)",
            [newEntityId(), digest, scheme]
          );
          const response = await api.app.inject({
            url: '/api/gateway/v1/models',
            headers: { authorization: 'Bearer ' + token }
          });
          expect(response.statusCode).toBe(401);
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
