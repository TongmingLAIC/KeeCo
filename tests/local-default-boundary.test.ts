import Fastify from 'fastify';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { registerLocalHostAuth } from '../apps/api/src/local-host-auth.js';
import {
  registerManagedAuthMode,
  assertRuntimeIdentityStorage
} from '../apps/api/src/runtime-identity.js';
import { openTestLocalOwner } from './helpers/local-owner.js';

describe('composition-owned identity startup boundary', () => {
  it('requires persistent identity storage at the Web runtime entrypoint', () => {
    expect(() => assertRuntimeIdentityStorage(null)).toThrow('需要持久身份存储');
    expect(() => assertRuntimeIdentityStorage({})).not.toThrow();
  });

  it('rejects unsafe local origins and cross-origin requests without creating accounts', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-owner-origin-'));
    const db = await SqliteDatabase.open(join(root, 'owner.sqlite'));
    const owners = await openTestLocalOwner(db);
    const cookie = { name: 'isolated_origin', secure: false };
    try {
      for (const origin of [
        'https://cloud.example.test',
        'http://127.0.0.1/proxy',
        'http://user@127.0.0.1'
      ]) {
        const unsafe = Fastify();
        try {
          expect(() =>
            registerLocalHostAuth(unsafe, { host: '127.0.0.1', origin, owners, cookie })
          ).toThrow();
        } finally {
          await unsafe.close();
        }
      }
      const app = Fastify();
      try {
        registerLocalHostAuth(app, {
          host: '127.0.0.1',
          origin: 'http://127.0.0.1:4310',
          additionalOrigins: ['http://127.0.0.1:8080', 'http://localhost:8080'],
          owners,
          cookie
        });
        app.get('/probe', async () => ({ ok: true }));
        for (const host of ['127.0.0.1:8080', 'localhost:8080'])
          expect(
            (await app.inject({ url: '/probe', headers: { host, origin: `http://${host}` } }))
              .statusCode
          ).toBe(200);
        for (const headers of [
          { host: '127.0.0.1:8080', origin: 'https://external.example' },
          { host: '127.0.0.1:8080', origin: 'http://127.0.0.1:4310' },
          { host: '127.0.0.1:8081' },
          { host: '127.0.0.1:8080', 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'cors' },
          { host: '127.0.0.1:8080', 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' },
          { host: '127.0.0.1:8080', 'x-forwarded-for': '203.0.113.1' }
        ])
          expect((await app.inject({ url: '/probe', headers })).statusCode).toBe(403);
        expect(
          (
            await app.inject({
              url: '/probe',
              remoteAddress: '203.0.113.1',
              headers: { host: '127.0.0.1:8080' }
            })
          ).statusCode
        ).toBe(403);
        expect((await db.query('SELECT COUNT(*) AS n FROM identity_accounts')).rows[0]?.n).toBe(0);
      } finally {
        await app.close();
      }
    } finally {
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps Web managed and exposes no anonymous account bootstrap', async () => {
    const app = Fastify();
    try {
      registerManagedAuthMode(app);
      expect((await app.inject({ url: '/api/public/v1/auth-mode' })).json()).toEqual({
        mode: 'managed'
      });
      for (const url of ['/api/v1/auth/local-default', '/api/v1/auth/local-host']) {
        const response = await app.inject({
          method: 'POST',
          url,
          payload: {},
          headers: { host: '127.0.0.1', origin: 'http://127.0.0.1', 'x-keeco-local-bootstrap': '1' }
        });
        expect(response.statusCode).toBe(404);
        expect(response.headers['set-cookie']).toBeUndefined();
      }
    } finally {
      await app.close();
    }
  });
});
