import { dropTestSchema } from './helpers/bounded-test-database.js';
/**
 * R39 (EC-06b cloud target anchor — real PostgreSQL facts).
 *
 * Same contract as R38, resolved against the REAL `SqlSessionStore` on a
 * throwaway schema: the tenant wall is the store's own `WHERE tenant_id=`
 * (a session id from another tenant is simply not visible, so the anchor is
 * null), and the owner/lifecycle mapping is the real row vocabulary
 * (`human`/`service`/`agent`, `open`/`archived`/`tombstoned`).
 *
 * Skip≠pass: without `.local/test-database.yaml` this describe is skipped
 * and the matrix item must not be recorded as passed.
 *
 * WRITTEN, NOT RUN — executed in the unified verification phase.
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, migrate } from '@keeco/storage';
import {
  resolveDelegationSessionAnchor,
  pgSessionStore,
  type SqlSessionStore
} from '@keeco/session';

const configPath = resolve('.local/test-database.yaml');
const describePg = existsSync(configPath) ? describe : describe.skip;

describePg('resolveDelegationSessionAnchor (PostgreSQL)', () => {
  const schema = `delegation_anchor_${randomBytes(8).toString('hex')}`;
  let pool: Pool;
  let store: SqlSessionStore;

  const create = async (input: {
    tenantId: string;
    sessionId: string;
    ownerType: 'human' | 'agent' | 'service';
    ownerId: string;
    workspaceId?: string;
  }) => {
    const now = new Date();
    const session = await store.createSession({
      tenantId: input.tenantId,
      sessionId: input.sessionId,
      workspaceId: input.workspaceId ?? 'ws-1',
      ownerType: input.ownerType,
      ownerId: input.ownerId,
      title: '',
      now
    });
    return { session, now };
  };

  beforeAll(async () => {
    const config = await loadConfig(configPath);
    if (!config.database) throw new Error('Missing test database');
    pool = createPool({ ...config.database, schema }, () => {});
    await migrate(pool, resolve('migrations'), schema);
    store = pgSessionStore(pool);

    await create({
      tenantId: 'tenant-a',
      sessionId: 'ses-human',
      ownerType: 'human',
      ownerId: 'u-1'
    });
    await create({
      tenantId: 'tenant-a',
      sessionId: 'ses-service',
      ownerType: 'service',
      ownerId: 'svc-1'
    });
    await create({
      tenantId: 'tenant-a',
      sessionId: 'ses-agent',
      ownerType: 'agent',
      ownerId: 'agent-1'
    });
    await create({ tenantId: 'tenant-b', sessionId: 'ses-b', ownerType: 'human', ownerId: 'u-b' });

    const archived = await create({
      tenantId: 'tenant-a',
      sessionId: 'ses-archived',
      ownerType: 'human',
      ownerId: 'u-2'
    });
    await store.setLifecycle(
      { tenantId: 'tenant-a' },
      'ses-archived',
      'archived',
      archived.session.revision,
      archived.now
    );
  });

  afterAll(async () => {
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  });

  it('maps a real open human session to a user anchor', async () => {
    await expect(
      resolveDelegationSessionAnchor(store, { tenantId: 'tenant-a', sessionRef: 'ses-human' })
    ).resolves.toEqual({
      tenantId: 'tenant-a',
      workspaceId: 'ws-1',
      subject: { kind: 'user', id: 'u-1' }
    });
  });

  it('maps a real open service session to a service anchor', async () => {
    await expect(
      resolveDelegationSessionAnchor(store, { tenantId: 'tenant-a', sessionRef: 'ses-service' })
    ).resolves.toMatchObject({ subject: { kind: 'service', id: 'svc-1' } });
  });

  it('returns null for an agent-owned and for an archived session', async () => {
    await expect(
      resolveDelegationSessionAnchor(store, { tenantId: 'tenant-a', sessionRef: 'ses-agent' })
    ).resolves.toBeNull();
    await expect(
      resolveDelegationSessionAnchor(store, { tenantId: 'tenant-a', sessionRef: 'ses-archived' })
    ).resolves.toBeNull();
  });

  it("treats another tenant's session id as absent (the store enforces the wall)", async () => {
    await expect(
      resolveDelegationSessionAnchor(store, { tenantId: 'tenant-a', sessionRef: 'ses-b' })
    ).resolves.toBeNull();
    await expect(
      resolveDelegationSessionAnchor(store, { tenantId: 'tenant-b', sessionRef: 'ses-b' })
    ).resolves.toMatchObject({ tenantId: 'tenant-b', subject: { kind: 'user', id: 'u-b' } });
  });

  it('returns null for an id that does not exist in the tenant', async () => {
    await expect(
      resolveDelegationSessionAnchor(store, { tenantId: 'tenant-a', sessionRef: 'ses-missing' })
    ).resolves.toBeNull();
  });
});
