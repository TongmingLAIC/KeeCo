import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { applyDomainMigrations } from '@keeco/storage/driver';
import { newEntityId } from '@keeco/ids';
import { openSqliteGenuiStore } from './helpers/local-stores.js';

it('persists surface revisions, claims and outcomes across reopen; fences conflicting actions and foreign tenants', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-genui-store-'));
  let db = await SqliteDatabase.open(join(root, 'test.sqlite'));
  try {
    let store = await openSqliteGenuiStore(db);
    const tenantId = newEntityId(),
      surfaceId = newEntityId(),
      sessionId = newEntityId();
    const now = new Date();
    const row = {
      surfaceId,
      tenantId,
      sessionId,
      schemaVersion: 1,
      rendererKey: 'default',
      dataRevision: 1,
      components: [{ component: 'text' as const, text: 'original' }],
      actions: [],
      now
    };
    await store.insertSurface(row);
    const claim = {
      tenantId,
      sessionId,
      surfaceId,
      actionToken: 'one-time-secret',
      actionKey: 'session.input',
      baseDataRevision: 1,
      draftParams: { text: 'execute once' },
      now
    };
    expect(
      await Promise.all([
        store.claimAction(claim),
        store.claimAction({ ...claim, actionToken: 'another' })
      ])
    ).toEqual(['claimed', 'conflict']);
    await db.close();
    db = await SqliteDatabase.open(join(root, 'test.sqlite'));
    store = await openSqliteGenuiStore(db);
    expect((await store.getSurface({ tenantId }, surfaceId))?.dataRevision).toBe(2);
    expect(await store.getActionIntent({ tenantId }, claim.actionToken)).toEqual(claim);
    expect(await store.getActionIntent({ tenantId: 'foreign' }, claim.actionToken)).toBeNull();
    expect(await store.claimAction({ ...claim, draftParams: { text: 'changed' } })).toBe(
      'rejected'
    );
    expect(await store.claimAction({ ...claim, tenantId: 'foreign' })).toBe('rejected');
    await expect(store.insertSurface({ ...row, sessionId: newEntityId() })).rejects.toThrow(
      'surface_identity_conflict'
    );
    const later = new Date(now.getTime() + 31_000);
    expect(await store.claimPendingActions(later, 10)).toHaveLength(1);
    expect(await store.claimPendingActions(later, 10)).toEqual([]);
    const receipt = { ...claim, outcome: 'accepted' as const, inputRef: 'durable-input' };
    expect(await store.recordExecution(receipt)).toBe('inserted');
    expect(await store.recordExecution(receipt)).toBe('exists');
    expect(await store.getExecution({ tenantId }, claim.actionToken)).toEqual({
      outcome: 'accepted',
      inputRef: 'durable-input'
    });
    await store.markActionProjected({ tenantId }, claim.actionToken, later);
    expect(await store.claimPendingActions(new Date(later.getTime() + 31_000), 10)).toEqual([]);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('keeps surfaces and action intents recorded as JSON facts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-genui-legacy-'));
  const path = join(root, 'test.sqlite');
  let db = await SqliteDatabase.open(path);
  try {
    await applyDomainMigrations(db, 'genui', [
      {
        version: 1,
        statements: [
          {
            sql: 'CREATE TABLE session_surfaces(surface_id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,session_id TEXT NOT NULL,data_revision INTEGER NOT NULL,facts TEXT NOT NULL)'
          },
          {
            sql: 'CREATE TABLE surface_action_executions(action_token TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,session_id TEXT NOT NULL,surface_id TEXT NOT NULL,fingerprint TEXT,intent TEXT,outcome TEXT NOT NULL,input_ref TEXT,executed_at INTEGER NOT NULL,projected_at INTEGER)'
          },
          { sql: 'CREATE INDEX genui_pending_actions ON surface_action_executions(executed_at)' }
        ]
      },
      {
        version: 2,
        statements: [
          {
            sql: "CREATE INDEX IF NOT EXISTS genui_pending_unprojected_actions_idx ON surface_action_executions(executed_at, action_token) WHERE (outcome='pending' OR projected_at IS NULL) AND intent IS NOT NULL"
          }
        ]
      }
    ]);
    const tenantId = newEntityId(),
      surfaceId = newEntityId(),
      sessionId = newEntityId();
    const surface = {
      surfaceId,
      sessionId,
      schemaVersion: 1,
      rendererKey: 'default',
      dataRevision: 2,
      components: [{ component: 'text', text: 'original' }],
      sourceCallId: 'call-1',
      sourceInputSeq: 3,
      audience: 'members',
      actions: [{ actionKey: 'session.input', actionToken: 'token', expiresAt: 'later' }]
    };
    await db.query('INSERT INTO session_surfaces VALUES(?,?,?,?,?)', [
      surfaceId,
      tenantId,
      sessionId,
      2,
      JSON.stringify(surface)
    ]);
    const now = new Date('2026-01-01T00:00:00.123Z');
    const claim = {
      tenantId,
      sessionId,
      surfaceId,
      actionToken: 'pending-token',
      actionKey: 'session.input',
      baseDataRevision: 1,
      draftParams: { text: 'execute once' },
      now
    };
    await db.query(
      "INSERT INTO surface_action_executions VALUES(?,?,?,?,?,?,'pending',NULL,?,NULL)",
      [
        claim.actionToken,
        tenantId,
        sessionId,
        surfaceId,
        'fingerprint',
        JSON.stringify(claim),
        now.getTime()
      ]
    );
    await db.query(
      "INSERT INTO surface_action_executions(action_token,tenant_id,session_id,surface_id,outcome,input_ref,executed_at) VALUES(?,?,?,?,'rejected',NULL,?)",
      ['recorded-token', tenantId, sessionId, surfaceId, now.getTime()]
    );
    for (const _open of ['upgraded', 'reopened']) {
      const store = await openSqliteGenuiStore(db);
      expect(await store.getSurface({ tenantId }, surfaceId)).toEqual(surface);
      expect(await store.surfaceIdFor({ tenantId }, sessionId, 'call-1')).toBe(surfaceId);
      expect(await store.getActionIntent({ tenantId }, claim.actionToken)).toEqual(claim);
      expect(await store.getActionIntent({ tenantId }, 'recorded-token')).toBeNull();
      expect(await store.getExecution({ tenantId }, 'recorded-token')).toEqual({
        outcome: 'rejected'
      });
      expect(await store.claimAction(claim)).toBe('claimed');
      await db.close();
      db = await SqliteDatabase.open(path);
    }
    const store = await openSqliteGenuiStore(db);
    expect(
      (await store.claimPendingActions(new Date(now.getTime() + 31_000), 10)).map(
        (intent) => intent.actionToken
      )
    ).toEqual([claim.actionToken]);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
