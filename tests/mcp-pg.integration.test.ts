import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SqlMcpIntentStore } from '@keeco/protocol-mcp';
import { connection, invocation, runtime, httpFixture } from './fixtures/mcp-host/helpers.js';
// Written here, executed only by root in its exclusive PostgreSQL window.
const file = resolve('.local/test-database.yaml');
const describePg = existsSync(file) ? describe : describe.skip;
describePg('MCP candidate DDL and atomic PG intent claims', () => {
  let admin: Pool;
  let pool: Pool;
  let schema: string;
  let peer: Awaited<ReturnType<typeof httpFixture>>;
  beforeAll(async () => {
    const config = await loadConfig(file);
    if (!config.database) throw new Error('Explicit database configuration required');
    schema = `p25d_mcp_${randomBytes(8).toString('hex')}`;
    admin = createPool({ ...config.database, maxConnections: 2 }, () => undefined);
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = createPool({ ...config.database, schema, maxConnections: 8 }, () => undefined);
    for (const path of [
      'migrations/0048_protocol_mcp_intents.sql',
      'migrations/0480_mcp_intent_columns.sql'
    ])
      await pool.query(await readFile(resolve(path), 'utf8'));
    peer = await httpFixture();
  });
  afterAll(async () => {
    await peer?.close();
    await pool?.end();
    if (schema && admin) await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin?.end();
  });
  it('eight independently constructed stores make one wire attempt and preserve borrowed pool', async () => {
    const clients = Array.from({ length: 8 }, () =>
      runtime(connection(peer.url), {
        store: new SqlMcpIntentStore(postgresEngine(pool, { detached: true }))
      })
    );
    const input = {
      invocation,
      connectionId: 'connection',
      toolName: 'echo/a:b.c',
      arguments: { value: 'pg' }
    };
    try {
      const results = await Promise.all(clients.map((client) => client.call(input)));
      expect(results.filter((result) => !result.replay)).toHaveLength(1);
      expect(peer.calls).toHaveLength(1);
      expect((await clients[0]!.call(input)).record.state).toBe('succeeded');
      await expect(
        clients[0]!.call({ ...input, arguments: { value: 'different' } })
      ).rejects.toThrow('intent_conflict');
    } finally {
      await Promise.all(clients.map((client) => client.close()));
    }
    expect((await pool.query('SELECT current_schema() AS schema')).rows[0].schema).toBe(schema);
    expect(
      (await pool.query('SELECT count(*)::integer AS count FROM mcp_intents')).rows[0].count
    ).toBe(1);
  });
  it('candidate DDL rejects empty facts and mismatching immutable identity', async () => {
    await expect(
      pool.query(
        "INSERT INTO mcp_intents(id,identity,request_digest,facts) VALUES ('invalid','invalid','invalid','{}')"
      )
    ).rejects.toThrow();
    await expect(
      pool.query('UPDATE mcp_intents SET facts=facts || \'{"identity":"wrong"}\'')
    ).rejects.toThrow();
  });
  it('new runtime observes persisted uncertainty without resending and scopes subjects independently', async () => {
    const input = {
      invocation: { ...invocation, callId: 'pg-hang' },
      connectionId: 'connection',
      toolName: 'hang',
      arguments: {}
    };
    const before = peer.calls.length;
    const first = runtime(connection(peer.url), {
      store: new SqlMcpIntentStore(postgresEngine(pool, { detached: true })),
      limits: { timeoutMs: 150 }
    });
    expect((await first.call(input)).record.state).toBe('unknown');
    await first.close();
    const second = runtime(connection(peer.url), {
      store: new SqlMcpIntentStore(postgresEngine(pool, { detached: true }))
    });
    try {
      expect((await second.call(input)).record.state).toBe('unknown');
      expect(peer.calls.length - before).toBe(1);
      const scoped = {
        ...invocation,
        principal: { ...invocation.principal, subjectId: 'other-subject' }
      };
      expect(
        (
          await second.call({
            invocation: scoped,
            connectionId: 'connection',
            toolName: 'echo/a:b.c',
            arguments: { value: 'pg' }
          })
        ).record.state
      ).toBe('succeeded');
    } finally {
      await second.close();
    }
  });
});
