import { consoleFixture } from './helpers/console-plugins.js';
import { managementCookie } from './helpers/account-world.js';
import { existsSync } from 'node:fs';
import { randomBytes, createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, expect } from 'vitest';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import {
  IdentityService,
  SqlIdentityStore,
  AccountIdentityService,
  LoginThrottle
} from '@keeco/identity';

import { buildApp } from '../apps/api/src/app.js';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

it.skipIf(!existsSync('.local/test-database.yaml'))(
  'assembled cookie-authenticated platform consumes Hub through the protected session surface',
  async () => {
    const file = await loadConfig('.local/test-database.yaml');
    if (!file.database) throw new Error('Test database unavailable');
    const schema = `hub_wiring_${randomBytes(8).toString('hex')}`;
    const database = { ...file.database, schema };
    const connection = new URL(database.connectionString);
    connection.searchParams.set('options', `-c search_path=${schema} -c transaction_timeout=30s`);
    database.connectionString = connection.toString();
    const setup = createPool(database, () => {});
    const cache = await mkdtemp(join(tmpdir(), 'hub-wiring-'));
    const payload = {
      models: [],
      protocols: [],
      providers: [],
      schemaVersion: 'community.model-hub/v1'
    };
    const catalog = {
      ...payload,
      revision: createHash('sha256').update(JSON.stringify(payload)).digest('hex')
    };
    const headers: unknown[] = [];
    const upstream = createServer((req, res) => {
      headers.push(req.headers.authorization, req.headers.cookie);
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({ catalog, meta: { state: 'live', checkedAt: new Date().toISOString() } })
      );
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    let app: Awaited<ReturnType<typeof buildApp>> | undefined;
    try {
      await migrateTestSchema(setup, schema);
      const store = new SqlIdentityStore(postgresEngine(setup, { detached: true }));
      const accounts = new AccountIdentityService(setup, {
        sessionTtlMs: 3_600_000,
        rememberMeTtlMs: 86_400_000,
        throttle: new LoginThrottle({ maxAttempts: 5, lockoutMs: 900_000 })
      });
      const identity = new IdentityService({
        store,
        tenantId: 'local'
      });
      await identity.createUser({
        email: 'hub-test@example.com',
        displayName: 'Hub test',
        password: 'hub-test-password-1',
        roles: ['tenant_admin']
      });
      const port = (upstream.address() as { port: number }).port;
      const config = configSchema.parse({
        consolePlugins: (await consoleFixture(cache)).config,
        database,
        logging: { level: 'silent' },
        modelHub: {
          origin: `http://127.0.0.1:${port}`,
          publicUrl: 'http://community.test/hub/models',
          cacheFile: join(cache, 'catalog.json')
        }
      });
      app = await buildApp(config, { identity });
      const login = await accounts.login({
        email: 'hub-test@example.com',
        password: 'hub-test-password-1',
        ip: null,
        userAgent: null
      });
      if (!login) throw new Error('Fixture login failed');
      const useCookie = `${config.identity.cookieName}=${login.token}`;
      const cookie = await managementCookie(app.app, useCookie, 'hub-test-password-1', 'local');
      for (const url of [
        '/api/v1/model-hub',
        '/api/v1/model-specs',
        '/api/center/v1/model-specs',
        '/api/self/v1/maas/model-specs'
      ]) {
        expect((await app.app.inject({ url })).statusCode).toBe(401);
        const response = await app.app.inject({
          url,
          headers: url.startsWith('/api/self/')
            ? { cookie: useCookie }
            : { cookie, 'x-keeco-credential-audience': 'management' }
        });
        expect(response.statusCode, response.body).toBe(200);
        expect(response.json().meta.revision).toBe(catalog.revision);
      }
      expect(headers.every((value) => value === undefined)).toBe(true);
    } finally {
      await app?.app.close();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      try {
        await dropTestSchema(setup, schema);
      } finally {
        await setup.end();
      }
      await rm(cache, { recursive: true, force: true });
    }
  },
  60000
);
