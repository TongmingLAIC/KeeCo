import { boundedTestDatabase, migrateTestSchema } from './helpers/bounded-test-database.js';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { it, expect, vi } from 'vitest';
import { loadConfig, configSchema } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { decodeTraceArchiveAsync } from '@keeco/traces';
import { buildApp } from '../apps/api/dist/app.js';

it('the actual API timer archives multiple tenants through HTTP object storage and drains on close', async () => {
  const loaded = await loadConfig('.local/test-database.yaml');
  if (!loaded.database) throw new Error('Dedicated test database required');
  const schema = 'resource_tick_' + newEntityId().replaceAll('-', '');
  const directory = await mkdtemp(join(tmpdir(), 'keeco-resource-tick-'));
  const pool = createPool(boundedTestDatabase(loaded.database, schema), () => {});
  const objects = new Map<string, Buffer>();
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      if (request.method === 'PUT') {
        objects.set(request.url!, Buffer.concat(chunks));
        response.end();
      } else {
        const body = objects.get(request.url!);
        response.statusCode = body ? 200 : 404;
        response.end(body);
      }
    });
  });
  let api: Awaited<ReturnType<typeof buildApp>> | undefined;
  let tick: (() => void) | undefined;
  const original = globalThis.setInterval;
  const interval = vi.spyOn(globalThis, 'setInterval').mockImplementation(((
    callback: () => void,
    ms: number,
    ...args: unknown[]
  ) => {
    if (ms === 300_000 && String(callback).includes('archiveDueTraceTenants'))
      tick = () => callback(...(args as []));
    return original(callback, ms, ...args);
  }) as typeof setInterval);
  try {
    await migrateTestSchema(pool, schema);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing fixture address');
    api = await buildApp(
      configSchema.parse({
        database: boundedTestDatabase(loaded.database, schema),
        artifacts: { directory },
        identity: { cookieName: 'keeco_' + schema },
        logging: { level: 'silent' },
        secrets: { masterKey: randomBytes(32).toString('base64') },
        traces: {
          archiveIntervalMinutes: 5,
          hotRetentionDays: 7,
          archive: {
            endpoint: `http://127.0.0.1:${address.port}`,
            bucket: 'isolated',
            region: 'us-east-1',
            accessKeyId: 'fixture',
            secretAccessKey: 'fixture-only',
            forcePathStyle: true
          }
        }
      })
    );
    const ids = [newEntityId(), newEntityId()];
    for (const id of ids)
      await pool.query(
        `INSERT INTO request_traces(request_id,tenant_id,user_id,status,total_tokens,completed_at)
      VALUES($1,$2,$3,'succeeded',10,now()-interval '30 days')`,
        [id, newEntityId(), newEntityId()]
      );
    expect(tick).toBeTypeOf('function');
    tick!();
    await api.app.close();
    api = undefined;
    expect(
      (await pool.query('SELECT request_id FROM trace_archive_ledger')).rows
        .map((row) => row.request_id)
        .sort()
    ).toEqual(ids.sort());
    expect((await pool.query('SELECT request_id FROM request_traces')).rows).toEqual([]);
    const restored = await Promise.all(
      [...objects.values()].map((bytes) => decodeTraceArchiveAsync<{ request_id: string }>(bytes))
    );
    expect(restored.map((row) => row.request_id).sort()).toEqual(ids.sort());
  } finally {
    interval.mockRestore();
    await api?.app.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      await pool.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
    } finally {
      await pool.end();
    }
    await rm(directory, { recursive: true, force: true });
  }
}, 120_000);
