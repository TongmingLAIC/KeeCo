import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { accountWorld } from './helpers/account-world.js';
import { buildApp } from '../apps/api/src/app.js';

/** Standard package routes mount only when their database authority exists. */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const ENDPOINTS = [
  { method: 'GET', url: '/api/v1/standard-plugins/runtime-capabilities' },
  { method: 'POST', url: '/api/v1/standard-plugins/imports' },
  { method: 'POST', url: '/api/v1/standard-plugins/installations' },
  { method: 'GET', url: '/api/v1/standard-plugins/installations/inst-1' },
  { method: 'POST', url: '/api/v1/standard-plugins/installations/inst-1/enable' }
] as const;

describe('standard plugin wiring without a database', () => {
  it('leaves the surface unregistered (honest 404)', async () => {
    const built = await buildApp(configSchema.parse({ logging: { level: 'silent' } }));
    cleanup.push(() => built.app.close());
    for (const endpoint of ENDPOINTS) {
      const response = await built.app.inject({ method: endpoint.method, url: endpoint.url });
      expect(response.statusCode).toBe(404);
    }
  });
});

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

describePg('standard plugin wiring with a database', () => {
  it('registers the surface but requires authentication', async () => {
    const { app } = await accountWorld(cleanup, 'standard_surface');
    for (const endpoint of ENDPOINTS) {
      const response = await app.inject({ method: endpoint.method, url: endpoint.url });
      expect(response.statusCode).toBe(401);
    }
  });
});
