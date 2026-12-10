import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import type { AkoSuite, SkillUpgradeRequest } from '@keeco/plugins/skills';
import { openSqliteAkoStore } from '../apps/api/src/local-ako-store.js';
it('persists AKO owner scopes and fences promotion claims across SQLite reopen', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-ako-store-'));
  let db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  try {
    let store = await openSqliteAkoStore(db);
    const now = new Date().toISOString();
    const request: SkillUpgradeRequest = {
      id: newEntityId(),
      tenantId: newEntityId(),
      sessionId: newEntityId(),
      requestedBy: newEntityId(),
      reportId: newEntityId(),
      candidateId: newEntityId(),
      baseRevisionId: newEntityId(),
      status: 'pending',
      decidedBy: null,
      decidedAt: null,
      promotionLeaseUntil: null,
      promotionClaimId: null,
      revisionId: null,
      createdAt: now
    };
    await store.saveUpgrade(request);
    await Promise.all([
      store.decideUpgrade({
        tenantId: request.tenantId,
        id: request.id,
        decidedBy: request.requestedBy,
        status: 'approved',
        decidedAt: now
      }),
      store.decideUpgrade({
        tenantId: request.tenantId,
        id: request.id,
        decidedBy: request.requestedBy,
        status: 'approved',
        decidedAt: now
      })
    ]);
    const claim = {
      tenantId: request.tenantId,
      id: request.id,
      claimId: newEntityId(),
      now,
      leaseUntil: new Date(Date.now() + 30000).toISOString()
    };
    const first = await store.claimUpgrade(claim);
    expect(first?.promotionClaimId).toBe(claim.claimId);
    const denied = await store.claimUpgrade({ ...claim, claimId: newEntityId() });
    expect(denied?.promotionClaimId).toBe(claim.claimId);
    await db.close();
    db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
    store = await openSqliteAkoStore(db);
    expect(await store.getUpgrade(newEntityId(), request.id)).toBeNull();
    expect(
      (
        await store.finishUpgrade({
          ...claim,
          claimId: newEntityId(),
          status: 'published',
          revisionId: newEntityId()
        })
      )?.status
    ).toBe('publishing');
    const revisionId = newEntityId();
    expect(await store.finishUpgrade({ ...claim, status: 'published', revisionId })).toMatchObject({
      status: 'published',
      revisionId,
      promotionClaimId: null
    });
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('keeps AKO records written before the relational tables, and opens twice', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-ako-legacy-'));
  const path = join(root, 'isolated.sqlite');
  let db = await SqliteDatabase.open(path);
  try {
    await db.migrate('ako', 1, [
      {
        sql: 'CREATE TABLE ako_records(tenant_id TEXT NOT NULL,id TEXT NOT NULL,kind TEXT NOT NULL,body TEXT NOT NULL CHECK(json_valid(body)),PRIMARY KEY(tenant_id,id,kind))'
      }
    ]);
    const tenantId = newEntityId();
    const owner = newEntityId();
    const suite = (id: string, createdBy: string, createdAt: string) =>
      ({ id, tenantId, name: id, createdBy, createdAt }) as unknown as AkoSuite;
    const older = suite(newEntityId(), owner, '2026-01-01T00:00:00.000Z');
    const newer = suite(newEntityId(), owner, '2026-02-01T00:00:00.000Z');
    const foreign = suite(newEntityId(), newEntityId(), '2026-03-01T00:00:00.000Z');
    const upgrade = {
      id: newEntityId(),
      tenantId,
      sessionId: null,
      requestedBy: owner,
      reportId: newEntityId(),
      status: 'publishing',
      promotionLeaseUntil: '2026-01-01T00:10:00.000Z',
      promotionClaimId: newEntityId(),
      createdAt: '2026-01-01T00:00:00.000Z'
    };
    for (const [kind, body] of [
      ['suite', older],
      ['suite', newer],
      ['suite', foreign],
      ['upgrade', upgrade]
    ] as const)
      await db.query('INSERT INTO ako_records VALUES(?,?,?,?)', [
        tenantId,
        body.id,
        kind,
        JSON.stringify(body)
      ]);
    for (const _open of ['migrated', 'reopened']) {
      const store = await openSqliteAkoStore(db);
      expect((await store.listSuites(tenantId, owner)).map((row) => row.id)).toEqual([
        newer.id,
        older.id
      ]);
      expect(await store.getUpgrade(tenantId, upgrade.id)).toEqual(upgrade);
      await db.close();
      db = await SqliteDatabase.open(path);
    }
    const store = await openSqliteAkoStore(db);
    const stale = await store.finishUpgrade({
      tenantId,
      id: upgrade.id,
      claimId: newEntityId(),
      status: 'failed'
    });
    expect(stale?.status).toBe('publishing');
    const reclaimed = await store.claimUpgrade({
      tenantId,
      id: upgrade.id,
      now: '2026-01-01T00:10:00.000Z',
      leaseUntil: '2026-01-01T00:20:00.000Z',
      claimId: newEntityId()
    });
    expect(reclaimed?.promotionClaimId).not.toBe(upgrade.promotionClaimId);
    expect(
      (
        await db.query('SELECT promotion_claim_id FROM skill_upgrade_requests WHERE id=?', [
          upgrade.id
        ])
      ).rows[0]?.['promotion_claim_id']
    ).toBe(reclaimed?.promotionClaimId);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
