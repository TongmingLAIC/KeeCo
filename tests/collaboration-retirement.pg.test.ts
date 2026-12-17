import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool, databaseStatus, migrate } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { pgProjects } from '@keeco/session';
import { allowedSessionApplication } from './helpers/session-application.js';

import { registerWorkspaceSearchRoutes } from '../apps/api/src/workspace-search.js';
import {
  dropTestSchema,
  migrateTestSchema,
  testDatabaseConfigPath as configPath
} from './helpers/bounded-test-database.js';

const describePg = existsSync(configPath) ? describe : describe.skip;

describePg('physical retirement of the Collaboration aggregate', () => {
  const schema = `retirement_${randomBytes(8).toString('hex')}`;
  const id = newEntityId();
  const messageId = newEntityId();
  let pool: Pool;
  beforeAll(async () => {
    const config = await loadConfig(configPath);
    if (!config.database) throw new Error('Missing test database');
    pool = createPool({ ...config.database, schema }, () => {});
    await migrate(pool, resolve('migrations'), schema, { throughVersion: '0163' });
    await pool.query(
      `INSERT INTO collaborations
      (id,tenant_id,workspace_id,kind,purpose,title,created_at,updated_at)
      VALUES ($1,'tenant-a','workspace','conversation','general','历史会话',now(),now())`,
      [id]
    );
    await pool.query(
      `INSERT INTO collaboration_participants
      (id,collaboration_id,principal_type,principal_id,role,participant_scope,status,added_by,created_at,updated_at)
      VALUES ($1,$2,'human','owner','owner','collaboration','active','owner',now(),now())`,
      [newEntityId(), id]
    );
    await pool.query(
      `INSERT INTO collaboration_messages
      (id,collaboration_id,thread_id,seq,type,author_type,author_id,content,created_at)
      VALUES ($1,$2,'main',1,'text','human','owner','archive-secret',now())`,
      [messageId, id]
    );
    await migrateTestSchema(pool, schema);
  }, 60000);
  afterAll(async () => {
    if (!pool) return;
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  });

  it('removes every old business table and preserves history and source records', async () => {
    const tables =
      await pool.query(`SELECT tablename FROM pg_tables WHERE schemaname=current_schema()
      AND (tablename='collaborations' OR tablename LIKE 'collaboration_%')`);
    expect(tables.rows).toEqual([]);
    expect((await pool.query('SELECT title FROM sessions WHERE id=$1', [id])).rows[0]?.title).toBe(
      '历史会话'
    );
    expect(
      (
        await pool.query(
          `SELECT payload->>'text' AS text FROM session_events
      WHERE session_id=$1 AND source_event_id=$2`,
          [id, `history:message:${messageId}`]
        )
      ).rows[0]?.text
    ).toBe('archive-secret');
    expect(
      (
        await pool.query(
          `SELECT record->>'content' AS content,tenant_id FROM retired_product_records
      WHERE source_table='collaboration_messages' AND record->>'id'=$1`,
          [messageId]
        )
      ).rows
    ).toEqual([{ content: 'archive-secret', tenant_id: 'tenant-a' }]);
    expect(
      (
        await pool.query(`SELECT column_name FROM information_schema.columns
      WHERE table_schema=current_schema() AND table_name='session_matter_bindings' AND column_name='session_id'`)
      ).rowCount
    ).toBe(1);
    expect(
      (await pool.query("SELECT to_regclass('document_collaboration_states') AS name")).rows[0]
        ?.name
    ).toBe('document_collaboration_states');
    expect(await databaseStatus(pool, schema)).toBe('ready');
    // A repeated run reports problems by rejecting; it returns nothing.
    await expect(migrateTestSchema(pool, schema)).resolves.toBeUndefined();
  });

  it('prevents resurrection and archive mutation while permitting explicit account erasure', async () => {
    await expect(
      pool.query(
        `INSERT INTO session_aliases(tenant_id,source_kind,source_id,session_id)
      VALUES ('tenant-a','collaboration','new-handle',$1)`,
        [id]
      )
    ).rejects.toThrow('Retired product aliases');
    await expect(
      pool.query(
        `UPDATE session_aliases SET source_id='changed'
      WHERE tenant_id='tenant-a' AND source_kind='collaboration' AND source_id=$1`,
        [id]
      )
    ).rejects.toThrow('read-only');
    await expect(pool.query('DELETE FROM retired_product_records')).rejects.toThrow('read-only');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL keeco.purge='on'");
      expect(
        (await client.query("DELETE FROM retired_product_records WHERE tenant_id='tenant-a'"))
          .rowCount
      ).toBeGreaterThan(0);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  // Matter workflow writes are retired too. Preservation of its original Session
  // bindings and refusal of old commands are covered by the account/defaults
  // retirement integration test, which seeds records before migration 0255.

  it('searches Session history with current audience, membership and history grants', async () => {
    await pool.query(
      `INSERT INTO session_memberships
      (id,session_id,tenant_id,principal_type,principal_id,role,history_grant,history_from_input_seq,status)
      VALUES ($1,$2,'tenant-a','human','late','editor',false,10,'active')`,
      [newEntityId(), id]
    );
    await pool.query(
      `INSERT INTO session_events
      (session_id,seq,event_id,source_kind,source_id,source_event_id,actor_type,actor_id,type,audience,payload)
      VALUES ($1,100,'search-new','session',$1,'search-new','human','owner','input.accepted','members',
        '{"text":"recent-secret","sourceInputSeq":10}')`,
      [id]
    );
    let actor = { tenantId: 'tenant-a', userId: 'owner' };
    const app = Fastify();
    registerWorkspaceSearchRoutes(app, {
      pool,
      workspace: {
        projects: pgProjects(pool),
        workspaceId: 'workspace',
        policy: {
          forSession: () => allowedSessionApplication,
          withResourceAccess: (_proof, _actor, _domain, _required, read) => read()
        }
      },
      resolveActor: () => actor
    });
    const search = (query: string) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/search/query',
        payload: { query, category: 'sessions' }
      });
    try {
      const history = await search('archive-secret');
      expect(history.json().unavailable).toEqual([]);
      expect(history.json().items).toMatchObject([{ id, kind: 'session', href: `/session/${id}` }]);
      actor = { tenantId: 'tenant-a', userId: 'late' };
      expect((await search('archive-secret')).json().items).toEqual([]);
      expect((await search('recent-secret')).json().items).toHaveLength(1);
      await pool.query(
        "UPDATE session_memberships SET status='removed' WHERE session_id=$1 AND principal_id='late'",
        [id]
      );
      expect((await search('recent-secret')).json().items).toEqual([]);
      actor = { tenantId: 'tenant-b', userId: 'owner' };
      expect((await search('archive-secret')).json().items).toEqual([]);
    } finally {
      await app.close();
    }
  });
});
