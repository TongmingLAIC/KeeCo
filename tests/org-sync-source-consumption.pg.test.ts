import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { afterEach, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, pgTransaction } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { OrgSyncService, type OrgSyncSourceAuthority } from '@keeco/identity';
import {
  boundedTestDatabase,
  dropTestSchema,
  testDatabaseConfigPath
} from './helpers/bounded-test-database.js';

import { orgSyncTestSource } from './helpers/org-sync-source.js';

const test = existsSync(testDatabaseConfigPath) ? it : it.skip;
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});
async function world(maxConnections = 1) {
  const config = await loadConfig(testDatabaseConfigPath);
  if (!config.database) throw Error('isolated PG required');
  const schema = `org_consumption_${randomBytes(6).toString('hex')}`;
  const pool = createPool(
    { ...boundedTestDatabase(config.database, schema), maxConnections },
    () => {}
  );
  await pool.query(`CREATE SCHEMA "${schema}"`);
  cleanups.push(async () => {
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  });
  for (const sql of [
    'CREATE TABLE identity_tenants(id UUID PRIMARY KEY,kind TEXT NOT NULL)',
    'CREATE TABLE teams(id UUID PRIMARY KEY,tenant_id UUID NOT NULL,name TEXT NOT NULL,parent_team_id UUID,created_by UUID,deleted BOOLEAN DEFAULT FALSE,updated_at TIMESTAMPTZ DEFAULT now())',
    'CREATE TABLE identity_users(id UUID PRIMARY KEY,tenant_id UUID,email TEXT)',
    'CREATE TABLE org_sync_snapshots(tenant_id UUID,digest TEXT,provider TEXT,snapshot JSONB,created_at TIMESTAMPTZ DEFAULT now(),PRIMARY KEY(tenant_id,digest))',
    'CREATE TABLE org_sync_sources(tenant_id UUID,provider TEXT,external_org_id TEXT,PRIMARY KEY(tenant_id,provider))',
    'CREATE TABLE org_sync_teams(tenant_id UUID,provider TEXT,external_id TEXT,team_id UUID,PRIMARY KEY(tenant_id,provider,external_id))',
    'CREATE TABLE org_sync_users(tenant_id UUID,provider TEXT,external_id TEXT,user_id UUID)',
    'CREATE TABLE org_sync_memberships(tenant_id UUID,provider TEXT,team_id UUID,user_id UUID)',
    'CREATE TABLE team_members(team_id UUID,user_id UUID,added_by UUID)',
    'CREATE TABLE org_sync_operations(tenant_id UUID,idempotency_key TEXT,request_digest TEXT,result JSONB,PRIMARY KEY(tenant_id,idempotency_key))',
    'CREATE TABLE org_import_runs(id UUID PRIMARY KEY,tenant_id UUID,mode TEXT,source TEXT,status TEXT,summary JSONB,created_by UUID)'
  ])
    await pool.query(sql);
  const input = {
    tenantId: newEntityId(),
    actorId: newEntityId(),
    provider: 'feishu' as const,
    strategy: 'merge' as const,
    targetTeamId: '',
    idempotencyKey: 'isolated-sync',
    loginHostname: 'login.example.test'
  };
  await pool.query("INSERT INTO identity_tenants VALUES ($1,'organization')", [input.tenantId]);
  const snapshot = {
    externalOrgId: 'verified-corp',
    departments: [{ id: 'dept-original', name: 'Original', parentId: null }],
    users: []
  };
  return {
    pool,
    input,
    snapshot,
    config: { ...boundedTestDatabase(config.database, schema), maxConnections }
  };
}

test('does not apply an old preview without durable source proof', async () => {
  const w = await world();
  const service = new OrgSyncService(w.pool, async () => w.snapshot);
  const preview = await service.preview(w.input);
  await expect(
    service.apply({ ...w.input, snapshotDigest: preview.snapshotDigest })
  ).rejects.toMatchObject({ code: 'org_source_authority_unavailable' });
  const source = await orgSyncTestSource(w.pool, w.input.tenantId, w.input.loginHostname);
  const guarded = new OrgSyncService(w.pool, async () => w.snapshot, source.authority);
  await expect(
    guarded.apply({ ...w.input, snapshotDigest: preview.snapshotDigest })
  ).rejects.toMatchObject({ code: 'source_preview_required' });
  expect((await w.pool.query('SELECT * FROM teams')).rows).toEqual([]);
  expect((await w.pool.query('SELECT * FROM org_sync_operations')).rows).toEqual([]);
});

test('preserves a completed legacy receipt without rerunning or requiring a new source', async () => {
  const w = await world();
  const input = { ...w.input, snapshotDigest: 'old-preview' };
  const result = { runId: newEntityId(), source: 'feishu', summary: { departmentsCreated: 1 } };
  const requestDigest = createHash('sha256')
    .update(JSON.stringify({ ...input, idempotencyKey: undefined }))
    .digest('hex');
  await w.pool.query('INSERT INTO org_sync_operations VALUES ($1,$2,$3,$4)', [
    input.tenantId,
    input.idempotencyKey,
    requestDigest,
    JSON.stringify(result)
  ]);
  const sync = new OrgSyncService(w.pool, async () => {
    throw Error('must not reload');
  });
  expect(await sync.apply(input)).toEqual({ ...result, reused: true });
  await expect(
    sync.apply({ ...input, strategy: 'replace', confirmReplace: true })
  ).rejects.toMatchObject({ code: 'idempotency_conflict' });
  expect((await w.pool.query('SELECT * FROM teams')).rows).toEqual([]);
});

test('uses the original single connection, persists proof, reopens and replays the original result after revocation', async () => {
  const w = await world();
  const source = await orgSyncTestSource(w.pool, w.input.tenantId, w.input.loginHostname);
  const snapshot = source.prove(w.snapshot);
  const sync = new OrgSyncService(w.pool, async () => snapshot, source.authority);
  const preview = await sync.preview(w.input);
  const stored = await w.pool.query('SELECT snapshot FROM org_sync_snapshots');
  expect(stored.rows[0].snapshot.sourceProof).toEqual(snapshot.sourceProof);
  const reopened = createPool(w.config, () => {});
  cleanups.push(() => reopened.end());
  const current = new OrgSyncService(
    reopened,
    async () => {
      throw Error('apply must use preview');
    },
    source.authority
  );
  const input = { ...w.input, snapshotDigest: preview.snapshotDigest };
  const result = await current.apply(input);
  expect(result).toMatchObject({ summary: { departmentsCreated: 1 } });
  await w.pool.query('UPDATE isolated_org_source SET active=false WHERE id=$1', [source.reference]);
  expect(await current.apply(input)).toEqual({ ...result, reused: true });
  await expect(current.apply({ ...input, idempotencyKey: 'different-call' })).rejects.toMatchObject(
    { code: 'org_source_changed' }
  );
  expect((await w.pool.query('SELECT * FROM teams')).rows).toHaveLength(1);
  expect((await w.pool.query('SELECT * FROM org_sync_operations')).rows).toHaveLength(1);
});

test.each(['content', 'proof', 'scope'] as const)(
  'refuses altered preview %s without any domain writes',
  async (change) => {
    const w = await world();
    const source = await orgSyncTestSource(w.pool, w.input.tenantId, w.input.loginHostname);
    const sync = new OrgSyncService(w.pool, async () => source.prove(w.snapshot), source.authority);
    const preview = await sync.preview(w.input);
    const path =
      change === 'content'
        ? '{departments,0,name}'
        : change === 'proof'
          ? '{sourceProof,bindingDigest}'
          : '{sourceProof,tenantId}';
    await w.pool.query(
      'UPDATE org_sync_snapshots SET snapshot=jsonb_set(snapshot,$1::text[],$2::jsonb)',
      [
        path,
        JSON.stringify(
          change === 'content'
            ? 'Altered'
            : change === 'proof'
              ? 'sha256:' + 'b'.repeat(64)
              : newEntityId()
        )
      ]
    );
    await expect(
      sync.apply({ ...w.input, snapshotDigest: preview.snapshotDigest })
    ).rejects.toMatchObject({
      code: change === 'scope' ? 'source_preview_required' : 'snapshot_conflict'
    });
    expect((await w.pool.query('SELECT * FROM teams')).rows).toEqual([]);
  }
);

test.each(['org_import_runs', 'org_sync_operations'] as const)(
  'rolls back actual writes and the receipt when %s changes the source before COMMIT',
  async (table) => {
    const w = await world();
    const source = await orgSyncTestSource(w.pool, w.input.tenantId, w.input.loginHostname);
    const sync = new OrgSyncService(w.pool, async () => source.prove(w.snapshot), source.authority);
    const preview = await sync.preview(w.input);
    await w.pool.query(
      `CREATE FUNCTION invalidate_org_source() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE isolated_org_source SET active=false; RETURN NEW; END $$`
    );
    await w.pool.query(
      `CREATE TRIGGER invalidate_source AFTER INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION invalidate_org_source()`
    );
    await expect(
      sync.apply({ ...w.input, snapshotDigest: preview.snapshotDigest })
    ).rejects.toMatchObject({ code: 'org_source_changed' });
    for (const table of [
      'teams',
      'org_sync_sources',
      'org_sync_teams',
      'org_import_runs',
      'org_sync_operations'
    ])
      expect((await w.pool.query(`SELECT * FROM ${table}`)).rows, table).toEqual([]);
    expect((await w.pool.query('SELECT active FROM isolated_org_source')).rows).toEqual([
      { active: true }
    ]);
    await w.pool.query(`DROP TRIGGER invalidate_source ON ${table}`);
    expect(await sync.apply({ ...w.input, snapshotDigest: preview.snapshotDigest })).toMatchObject({
      summary: { departmentsCreated: 1 }
    });
  }
);

test('refuses proof without a current source authority', async () => {
  const w = await world();
  const source = await orgSyncTestSource(w.pool, w.input.tenantId, w.input.loginHostname);
  const snapshot = source.prove(w.snapshot);
  const sync = new OrgSyncService(w.pool, async () => snapshot, source.authority);
  const preview = await sync.preview(w.input);
  const missing = new OrgSyncService(w.pool, async () => snapshot);
  await expect(
    missing.apply({ ...w.input, snapshotDigest: preview.snapshotDigest })
  ).rejects.toMatchObject({ code: 'org_source_authority_unavailable' });
  await expect(missing.preview(w.input)).rejects.toMatchObject({
    code: 'org_source_authority_unavailable'
  });
  expect((await w.pool.query('SELECT * FROM teams')).rows).toEqual([]);
});

test('uses real time after writes instead of the transaction start time for proof expiry', async () => {
  const w = await world();
  const source = await orgSyncTestSource(w.pool, w.input.tenantId, w.input.loginHostname);
  let calls = 0;
  const authority: OrgSyncSourceAuthority = {
    async verify(client, context) {
      await source.authority.verify(client, context);
      if (context.stage === 'apply' && ++calls === 2)
        await client.query(
          'SELECT pg_sleep(GREATEST(0,extract(epoch from ($1::timestamptz-clock_timestamp())))+0.05)',
          [context.proof.expiresAt]
        );
    }
  };
  const snapshot = source.prove(w.snapshot);
  const clock = (await w.pool.query('SELECT clock_timestamp() AS now')).rows[0].now as Date;
  snapshot.sourceProof!.observedAt = new Date(clock.getTime() - 1000).toISOString();
  snapshot.sourceProof!.expiresAt = new Date(clock.getTime() + 2000).toISOString();
  const sync = new OrgSyncService(w.pool, async () => snapshot, authority);
  const preview = await sync.preview(w.input);
  await expect(
    sync.apply({ ...w.input, snapshotDigest: preview.snapshotDigest })
  ).rejects.toMatchObject({ code: 'source_preview_expired' });
  expect(calls).toBe(2);
  expect((await w.pool.query('SELECT * FROM teams')).rows).toEqual([]);
  expect((await w.pool.query('SELECT * FROM org_sync_operations')).rows).toEqual([]);
});

test('closes verification readers after each phase and never lends them the pool lifecycle', async () => {
  const w = await world();
  const source = await orgSyncTestSource(w.pool, w.input.tenantId, w.input.loginHostname);
  const readers: import('@keeco/identity').OrgSyncSourceReader[] = [];
  const authority: OrgSyncSourceAuthority = {
    async verify(client, context) {
      readers.push(client);
      await source.authority.verify(client, context);
    }
  };
  const sync = new OrgSyncService(w.pool, async () => source.prove(w.snapshot), authority);
  const preview = await sync.preview(w.input);
  await sync.apply({ ...w.input, snapshotDigest: preview.snapshotDigest });
  expect(readers).toHaveLength(4);
  for (const reader of readers) {
    expect('release' in reader).toBe(false);
    await expect(reader.query('DELETE FROM teams')).rejects.toMatchObject({
      code: 'org_source_reader_closed'
    });
  }
  expect((await w.pool.query('SELECT * FROM teams')).rows).toHaveLength(1);
});

test('keeps the source row locked through the original commit while a separate connection revokes it', async () => {
  const w = await world();
  const source = await orgSyncTestSource(w.pool, w.input.tenantId, w.input.loginHostname);
  const revoker = createPool(w.config, () => {}),
    observer = createPool(w.config, () => {});
  cleanups.push(
    () => revoker.end(),
    () => observer.end()
  );
  const backend = Number((await revoker.query('SELECT pg_backend_pid() AS id')).rows[0].id);
  let revoked: Promise<unknown> | undefined,
    checks = 0;
  const authority: OrgSyncSourceAuthority = {
    async verify(client, context) {
      await source.authority.verify(client, context);
      if (context.stage === 'apply' && ++checks === 1) {
        revoked = revoker.query('UPDATE isolated_org_source SET active=false WHERE id=$1', [
          source.reference
        ]);
        await expect
          .poll(
            async () =>
              (
                await observer.query('SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1', [
                  backend
                ])
              ).rows[0]?.wait_event_type
          )
          .toBe('Lock');
      }
    }
  };
  const sync = new OrgSyncService(w.pool, async () => source.prove(w.snapshot), authority);
  const preview = await sync.preview(w.input);
  const result = await sync.apply({ ...w.input, snapshotDigest: preview.snapshotDigest });
  expect(result).toMatchObject({ summary: { departmentsCreated: 1 } });
  await revoked;
  await expect(
    sync.apply({
      ...w.input,
      idempotencyKey: 'after-revoke',
      snapshotDigest: preview.snapshotDigest
    })
  ).rejects.toMatchObject({ code: 'org_source_changed' });
  expect((await w.pool.query('SELECT * FROM org_sync_operations')).rows).toHaveLength(1);
});

test('does not persist a new proof if preview publication changes its source', async () => {
  const w = await world();
  const source = await orgSyncTestSource(w.pool, w.input.tenantId, w.input.loginHostname);
  await w.pool.query(
    `CREATE FUNCTION invalidate_preview_source() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE isolated_org_source SET active=false; RETURN NEW; END $$`
  );
  await w.pool.query(
    'CREATE TRIGGER invalidate_source AFTER INSERT ON org_sync_snapshots FOR EACH ROW EXECUTE FUNCTION invalidate_preview_source()'
  );
  const sync = new OrgSyncService(w.pool, async () => source.prove(w.snapshot), source.authority);
  await expect(sync.preview(w.input)).rejects.toMatchObject({ code: 'org_source_changed' });
  expect((await w.pool.query('SELECT * FROM org_sync_snapshots')).rows).toEqual([]);
});

test('joins the original transaction so final denial rolls back the preview, directory and receipt', async () => {
  const w = await world(2);
  const source = await orgSyncTestSource(w.pool, w.input.tenantId, w.input.loginHostname);
  const sync = new OrgSyncService(w.pool, async () => source.prove(w.snapshot), source.authority);
  await expect(
    pgTransaction(w.pool, async () => {
      const preview = await sync.preview(w.input);
      const input = { ...w.input, snapshotDigest: preview.snapshotDigest };
      const applied = await sync.apply(input);
      expect(await sync.apply(input)).toEqual({ ...applied, reused: true });
      throw new Error('final_authorization_denied');
    })
  ).rejects.toThrow('final_authorization_denied');
  for (const table of [
    'org_sync_snapshots',
    'teams',
    'org_sync_sources',
    'org_sync_teams',
    'org_import_runs',
    'org_sync_operations'
  ])
    expect((await w.pool.query(`SELECT * FROM ${table}`)).rows, table).toEqual([]);
});

test('does not commit an outer transaction after its caller catches a source refusal', async () => {
  const w = await world(2);
  const source = await orgSyncTestSource(w.pool, w.input.tenantId, w.input.loginHostname);
  const sync = new OrgSyncService(w.pool, async () => source.prove(w.snapshot), source.authority);
  const preview = await sync.preview(w.input);
  await w.pool.query('UPDATE isolated_org_source SET active=false');
  await expect(
    pgTransaction(w.pool, async (client) => {
      await client.query('UPDATE identity_tenants SET kind=$1', ['changed']);
      await expect(
        sync.apply({ ...w.input, snapshotDigest: preview.snapshotDigest })
      ).rejects.toMatchObject({ code: 'org_source_changed' });
    })
  ).rejects.toMatchObject({ code: 'org_source_changed' });
  expect((await w.pool.query('SELECT kind FROM identity_tenants')).rows).toEqual([
    { kind: 'organization' }
  ]);
});

test.each(['preview', 'apply'] as const)(
  'rejects %s inherited from an already closed transaction',
  async (mode) => {
    const w = await world();
    const source = await orgSyncTestSource(w.pool, w.input.tenantId, w.input.loginHostname);
    const sync = new OrgSyncService(w.pool, async () => source.prove(w.snapshot), source.authority);
    const preview = await sync.preview(w.input);
    const input = { ...w.input, snapshotDigest: preview.snapshotDigest };
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    let late!: Promise<unknown>;
    await pgTransaction(w.pool, async () => {
      late = gate.then(async () => sync[mode](input));
    });
    resume();
    await expect(late).rejects.toThrow('pg_transaction_closed');
    expect((await w.pool.query('SELECT * FROM org_sync_operations')).rows).toEqual([]);
  }
);

test('uses one available connection for preview, apply and idempotent replay in the original transaction', async () => {
  const w = await world();
  const source = await orgSyncTestSource(w.pool, w.input.tenantId, w.input.loginHostname);
  const sync = new OrgSyncService(w.pool, async () => source.prove(w.snapshot), source.authority);
  await pgTransaction(w.pool, async (client) => {
    const preview = await sync.preview(w.input);
    const input = { ...w.input, snapshotDigest: preview.snapshotDigest };
    const applied = await sync.apply(input);
    expect(await sync.apply(input)).toEqual({ ...applied, reused: true });
    expect((await client.query('SELECT * FROM teams')).rows).toHaveLength(1);
    expect((await client.query('SELECT * FROM org_sync_operations')).rows).toHaveLength(1);
  });
  expect((await w.pool.query('SELECT * FROM teams')).rows).toHaveLength(1);
});

async function destinationWorld() {
  const w = await world();
  const source = await orgSyncTestSource(w.pool, w.input.tenantId, w.input.loginHostname);
  const targetTeamId = newEntityId();
  await w.pool.query('INSERT INTO teams(id,tenant_id,name) VALUES($1,$2,$3)', [
    targetTeamId,
    w.input.tenantId,
    'Destination'
  ]);
  const input = { ...w.input, targetTeamId };
  const sync = new OrgSyncService(w.pool, async () => source.prove(w.snapshot), source.authority);
  return { ...w, source, input, sync };
}

test('refuses a deleted destination before reading or publishing a preview', async () => {
  const w = await destinationWorld();
  await w.pool.query('UPDATE teams SET deleted=true');
  const sync = new OrgSyncService(
    w.pool,
    async () => {
      throw Error('must not read provider');
    },
    w.source.authority
  );
  await expect(sync.preview(w.input)).rejects.toMatchObject({ code: 'target_team_missing' });
  expect((await w.pool.query('SELECT * FROM org_sync_snapshots')).rows).toEqual([]);
});

test('refuses a destination deleted after preview and recovers with the same command after restoration', async () => {
  const w = await destinationWorld();
  const preview = await w.sync.preview(w.input);
  const input = { ...w.input, snapshotDigest: preview.snapshotDigest };
  await w.pool.query('UPDATE teams SET deleted=true');
  await expect(w.sync.apply(input)).rejects.toMatchObject({ code: 'target_team_missing' });
  expect((await w.pool.query('SELECT * FROM org_sync_operations')).rows).toEqual([]);
  expect((await w.pool.query('SELECT * FROM teams')).rows).toHaveLength(1);
  await w.pool.query('UPDATE teams SET deleted=false');
  expect(await w.sync.apply(input)).toMatchObject({ summary: { departmentsCreated: 1 } });
  expect((await w.pool.query('SELECT * FROM org_sync_operations')).rows).toHaveLength(1);
});

test.each(['deleted', 'missing', 'other-tenant'] as const)(
  'refuses a %s original team mapping without replacement or a success receipt',
  async (change) => {
    const w = await destinationWorld();
    const mappedId = newEntityId();
    await w.pool.query('INSERT INTO teams(id,tenant_id,name) VALUES($1,$2,$3)', [
      mappedId,
      w.input.tenantId,
      'Mapped'
    ]);
    await w.pool.query('INSERT INTO org_sync_teams VALUES($1,$2,$3,$4)', [
      w.input.tenantId,
      w.input.provider,
      'dept-original',
      mappedId
    ]);
    const preview = await w.sync.preview(w.input);
    if (change === 'deleted')
      await w.pool.query('UPDATE teams SET deleted=true WHERE id=$1', [mappedId]);
    else if (change === 'missing') await w.pool.query('DELETE FROM teams WHERE id=$1', [mappedId]);
    else await w.pool.query('UPDATE teams SET tenant_id=$2 WHERE id=$1', [mappedId, newEntityId()]);
    const before = (await w.pool.query('SELECT * FROM teams ORDER BY id')).rows;
    await expect(
      w.sync.apply({ ...w.input, snapshotDigest: preview.snapshotDigest })
    ).rejects.toMatchObject({ code: 'target_team_conflict' });
    expect((await w.pool.query('SELECT * FROM teams ORDER BY id')).rows).toEqual(before);
    expect((await w.pool.query('SELECT * FROM org_sync_operations')).rows).toEqual([]);
    expect((await w.pool.query('SELECT team_id FROM org_sync_teams')).rows).toEqual([
      { team_id: mappedId }
    ]);
  }
);

test('refuses moving a mapped department into its own descendant without introducing a cycle', async () => {
  const w = await destinationWorld();
  const ancestor = newEntityId();
  await w.pool.query('INSERT INTO teams(id,tenant_id,name) VALUES($1,$2,$3)', [
    ancestor,
    w.input.tenantId,
    'Ancestor'
  ]);
  await w.pool.query('INSERT INTO org_sync_teams VALUES($1,$2,$3,$4)', [
    w.input.tenantId,
    w.input.provider,
    'dept-original',
    ancestor
  ]);
  const preview = await w.sync.preview(w.input);
  await w.pool.query('UPDATE teams SET parent_team_id=$2 WHERE id=$1', [
    w.input.targetTeamId,
    ancestor
  ]);

  const before = (await w.pool.query('SELECT * FROM teams ORDER BY id')).rows;
  await expect(
    w.sync.apply({ ...w.input, snapshotDigest: preview.snapshotDigest })
  ).rejects.toMatchObject({ code: 'target_team_conflict' });
  expect((await w.pool.query('SELECT * FROM teams ORDER BY id')).rows).toEqual(before);
  expect((await w.pool.query('SELECT * FROM org_sync_operations')).rows).toEqual([]);
});

test.each(['destination', 'mapped'] as const)(
  'rolls back when a final receipt trigger invalidates the %s team',
  async (which) => {
    const w = await destinationWorld();
    const preview = await w.sync.preview(w.input);
    await w.pool.query(
      `CREATE FUNCTION invalidate_sync_team() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE teams SET deleted=true WHERE ${which === 'destination' ? "name='Destination'" : "name='Original'"}; RETURN NEW; END $$`
    );
    await w.pool.query(
      'CREATE TRIGGER invalidate_sync_team AFTER INSERT ON org_sync_operations FOR EACH ROW EXECUTE FUNCTION invalidate_sync_team()'
    );
    const before = (await w.pool.query('SELECT * FROM teams ORDER BY id')).rows;
    await expect(
      w.sync.apply({ ...w.input, snapshotDigest: preview.snapshotDigest })
    ).rejects.toMatchObject({ code: 'target_team_conflict' });
    expect((await w.pool.query('SELECT * FROM teams ORDER BY id')).rows).toEqual(before);
    expect((await w.pool.query('SELECT * FROM org_sync_operations')).rows).toEqual([]);
    expect((await w.pool.query('SELECT * FROM org_sync_teams')).rows).toEqual([]);
    await w.pool.query('DROP TRIGGER invalidate_sync_team ON org_sync_operations');
    expect(
      await w.sync.apply({ ...w.input, snapshotDigest: preview.snapshotDigest })
    ).toMatchObject({ summary: { departmentsCreated: 1 } });
  }
);

test('preserves authoritative team IDs when a valid source reparenting is applied', async () => {
  const w = await destinationWorld();
  const mappedId = newEntityId();
  await w.pool.query('INSERT INTO teams(id,tenant_id,name) VALUES($1,$2,$3)', [
    mappedId,
    w.input.tenantId,
    'Before'
  ]);
  await w.pool.query('INSERT INTO org_sync_teams VALUES($1,$2,$3,$4)', [
    w.input.tenantId,
    w.input.provider,
    'dept-original',
    mappedId
  ]);
  const preview = await w.sync.preview(w.input);
  const input = { ...w.input, snapshotDigest: preview.snapshotDigest };
  const result = await w.sync.apply(input);
  expect(result).toMatchObject({ summary: { departmentsCreated: 0, departmentsUpdated: 1 } });
  expect(
    (await w.pool.query('SELECT id,name,parent_team_id FROM teams WHERE id=$1', [mappedId])).rows
  ).toEqual([{ id: mappedId, name: 'Original', parent_team_id: w.input.targetTeamId }]);
  expect((await w.pool.query('SELECT team_id FROM org_sync_teams')).rows).toEqual([
    { team_id: mappedId }
  ]);
  expect(await w.sync.apply(input)).toEqual({ ...result, reused: true });
});

test('refuses two external departments aliased to one local team', async () => {
  const w = await destinationWorld();
  const mappedId = newEntityId();
  w.snapshot.departments.push({ id: 'second-dept', name: 'Second', parentId: null });
  await w.pool.query('INSERT INTO teams(id,tenant_id,name) VALUES($1,$2,$3)', [
    mappedId,
    w.input.tenantId,
    'Mapped'
  ]);
  const preview = await w.sync.preview(w.input);
  for (const externalId of ['dept-original', 'second-dept'])
    await w.pool.query('INSERT INTO org_sync_teams VALUES($1,$2,$3,$4)', [
      w.input.tenantId,
      w.input.provider,
      externalId,
      mappedId
    ]);
  const before = (await w.pool.query('SELECT * FROM teams ORDER BY id')).rows;
  await expect(
    w.sync.apply({ ...w.input, snapshotDigest: preview.snapshotDigest })
  ).rejects.toMatchObject({ code: 'target_team_conflict' });
  expect((await w.pool.query('SELECT * FROM teams ORDER BY id')).rows).toEqual(before);
  expect((await w.pool.query('SELECT * FROM org_sync_operations')).rows).toEqual([]);
});

test('refuses a source mapping redirected by the final receipt trigger', async () => {
  const w = await destinationWorld();
  const preview = await w.sync.preview(w.input);
  await w.pool.query(
    `CREATE FUNCTION redirect_sync_team() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE org_sync_teams SET team_id=(SELECT id FROM teams WHERE name='Destination'); RETURN NEW; END $$`
  );
  await w.pool.query(
    'CREATE TRIGGER redirect_sync_team AFTER INSERT ON org_sync_operations FOR EACH ROW EXECUTE FUNCTION redirect_sync_team()'
  );
  await expect(
    w.sync.apply({ ...w.input, snapshotDigest: preview.snapshotDigest })
  ).rejects.toMatchObject({ code: 'target_team_conflict' });
  expect((await w.pool.query('SELECT * FROM org_sync_teams')).rows).toEqual([]);
  expect((await w.pool.query('SELECT * FROM teams')).rows).toHaveLength(1);
  expect((await w.pool.query('SELECT * FROM org_sync_operations')).rows).toEqual([]);
});

test('holds the destination lock until commit and rejects the next command after concurrent deletion', async () => {
  const w = await destinationWorld();
  const revoker = createPool(w.config, () => {}),
    observer = createPool(w.config, () => {});
  cleanups.push(
    () => revoker.end(),
    () => observer.end()
  );
  const backend = Number((await revoker.query('SELECT pg_backend_pid() AS id')).rows[0].id);
  let deleted: Promise<unknown> | undefined,
    checks = 0;
  const authority: OrgSyncSourceAuthority = {
    async verify(reader, context) {
      await w.source.authority.verify(reader, context);
      if (context.stage === 'apply' && ++checks === 2) {
        deleted = revoker.query('UPDATE teams SET deleted=true WHERE id=$1', [
          w.input.targetTeamId
        ]);
        await expect
          .poll(
            async () =>
              (
                await observer.query('SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1', [
                  backend
                ])
              ).rows[0]?.wait_event_type
          )
          .toBe('Lock');
      }
    }
  };
  const sync = new OrgSyncService(w.pool, async () => w.source.prove(w.snapshot), authority);
  const preview = await sync.preview(w.input);
  const input = { ...w.input, snapshotDigest: preview.snapshotDigest };
  const result = await sync.apply(input);
  expect(result).toMatchObject({ summary: { departmentsCreated: 1 } });
  await deleted;
  expect(await sync.apply(input)).toEqual({ ...result, reused: true });
  await expect(
    sync.apply({ ...input, idempotencyKey: 'after-team-deletion' })
  ).rejects.toMatchObject({ code: 'target_team_missing' });
  expect((await w.pool.query('SELECT * FROM org_sync_operations')).rows).toHaveLength(1);
});

test('does not publish a preview when the destination disappears during the provider read', async () => {
  const w = await destinationWorld();
  const sync = new OrgSyncService(
    w.pool,
    async () => {
      await w.pool.query('UPDATE teams SET deleted=true WHERE id=$1', [w.input.targetTeamId]);
      return w.source.prove(w.snapshot);
    },
    w.source.authority
  );
  await expect(sync.preview(w.input)).rejects.toMatchObject({ code: 'target_team_missing' });
  expect((await w.pool.query('SELECT * FROM org_sync_snapshots')).rows).toEqual([]);
  expect((await w.pool.query('SELECT deleted FROM teams')).rows).toEqual([{ deleted: true }]);
  await w.pool.query('UPDATE teams SET deleted=false');
  expect(await w.sync.preview(w.input)).toMatchObject({ summary: { departmentsCreated: 1 } });
});

test.each(['missing', 'deleted', 'other-tenant'] as const)(
  'does not publish a preview for a %s source mapping',
  async (change) => {
    const w = await destinationWorld();
    const teamId = newEntityId();
    if (change !== 'missing')
      await w.pool.query('INSERT INTO teams(id,tenant_id,name,deleted) VALUES($1,$2,$3,$4)', [
        teamId,
        change === 'other-tenant' ? newEntityId() : w.input.tenantId,
        'Invalid',
        change === 'deleted'
      ]);
    await w.pool.query('INSERT INTO org_sync_teams VALUES($1,$2,$3,$4)', [
      w.input.tenantId,
      w.input.provider,
      'dept-original',
      teamId
    ]);
    await expect(w.sync.preview(w.input)).rejects.toMatchObject({ code: 'target_team_conflict' });
    expect((await w.pool.query('SELECT * FROM org_sync_snapshots')).rows).toEqual([]);
    expect((await w.pool.query('SELECT * FROM org_sync_operations')).rows).toEqual([]);
  }
);

test.each(['cycle', 'alias'] as const)(
  'does not publish a preview with a planned %s in the local directory',
  async (change) => {
    const w = await destinationWorld();
    const teamId = newEntityId();
    await w.pool.query('INSERT INTO teams(id,tenant_id,name) VALUES($1,$2,$3)', [
      teamId,
      w.input.tenantId,
      'Mapped'
    ]);
    await w.pool.query('INSERT INTO org_sync_teams VALUES($1,$2,$3,$4)', [
      w.input.tenantId,
      w.input.provider,
      'dept-original',
      teamId
    ]);
    if (change === 'cycle')
      await w.pool.query('UPDATE teams SET parent_team_id=$2 WHERE id=$1', [
        w.input.targetTeamId,
        teamId
      ]);
    else {
      w.snapshot.departments.push({ id: 'other', name: 'Other', parentId: null });
      await w.pool.query('INSERT INTO org_sync_teams VALUES($1,$2,$3,$4)', [
        w.input.tenantId,
        w.input.provider,
        'other',
        teamId
      ]);
    }
    const before = (await w.pool.query('SELECT * FROM teams ORDER BY id')).rows;
    await expect(w.sync.preview(w.input)).rejects.toMatchObject({ code: 'target_team_conflict' });
    expect((await w.pool.query('SELECT * FROM org_sync_snapshots')).rows).toEqual([]);
    expect((await w.pool.query('SELECT * FROM teams ORDER BY id')).rows).toEqual(before);
  }
);

test('does not publish a preview when its local summary read fails', async () => {
  const w = await destinationWorld();
  await w.pool.query('ALTER TABLE identity_users RENAME TO temporarily_unavailable_users');
  await expect(w.sync.preview(w.input)).rejects.toThrow();
  expect((await w.pool.query('SELECT * FROM org_sync_snapshots')).rows).toEqual([]);
  await w.pool.query('ALTER TABLE temporarily_unavailable_users RENAME TO identity_users');
  expect(await w.sync.preview(w.input)).toMatchObject({ summary: { departmentsCreated: 1 } });
});

test('rolls back preview publication if its snapshot trigger deletes the destination', async () => {
  const w = await destinationWorld();
  await w.pool.query(
    `CREATE FUNCTION invalidate_preview_team() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE teams SET deleted=true; RETURN NEW; END $$`
  );
  await w.pool.query(
    'CREATE TRIGGER invalidate_preview_team AFTER INSERT ON org_sync_snapshots FOR EACH ROW EXECUTE FUNCTION invalidate_preview_team()'
  );
  await expect(w.sync.preview(w.input)).rejects.toMatchObject({ code: 'target_team_conflict' });
  expect((await w.pool.query('SELECT * FROM org_sync_snapshots')).rows).toEqual([]);
  expect((await w.pool.query('SELECT deleted FROM teams')).rows).toEqual([{ deleted: false }]);
  await w.pool.query('DROP TRIGGER invalidate_preview_team ON org_sync_snapshots');
  expect(await w.sync.preview(w.input)).toMatchObject({ summary: { departmentsCreated: 1 } });
});

test.each([false, true])(
  'preserves distinct external departments with identical names when a local match exists: %s',
  async (existing) => {
    const w = await destinationWorld();
    const existingId = newEntityId();
    w.snapshot.departments.push({ id: 'second-same-name', name: 'Original', parentId: null });
    if (existing)
      await w.pool.query(
        'INSERT INTO teams(id,tenant_id,name,parent_team_id) VALUES($1,$2,$3,$4)',
        [existingId, w.input.tenantId, 'Original', w.input.targetTeamId]
      );
    const preview = await w.sync.preview(w.input);
    expect(preview.summary).toMatchObject({
      departmentsCreated: existing ? 1 : 2,
      departmentsUpdated: existing ? 1 : 0
    });
    const result = await w.sync.apply({ ...w.input, snapshotDigest: preview.snapshotDigest });
    expect(result).toMatchObject({
      summary: { departmentsCreated: existing ? 1 : 2, departmentsUpdated: existing ? 1 : 0 }
    });
    const rows = (
      await w.pool.query('SELECT external_id,team_id FROM org_sync_teams ORDER BY external_id')
    ).rows;
    expect(rows.map((row) => row.external_id)).toEqual(['dept-original', 'second-same-name']);
    expect(new Set(rows.map((row) => row.team_id)).size).toBe(2);
    if (existing) expect(rows[0].team_id).toBe(existingId);
    expect(
      (
        await w.pool.query('SELECT name,parent_team_id FROM teams WHERE id<>$1', [
          w.input.targetTeamId
        ])
      ).rows
    ).toEqual([
      { name: 'Original', parent_team_id: w.input.targetTeamId },
      { name: 'Original', parent_team_id: w.input.targetTeamId }
    ]);
  }
);

test('refuses a proof that expires while the final ancestor lock is waiting', async () => {
  const w = await destinationWorld();
  const ancestor = newEntityId();
  await w.pool.query('INSERT INTO teams(id,tenant_id,name) VALUES($1,$2,$3)', [
    ancestor,
    w.input.tenantId,
    'Ancestor'
  ]);
  await w.pool.query('UPDATE teams SET parent_team_id=$2 WHERE id=$1', [
    w.input.targetTeamId,
    ancestor
  ]);
  const blocker = createPool(w.config, () => {}),
    observer = createPool(w.config, () => {});
  cleanups.push(
    () => blocker.end(),
    () => observer.end()
  );
  const lock = await blocker.connect();
  const backend = Number((await w.pool.query('SELECT pg_backend_pid() AS id')).rows[0].id);
  let release: Promise<unknown> | undefined,
    checks = 0;
  const snapshot = w.source.prove(w.snapshot, 2000);
  const authority: OrgSyncSourceAuthority = {
    async verify(reader, context) {
      await w.source.authority.verify(reader, context);
      if (context.stage === 'apply' && ++checks === 2) {
        release = (async () => {
          await expect
            .poll(
              async () =>
                (
                  await observer.query(
                    'SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1',
                    [backend]
                  )
                ).rows[0]?.wait_event_type
            )
            .toBe('Lock');
          await lock.query(
            'SELECT pg_sleep(GREATEST(0,extract(epoch from ($1::timestamptz-clock_timestamp())))+0.05)',
            [context.proof.expiresAt]
          );
          await lock.query('COMMIT');
        })();
        void release.catch(() => lock.query('ROLLBACK'));
      }
    }
  };
  const sync = new OrgSyncService(w.pool, async () => snapshot, authority);
  try {
    const preview = await sync.preview(w.input);
    await lock.query('BEGIN');
    await lock.query('SELECT id FROM teams WHERE id=$1 FOR UPDATE', [ancestor]);
    await expect(
      sync.apply({ ...w.input, snapshotDigest: preview.snapshotDigest })
    ).rejects.toMatchObject({ code: 'source_preview_expired' });
    await release;
    expect(checks).toBe(2);
    expect((await w.pool.query('SELECT * FROM org_sync_operations')).rows).toEqual([]);
    expect((await w.pool.query('SELECT * FROM teams')).rows).toHaveLength(2);
  } finally {
    await release?.catch(() => undefined);
    await lock.query('ROLLBACK');
    lock.release();
  }
});

test.each([false, true])(
  'reserves a same-name authoritative mapping before matching a new department; mapped source present: %s',
  async (present) => {
    const w = await destinationWorld();
    const boundId = newEntityId();
    await w.pool.query('INSERT INTO teams(id,tenant_id,name,parent_team_id) VALUES($1,$2,$3,$4)', [
      boundId,
      w.input.tenantId,
      'Original',
      w.input.targetTeamId
    ]);
    await w.pool.query('INSERT INTO org_sync_teams VALUES($1,$2,$3,$4)', [
      w.input.tenantId,
      w.input.provider,
      'previously-bound',
      boundId
    ]);
    if (present)
      w.snapshot.departments.push({ id: 'previously-bound', name: 'Original', parentId: null });
    const preview = await w.sync.preview(w.input);
    expect(preview.summary).toMatchObject({
      departmentsCreated: 1,
      departmentsUpdated: present ? 1 : 0
    });
    const result = await w.sync.apply({ ...w.input, snapshotDigest: preview.snapshotDigest });
    expect(result).toMatchObject({
      summary: { departmentsCreated: 1, departmentsUpdated: present ? 1 : 0 }
    });
    const mappings = (
      await w.pool.query('SELECT external_id,team_id FROM org_sync_teams ORDER BY external_id')
    ).rows;
    expect(mappings).toHaveLength(2);
    expect(mappings[0].external_id).toBe('dept-original');
    expect(mappings[0].team_id).not.toBe(boundId);
    expect(mappings[1]).toEqual({ external_id: 'previously-bound', team_id: boundId });
  }
);
