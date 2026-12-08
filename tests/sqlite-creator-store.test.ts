import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { creatorDigest, type CreatorJob } from '@keeco/creator-runtime';
import { openSqliteCreatorStore } from '../apps/api/src/local-creator-store.js';
it('keeps Creator checkpoints, cancellation and resumption under the same SQLite owner across services and restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-creator-store-'));
  let db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  try {
    const first = (await openSqliteCreatorStore(db)).jobs,
      second = (await openSqliteCreatorStore(db)).jobs;
    const actor = { tenantId: newEntityId(), userId: newEntityId(), sessionId: newEntityId() };
    const job: CreatorJob = {
      ...actor,
      id: newEntityId(),
      requestKey: 'create',
      requestDigest: creatorDigest('create'),
      capability: 'skill.create',
      command: 'skill-creator',
      input: {},
      generation: 1,
      version: 0,
      state: 'draft',
      pins: {},
      usedCapabilities: [],
      artifacts: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    await first.create(job);
    expect((await second.create({ ...job, id: newEntityId() })).id).toBe(job.id);
    await expect(
      second.create({ ...job, requestDigest: creatorDigest('different') })
    ).rejects.toThrow('creator_request_conflict');
    await Promise.all(
      [first, second].map((store) =>
        store.locked(actor, job.id, async (current, checkpoint) => {
          current.version += 1;
          await checkpoint();
        })
      )
    );
    expect((await first.get(actor, job.id))?.version).toBe(2);
    await expect(
      first.locked(actor, job.id, async (current, checkpoint) => {
        current.state = 'testing';
        await checkpoint();
        throw new Error('simulated process interrupted after durable checkpoint');
      })
    ).rejects.toThrow('simulated process');
    expect((await second.get(actor, job.id))?.state).toBe('testing');
    expect(await second.get({ ...actor, userId: newEntityId() }, job.id)).toBeNull();

    await first.locked(actor, job.id, async (current, checkpoint) => {
      await checkpoint({ kind: 'test', artifactKey: 'skill', operationKey: 'inflight' });
      // A separate DB connection must write the fence while the worker still holds its advisory lock.
      const cancelled = await second.requestCancellation(actor, job.id, {
        actorUserId: actor.userId,
        requestedAt: new Date().toISOString(),
        source: { kind: 'button', id: newEntityId() }
      });
      expect(cancelled.state).toBe('cancelling');
      expect(await second.tryLocked(actor, job.id, async () => 'must not enter')).toBeUndefined();
      current.state = 'tested';
      await checkpoint(null);
      expect(current.state).toBe('cancelled');
      expect(current.cancellation).toEqual(cancelled.cancellation);
      expect(current.version).toBeGreaterThan(cancelled.version);
      await expect(
        checkpoint({ kind: 'publish', artifactKey: 'skill', operationKey: 'forbidden' })
      ).rejects.toThrow('creator_cancelled');
    });
    expect((await second.get(actor, job.id))?.state).toBe('cancelled');
    expect(await second.tryLocked(actor, job.id, async (current) => current.state)).toBe(
      'cancelled'
    );
    await first.locked(actor, job.id, async (current, checkpoint) => {
      const stoppedVersion = current.version;
      current.generation++;
      current.state = 'draft';
      await checkpoint(null, {
        expectedVersion: stoppedVersion,
        source: { kind: 'button', id: newEntityId() }
      });
      expect((await second.get(actor, job.id))?.cancellation).toBeUndefined();
      expect(current.resumptions).toHaveLength(1);
      await expect(
        checkpoint(null, {
          expectedVersion: stoppedVersion,
          source: { kind: 'button', id: newEntityId() }
        })
      ).rejects.toThrow('creator_version_conflict');
      // A new cancellation after resumption still wins over the running worker.
      await second.requestCancellation(actor, job.id, {
        requestedAt: new Date().toISOString(),
        actorUserId: actor.userId,
        source: { kind: 'button', id: newEntityId() }
      });
      await expect(
        checkpoint({ kind: 'test', artifactKey: 'skill', operationKey: 'new-cancel' })
      ).rejects.toThrow('creator_cancelled');
    });
    await expect(
      second.requestCancellation({ ...actor, userId: newEntityId() }, job.id, {
        actorUserId: actor.userId,
        requestedAt: new Date().toISOString(),
        source: { kind: 'button', id: newEntityId() }
      })
    ).rejects.toThrow('creator_not_found');

    await db.close();
    db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
    const reopened = (await openSqliteCreatorStore(db)).jobs;
    expect((await reopened.get(actor, job.id))?.state).toBe('cancelled');
    expect(await reopened.list({ ...actor, tenantId: newEntityId() })).toEqual([]);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('keeps Creator jobs and test evidence recorded before the timestamp columns', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-creator-legacy-'));
  const path = join(root, 'isolated.sqlite');
  let db = await SqliteDatabase.open(path);
  try {
    await db.migrate('session-creations', 1, [
      {
        script: true,
        sql: `CREATE TABLE session_creations(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,session_id TEXT NOT NULL,request_key TEXT NOT NULL,body TEXT NOT NULL CHECK(json_valid(body)),created_at TEXT NOT NULL,UNIQUE(tenant_id,owner_user_id,session_id,request_key));
      CREATE TABLE session_creation_tests(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,session_id TEXT NOT NULL,operation_key TEXT NOT NULL,request_digest TEXT NOT NULL,evidence TEXT,UNIQUE(tenant_id,owner_user_id,session_id,operation_key));`
      }
    ]);
    const actor = { tenantId: newEntityId(), userId: newEntityId(), sessionId: newEntityId() };
    const job: CreatorJob = {
      ...actor,
      id: newEntityId(),
      requestKey: 'create',
      requestDigest: creatorDigest('create'),
      capability: 'skill.create',
      command: 'skill-creator',
      input: {},
      generation: 1,
      version: 0,
      state: 'draft',
      pins: {},
      usedCapabilities: [],
      artifacts: [],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z'
    };
    await db.query('INSERT INTO session_creations VALUES(?,?,?,?,?,?,?)', [
      job.id,
      ...Object.values(actor),
      job.requestKey,
      JSON.stringify(job),
      job.createdAt
    ]);
    const evidence = { passed: true };
    await db.query(
      'INSERT INTO session_creation_tests(id,tenant_id,owner_user_id,session_id,operation_key,request_digest,evidence) VALUES(?,?,?,?,?,?,?)',
      [newEntityId(), ...Object.values(actor), 'test', 'digest', JSON.stringify(evidence)]
    );
    for (const _open of ['upgraded', 'reopened']) {
      const { jobs, tests } = await openSqliteCreatorStore(db);
      expect(await jobs.get(actor, job.id)).toEqual(job);
      expect(
        await tests.run(actor, 'test', 'digest', async () => {
          throw new Error('recorded evidence must not run again');
        })
      ).toEqual(evidence);
      await db.close();
      db = await SqliteDatabase.open(path);
    }
    expect(
      (await db.query('SELECT updated_at FROM session_creations WHERE id=?', [job.id])).rows[0]
    ).toEqual({ updated_at: job.updatedAt });
    expect(
      (await db.query('SELECT created_at, completed_at FROM session_creation_tests')).rows.map(
        (row) => row['completed_at'] === row['created_at'] && String(row['created_at']).length > 0
      )
    ).toEqual([true]);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
