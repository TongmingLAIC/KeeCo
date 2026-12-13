import { afterEach, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadConfig } from '@keeco/config';
import { postgresEngine } from '@keeco/storage';
import { openMigratedTestPool } from './helpers/bounded-test-database.js';
import { SqlIdentityStore, SqlExternalIdentityBindingRepository } from '@keeco/identity';

/**
 * P19 batch 41: the PG external identity binding repository is the durable
 * single source of truth behind the channel binding plane (0008 table, no
 * new migration). Assertions pin the fidelity notes: tenancy derived by
 * join from identity_users, one binding per (user, provider) with re-bind
 * moving the row, and the (provider, open_id) unique upsert.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

describePg('PG external identity binding repository (PostgreSQL)', () => {
  it('binds, resolves tenancy by join, and moves the binding on re-bind', async () => {
    const fileConfig = await loadConfig(databaseConfig);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    const pool = await openMigratedTestPool(fileConfig.database, cleanup);
    const store = new SqlIdentityStore(postgresEngine(pool, { detached: true }));
    const repository = new SqlExternalIdentityBindingRepository(
      postgresEngine(pool, { detached: true })
    );

    const user = await store.createUser({
      id: 'b41-user-1',
      email: 'channel-binding@example.com',
      displayName: 'Channel Binding',
      tenantId: 'local',
      passwordHash: 'pbkdf2$sha256$1$61$ab$cd',
      roles: []
    });

    const bound = await repository.bind({
      tenantId: user.tenantId,
      userId: user.id,
      provider: 'telegram',
      openId: 'tg-pg-4242',
      displayNameSnapshot: 'alice',
      boundAt: new Date()
    });
    expect(bound.openId).toBe('tg-pg-4242');

    const found = await repository.findByOpenId('telegram', 'tg-pg-4242');
    expect(found).toMatchObject({
      tenantId: user.tenantId,
      userId: user.id,
      provider: 'telegram',
      openId: 'tg-pg-4242',
      displayNameSnapshot: 'alice'
    });

    // Unknown identities resolve to null (never provisioned).
    expect(await repository.findByOpenId('telegram', 'tg-nobody')).toBeNull();

    // Re-binding the same user to a different channel account moves the
    // binding: one row per (user, provider), (provider, openId) unique.
    await repository.bind({
      tenantId: user.tenantId,
      userId: user.id,
      provider: 'telegram',
      openId: 'tg-pg-7777',
      displayNameSnapshot: 'alice2',
      boundAt: new Date()
    });
    expect(await repository.findByOpenId('telegram', 'tg-pg-4242')).toBeNull();
    const moved = await repository.findByOpenId('telegram', 'tg-pg-7777');
    expect(moved).toMatchObject({ userId: user.id, displayNameSnapshot: 'alice2' });

    // A second user binding the moved openId takes it over (exactly one
    // platform user per external identity).
    const other = await store.createUser({
      id: 'b41-user-2',
      email: 'channel-binding-2@example.com',
      displayName: 'Other',
      tenantId: 'local',
      passwordHash: 'pbkdf2$sha256$1$61$ab$cd',
      roles: []
    });
    await repository.bind({
      tenantId: other.tenantId,
      userId: other.id,
      provider: 'telegram',
      openId: 'tg-pg-7777',
      displayNameSnapshot: 'mallory',
      boundAt: new Date()
    });
    const taken = await repository.findByOpenId('telegram', 'tg-pg-7777');
    expect(taken).toMatchObject({ userId: other.id, tenantId: other.tenantId });
  });
});
